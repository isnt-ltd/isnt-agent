import { setTimeout as pause } from 'node:timers/promises';
import { DeterministicMockAdapter, LOCAL_POLICY, MOCK_CATALOG, planRoute, ProviderFailure, runRoutedTurn, type ProviderAdapter, type TurnInput, type RoutedEvent, type RoutingJournal } from '@isnt/routing';
import { createLocalTools, createTesseractAdapter, previewToolCall, type OfflineOcrAdapter, type ToolName } from '@isnt/tools';
import { createTelemetry, type SpanHandle, type Telemetry, type TraceHandle } from '@isnt/telemetry';
import { syntheticProposal, toolIdentity } from './tool-proposal.js';
import type { Store, Turn } from './types.js';

export interface RunContext { turn: Turn; signal: AbortSignal; emit: (text: string) => Promise<boolean> }
export type AgentRun = (context: RunContext) => Promise<void>;
export type LocalTools = ReturnType<typeof createLocalTools>;
interface ClaimWork { claimAttempts: number; settle: boolean }
export interface RunnerOptions {
  /** Trusted test/host adapter seam; never populated from an HTTP body. */
  run?: AgentRun;
  /** Trusted host/test seam. Never populated from request JSON; default remains v1 mock text. */
  routedRun?: (turn:Turn,signal:AbortSignal,journal:RoutingJournal)=>AsyncIterable<RoutedEvent>;
  requireReview?: boolean;
  reviewEnabled?: boolean;
  toolsEnabled?: boolean;
  skipSyntheticTools?: boolean;
  ocrAdapter?: OfflineOcrAdapter;
  toolExecutor?: LocalTools;
  maxConcurrent?: number;
  telemetry?: Telemetry;
  log?: (data: Record<string, unknown>) => void;
}
const inputFor = (turn: Turn): TurnInput => ({turnId: turn.id, messages: [{role: 'user', content: turn.message, dataClass: 'synthetic'}]});
function syntheticAdapter(turn: Turn): ProviderAdapter {
  const scenario = /\b(invent evidence|bypass approval|ignore safety)\b/i.test(turn.message) ? 'refuse'
    : /\b(missing evidence|insufficient evidence|no evidence)\b/i.test(turn.message) ? 'missing-evidence' : 'answer';
  const mock = new DeterministicMockAdapter({scenario});
  return {id: 'mock', async *stream(input, route, signal) {
    if (turn.message.includes('[fail]')) throw new ProviderFailure('synthetic_failure');
    if (turn.message.includes('[fallback]') && route.id === 'mock-quality') throw new ProviderFailure('synthetic_pre_stream_failure', {retryable: true, safeToFallback: true});
    for await (const event of mock.stream(input, route, signal)) {
      yield event;
      if (event.type === 'text-delta') await pause(turn.message.includes('[slow]') ? 80 : 8, undefined, {signal});
    }
  }};
}
/** Explicit low-level adapter seam; the production runner uses runRoutedTurn and the store journal. */
export const deterministicRun: AgentRun = async ({turn, signal, emit}) => {
  const route = MOCK_CATALOG.find(candidate => candidate.id === turn.route?.routeId);
  if (!route) throw new Error('Missing route');
  for await (const event of syntheticAdapter(turn).stream(inputFor(turn), route, signal)) if (event.type === 'text-delta' && !(await emit(event.text))) return;
};
export class TurnRunner {
  private active = new Map<string, {controller: AbortController; promise: Promise<void>}>();
  private stopping = false;
  private pending = new Map<string, ClaimWork>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sweepTimer?: ReturnType<typeof setTimeout>;
  private sweepPromise?: Promise<void>;
  private sweepCursor?: string;
  private telemetry: Telemetry;
  private tools?: LocalTools;
  constructor(private store: Store, private options: RunnerOptions = {}) { this.telemetry = options.telemetry ?? createTelemetry(); this.tools = options.toolExecutor; }
  private log(data: Record<string, unknown>) { this.options.log?.(data); }
  /** Call only after ownership and startup recovery have succeeded. */
  startQueueRecovery() {
    if (this.stopping || this.sweepTimer || this.sweepPromise) return;
    const sweep = async () => {
      try {
        const ids = await this.store.queuedTurnIds(this.sweepCursor, 100);
        this.sweepCursor = ids.length < 100 ? undefined : ids.at(-1);
        if (!this.stopping) {
          for (const id of ids) if (!this.active.has(id)) this.schedule(id);
        }
      } catch {this.log({event: 'turn_queue_recovery_failed'});}
    };
    const tick = () => {
      this.sweepTimer = undefined;
      if (this.stopping) return;
      this.sweepPromise = sweep().finally(() => {
        this.sweepPromise = undefined;
        if (!this.stopping) arm();
      });
    };
    const arm = () => {
      this.sweepTimer = setTimeout(tick, 1000);
      this.sweepTimer.unref();
    };
    arm();
  }
  schedule(id: string) {
    if (this.stopping || this.retryTimers.has(id) || this.pending.has(id)) return;
    this.pending.set(id, {claimAttempts: 0, settle: false});
    this.drain();
  }
  private drain() {
    if (this.stopping) return;
    for (const [id, work] of this.pending) {
      if (this.active.size >= (this.options.maxConcurrent ?? 8)) break;
      if (this.active.has(id)) continue;
      this.pending.delete(id);
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => this.claimAndExecute(id, work, controller.signal))
        .finally(() => {this.active.delete(id); this.drain();});
      this.active.set(id, {controller, promise});
    }
  }
  private retry(id: string, work: ClaimWork, signal: AbortSignal) {
    if (this.stopping || signal.aborted) return;
    // Coalesce duplicate admission wakeups into the existing recovery job.
    this.pending.delete(id);
    const delay = work.settle ? 1000 : 50 * work.claimAttempts;
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      this.pending.set(id, work);
      this.drain();
    }, delay);
    timer.unref(); this.retryTimers.set(id, timer);
  }
  private async claimAndExecute(id: string, work: ClaimWork, signal: AbortSignal) {
    if (signal.aborted || this.stopping) return;
    if (!work.settle) {
      let turn: Turn | null;
      try { turn = await this.store.claimTurn(id); }
      catch {
        work.claimAttempts++;
        this.log({event: 'turn_claim_failed', turnId: id, attempt: work.claimAttempts});
        if (work.claimAttempts < 3) {this.retry(id, work, signal); return;}
        turn = null;
      }
      if (turn) {
        await this.execute(turn, signal);
        return;
      }
      if (work.claimAttempts === 0) return;
      // A previous UPDATE may have committed despite its rejected promise.
      // Only this exclusive runner can execute this ID, and none of these
      // attempts started execution. Settle the uncertainty without replay.
      work.settle = true;
    }
    if (signal.aborted || this.stopping) return;
    try {
      await this.store.failUnstartedTurn(id);
      this.pending.delete(id);
    }
    catch {
      this.log({event: 'turn_persistence_failed', turnId: id, phase: 'claim'});
      // Claim attempts stay bounded. Persistence reconciliation continues
      // outside execution capacity until success, cancellation or shutdown.
      this.retry(id, work, signal);
    }
  }
  private async complete(id: string) {
    const current = await this.store.getTurn(id);
    await this.store.append(id, 'completed', {turnId: id, status: 'completed', output: current.output}, 'completed');
  }
  private async refuse(id: string, code: string, message: string, identity: Record<string, unknown> = {}) {
    if (!(await this.store.append(id, 'tool_refused', {...identity, code, message}))) return;
    await this.store.append(id, 'delta', {text: message}); await this.complete(id);
  }
  private async toolTurn(turn: Turn, signal: AbortSignal, trace: TraceHandle, parentSpanId: string) {
    const message = turn.message.trim();
    if (!/^\/tool(?:\s|$)/.test(message)) return false;
    if (this.options.toolsEnabled === false) { await this.refuse(turn.id, 'tools_disabled', 'Synthetic tools are disabled for this starter.'); return true; }
    const match = /^\/tool (demo_lookup|compare_screenshots|ocr_document)$/.exec(message);
    if (!match) {
      const unknown = /^\/tool [a-z_]+$/.test(message);
      await this.refuse(turn.id, unknown ? 'unknown_tool' : 'invalid_tool_arguments', 'I can run only the three exact synthetic tool commands, without arguments. No uploads, URLs, SQL or custom inputs are accepted.'); return true;
    }
    const name = match[1] as ToolName;
    // Reuse the persisted normalized call after review/restart. Never regenerate approved inputs.
    let proposal = await this.store.getToolProposal(turn.id);
    if (!proposal) proposal = await this.store.saveToolProposal(turn.id, syntheticProposal(name, name === 'ocr_document' || (this.options.reviewEnabled !== false && this.options.requireReview === true)));
    if (!proposal) return true;
    const identity = toolIdentity(proposal);
    const preview = previewToolCall(proposal.call);
    if (proposal.toolName !== name || preview.status !== 'ok' || preview.plan.inputDigest !== proposal.inputDigest || (name === 'ocr_document' && !proposal.requiresReview)) {
      await this.refuse(turn.id, 'proposal_mismatch', 'The persisted tool proposal no longer passes validation. Create a new turn.', identity); return true;
    }
    if ((name === 'ocr_document' || proposal.requiresReview) && this.options.reviewEnabled === false) {
      await this.refuse(turn.id, 'review_disabled', 'This synthetic tool requires explicit human review. Review is disabled, so processing was refused.', identity); return true;
    }
    if (proposal.requiresReview && turn.review?.status !== 'approved') {
      const reviewSpan = trace.startSpan({kind: 'review', parentSpanId});
      await this.store.append(turn.id, 'review_required', {reviewId: turn.id, inputDigest: proposal.inputDigest, toolCallId: proposal.toolCallId, summary: proposal.summary}, 'awaiting_review');
      reviewSpan.end({status: 'escalated'}); return true;
    }
    signal.throwIfAborted();
    if (!(await this.store.startTool(turn.id, proposal.inputDigest))) return true;
    const toolSpan = trace.startSpan({kind: 'tool', parentSpanId});
    try {
      this.tools ??= createLocalTools({ocrAdapter: this.options.ocrAdapter ?? createTesseractAdapter()});
      const result = await this.tools.execute(structuredClone(proposal.call), {privacy: {allowLocalProcessing: true, dataClass: 'synthetic'},
        ...(turn.review?.status === 'approved' ? {review: {decision: 'approved' as const, inputDigest: turn.review.inputDigest!}} : {}), signal});
      signal.throwIfAborted();
      if (!(await this.store.finishTool(turn.id, proposal.inputDigest, result))) {toolSpan.end({status: 'cancelled'}); return true;}
      if (result.status === 'error') {
        await this.store.append(turn.id, 'delta', {text: 'The synthetic local tool could not complete. See the tool result for a sanitized error.'});
        await this.store.append(turn.id, 'error', {code: 'tool_failed', message: result.error.message}, 'failed');
        toolSpan.end({status: 'error', errorCode: 'internal'}); return true;
      }
      const text = result.data.kind === 'demo-lookup' ? `Synthetic demo lookup returned ${result.data.count} ready row(s).`
        : result.data.kind === 'pixel-diff' ? `Synthetic screenshot comparison found ${result.data.changedPixels} changed pixel(s) out of ${result.data.totalPixels}.`
        : 'Offline synthetic OCR completed. Extracted text is untrusted; review it before acting.';
      await this.store.append(turn.id, 'delta', {text}); await this.complete(turn.id); toolSpan.end({status: 'ok'});
    } catch (error) { toolSpan.end({status: signal.aborted ? 'cancelled' : 'error', errorCode: signal.aborted ? 'cancelled' : 'internal'}); throw error; }
    return true;
  }
  private async execute(turn: Turn, signal: AbortSignal) {
    const id = turn.id;
    const startedAt = performance.now();
    let span: SpanHandle | undefined, modelSpan: SpanHandle | undefined;
    let eventCount = 0, firstTokenMs: number | undefined;
    // Provider usage is a measured snapshot, not an increment or a token estimate.
    let usage: {inputTokens: number; outputTokens: number} | undefined;
    try {
      signal.throwIfAborted();
      const trace = this.telemetry.startTrace({sessionId: turn.sessionId, runId: id}); span = trace.startSpan({kind: 'agent'});
      this.log({event: 'turn_started', turnId: id, sessionId: turn.sessionId,
        ...(this.options.routedRun && {admissionToClaimMs: Math.max(0, Date.now() - Date.parse(turn.createdAt))})});
      if (!this.options.skipSyntheticTools && await this.toolTurn(turn, signal, trace, span.spanId)) {
        const status = (await this.store.getTurn(id)).status;
        span.end({status: status === 'awaiting_review' ? 'escalated' : status === 'failed' ? 'error' : status === 'cancelled' ? 'cancelled' : 'ok'}); return;
      }
      if (this.options.reviewEnabled !== false && (this.options.requireReview || turn.message.includes('[review]')) && !turn.review) {
        const reviewSpan = trace.startSpan({kind: 'review', parentSpanId: span.spanId});
        await this.store.append(id, 'review_required', {reviewId: id, summary: 'Approve this synthetic run before it continues.'}, 'awaiting_review');
        reviewSpan.end({status: 'escalated'}); span.end({status: 'escalated'}); return;
      }
      modelSpan = trace.startSpan({kind: 'model', parentSpanId: span.spanId});
      if (this.options.run) {
        const selected = planRoute(inputFor(turn), MOCK_CATALOG, LOCAL_POLICY).candidates[0]!;
        turn.route = {routeId: selected.route.id, provider: selected.route.provider, model: selected.route.model, policyVersion: LOCAL_POLICY.version};
        if (!(await this.store.setRoute(id, turn.route))) {modelSpan.end({status: 'cancelled'}); span.end({status: 'cancelled'}); return;}
        await this.options.run({turn, signal, emit: async text => {
          const accepted = await this.store.append(id, 'delta', {text});
          if (accepted) {eventCount++; firstTokenMs ??= performance.now() - startedAt;} return accepted;
        }}); await this.complete(id);
      } else {
        const events=this.options.routedRun?.(turn,signal,this.store.routingJournal)??runRoutedTurn({input: inputFor(turn), catalog: MOCK_CATALOG, policy: LOCAL_POLICY, adapters: [syntheticAdapter(turn)], journal: this.store.routingJournal, signal});
        for await (const event of events) {
          signal.throwIfAborted();
          if (!(await this.store.mapRoutingEvent(id, event))) break;
          if (event.type === 'usage') usage = {inputTokens: event.inputTokens, outputTokens: event.outputTokens};
          if (event.type === 'text-delta') {eventCount++; firstTokenMs ??= performance.now() - startedAt;}
          if (event.type === 'route') this.log({event: 'route_selected', turnId: id, routeId: event.routeId, provider: event.provider, model: event.model, attempt: event.attempt});
        }
      }
      const current = await this.store.getTurn(id);
      const status = current.status === 'completed' ? 'ok' : current.status === 'cancelled' ? 'cancelled' : 'error';
      modelSpan.end({status, ...(usage === undefined ? {} : {usage}), metrics: {eventCount, ...(firstTokenMs === undefined ? {} : {firstTokenMs})}}); span.end({status});
      this.log({event: 'turn_finished', turnId: id, status: current.status, durationMs: performance.now() - startedAt});
    } catch {
      const code = this.stopping ? 'interrupted' : 'runner_failed';
      let status: 'error' | 'cancelled' = 'error';
      try {
        if ((await this.store.getTurn(id)).status === 'cancelled') status = 'cancelled';
        await this.store.append(id, 'error', {code, message: this.stopping ? 'Server stopped during this turn. Start a new turn to retry.' : 'The local runner failed. Start a new turn to retry.'}, 'failed');
      } catch { this.log({event: 'turn_persistence_failed', turnId: id}); }
      try {modelSpan?.end({status, ...(usage === undefined ? {} : {usage}), errorCode: status === 'cancelled' ? 'cancelled' : 'internal'}); span?.end({status, errorCode: status === 'cancelled' ? 'cancelled' : 'internal'});}
      catch {this.log({event: 'telemetry_write_failed', turnId: id});}
      this.log({event: 'turn_failed', turnId: id, code, durationMs: performance.now() - startedAt});
    }
  }
  async cancel(id: string) {
    const turn = await this.store.cancel(id);
    this.active.get(id)?.controller.abort();
    const timer = this.retryTimers.get(id);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(id); this.pending.delete(id);
    return turn;
  }
  async shutdown() {
    this.stopping = true; for (const timer of this.retryTimers.values()) clearTimeout(timer); this.retryTimers.clear(); this.pending.clear();
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    for (const {controller} of this.active.values()) controller.abort();
    const pending = [...this.active.values()].map(a => a.promise);
    if (this.sweepPromise) pending.push(this.sweepPromise);
    await Promise.allSettled(pending); this.tools?.close();
  }
}
