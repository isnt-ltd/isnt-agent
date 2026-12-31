import { parseRoutedResult } from '@isnt/contracts/routed-result';
import { applyToolEvent, toolEventNames } from './tool-events.ts';
import type { AgentClient, AgentTurn, PendingSubmission, SessionReference, SessionStorage, TurnEvent, ReviewDecisionRequest } from './types.ts';

export type AgentPhase = 'loading' | 'idle' | 'submitting' | 'streaming' | 'reconnecting' | 'paused' | 'error';
export interface AgentState {
  sessionId?: string; turns: AgentTurn[]; phase: AgentPhase;
  pending?: PendingSubmission; reviewDecision?: ReviewDecisionRequest; error?: string; notice?: string;
}
const messageOf = (error: unknown) => error instanceof Error ? error.message : 'The request failed. Try again.';
const isActive = (turn: AgentTurn) => turn.status === 'running' || turn.status === 'queued';

/** Framework-independent session state, also usable by non-chat hosts. */
export class AgentSessionController {
  readonly client: AgentClient;
  readonly storage: SessionStorage;
  private state: AgentState = { turns: [], phase: 'loading' };
  private listeners = new Set<() => void>();
  private initializing?: Promise<void>;
  private initialized = false;
  private attached = false;
  private stream?: AbortController;
  constructor(client: AgentClient, storage: SessionStorage) { this.client = client; this.storage = storage; }
  getSnapshot = (): AgentState => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(patch: Partial<AgentState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private save(pending = this.state.pending) {
    if (!this.state.sessionId) return;
    try { this.storage.save({ sessionId: this.state.sessionId, pending, reviewDecision: this.state.reviewDecision }); }
    catch { this.set({ notice: 'Browser storage is unavailable. This session will not restore automatically.' }); }
  }
  async start(): Promise<void> {
    this.attached = true;
    if (!this.initializing && !this.initialized) this.initializing = this.restore();
    await this.initializing;
    if (this.attached && !this.stream && !this.state.pending) this.resume();
  }
  disconnect() { this.attached = false; this.stream?.abort(); this.stream = undefined; }
  private async restore() {
    this.set({ phase: 'loading', error: undefined });
    try {
      let reference: SessionReference | undefined;
      try { reference = this.storage.load(); }
      catch { this.set({ notice: 'The saved session could not be read. A new local session was started.' }); }
      if (reference) {
        const session = await this.client.getSession(reference.sessionId);
        if (session.id !== reference.sessionId) throw new Error('The server returned a different session.');
        const pending = reference.pending && !session.turns.some(turn => turn.requestId === reference.pending?.requestId) ? reference.pending : undefined;
        this.set({ sessionId: session.id, turns: session.turns, pending, phase: pending ? 'error' : 'idle', error: pending ? 'A previous send has an uncertain outcome. Retry the same request to recover it.' : undefined });
        const reviewDecision = reference.reviewDecision && session.turns.some(turn => turn.review?.id === reference.reviewDecision?.reviewId && turn.status === 'review_required') ? reference.reviewDecision : undefined;
        this.set({ reviewDecision, ...(reviewDecision ? { error: 'A previous review decision has an uncertain outcome. Retry it to confirm.' } : {}) });
        this.save(pending);
      } else {
        const session = await this.client.createSession();
        this.set({ sessionId: session.id, turns: [], pending: undefined, reviewDecision: undefined, phase: 'idle' });
        this.save();
      }
      this.initialized = true;
    } catch (error) {
      this.set({ phase: 'error', error: `${messageOf(error)} Retry restoring or start a new session.` });
    }
  }
  async retryRestore() { this.initialized = false; this.initializing = undefined; await this.start(); }
  async newSession() {
    if (this.state.phase === 'submitting') return;
    this.stream?.abort(); this.stream = undefined;
    this.set({ phase: 'loading', error: undefined });
    try {
      const session = await this.client.createSession();
      this.set({ sessionId: session.id, turns: [], pending: undefined, reviewDecision: undefined, phase: 'idle' });
      this.initialized = true; this.save();
    } catch (error) { this.set({ phase: 'error', error: messageOf(error) }); }
  }
  async send(message: string) {
    if (!message.trim() || !this.state.sessionId || this.state.pending || this.state.turns.some(turn => isActive(turn) || turn.status === 'review_required') || this.state.phase === 'submitting') return;
    const pending = { message: message.trim(), requestId: crypto.randomUUID() };
    this.set({ pending, phase: 'submitting', error: undefined }); this.save(pending);
    await this.submit(pending);
  }
  async retrySend() { if (this.state.pending && this.state.phase !== 'submitting') await this.submit(this.state.pending); }
  private async submit(pending: PendingSubmission) {
    const sessionId = this.state.sessionId;
    if (!sessionId) return;
    this.set({ phase: 'submitting', error: undefined });
    try {
      const { id } = await this.client.createTurn(sessionId, pending);
      const existing = this.state.turns.find(turn => turn.id === id);
      const turn: AgentTurn = existing ?? { id, ...pending, output: '', status: 'queued', lastEventId: 0 };
      this.set({ turns: existing ? this.state.turns : [...this.state.turns, turn], pending: undefined, phase: 'idle' });
      this.save();
      if (this.attached) this.connect(turn);
    } catch (error) { this.set({ phase: 'error', error: `${messageOf(error)} Retry sending to reuse this request safely.` }); }
  }
  pause() {
    this.stream?.abort(); this.stream = undefined;
    this.set({ phase: 'paused', error: undefined, notice: 'Updates paused. The server may still be working. Resume to catch up.' });
  }
  resume() {
    const active = [...this.state.turns].reverse().find(isActive);
    if (active && !this.stream) this.connect(active);
  }
  private connect(turn: AgentTurn) {
    const abort = new AbortController();
    this.stream?.abort(); this.stream = abort;
    this.set({ phase: 'streaming', error: undefined, notice: this.state.notice?.startsWith('Updates paused.') ? undefined : this.state.notice });
    void this.client.streamTurn(turn.id, {
      after: turn.lastEventId, signal: abort.signal,
      onConnection: connection => { if (!abort.signal.aborted) this.set({ phase: connection === 'reconnecting' ? 'reconnecting' : 'streaming' }); },
      onEvent: event => { if (!abort.signal.aborted) this.applyEvent(turn.id, event); },
    }).then(() => { if (!abort.signal.aborted) this.set({ phase: 'idle' }); })
      .catch(error => { if (!abort.signal.aborted) this.set({ phase: 'error', error: messageOf(error) }); })
      .finally(() => { if (this.stream === abort) this.stream = undefined; });
  }
  private applyEvent(turnId: string, event: TurnEvent) {
    const turns = this.state.turns.map(turn => {
      if (turn.id !== turnId || event.id <= turn.lastEventId) return turn;
      const next = { ...turn, lastEventId: event.id };
      if (toolEventNames.has(event.event)) {
        next.tools = applyToolEvent(turn.tools ?? [], event);
        if (next.status === 'queued' || ['tool_started', 'tool_result'].includes(event.event)) next.status = 'running';
      } else if (event.event === 'delta') {
        if (typeof event.data.text !== 'string') throw new Error('A response update did not contain text.');
        next.output += event.data.text; next.status = 'running';
      } else if (event.event === 'completed') {
        next.status = event.data.status === 'cancelled' ? 'cancelled' : 'completed';
        if (next.status === 'completed' && event.data.result !== undefined) next.result = parseRoutedResult(event.data.result);
        if (typeof event.data.output === 'string') next.output = event.data.output;
      }
      else if (event.event === 'error') { next.status = 'error'; next.error = typeof event.data.message === 'string' ? event.data.message : 'The agent could not finish this turn.'; }
      else if (event.event === 'cancelled') next.status = 'cancelled';
      else if (event.event === 'review_required') {
        const id = event.data.reviewId ?? event.data.id;
        const reason = event.data.summary ?? event.data.reason;
        if (typeof id !== 'string' || typeof reason !== 'string') throw new Error('The review request was incomplete.');
        next.status = 'review_required'; next.review = { id, reason };
      }
      return next;
    });
    this.set({ turns });
  }
  async cancel() {
    const turn = [...this.state.turns].reverse().find(isActive);
    if (!turn || !this.client.cancelTurn) { this.pause(); return; }
    try { await this.client.cancelTurn(turn.id); await this.refresh(); }
    catch (error) { this.set({ error: `Cancellation was not confirmed. ${messageOf(error)}` }); }
  }
  async resolveReview(reviewId: string, decision: 'approve' | 'reject') {
    if (!this.client.resolveReview) return;
    const existing = this.state.reviewDecision;
    if (existing && (existing.reviewId !== reviewId || existing.decision !== decision)) return;
    const reviewDecision = existing ?? { reviewId, decision, requestId: crypto.randomUUID() };
    this.set({ reviewDecision, error: undefined }); this.save();
    try {
      await this.client.resolveReview(reviewId, decision, reviewDecision.requestId);
      await this.refresh(); this.set({ reviewDecision: undefined }); this.save();
    } catch (error) { this.set({ error: `The review decision was not confirmed. ${messageOf(error)}` }); }
  }
  async retryReview() {
    if (this.state.reviewDecision) await this.resolveReview(this.state.reviewDecision.reviewId, this.state.reviewDecision.decision);
  }
  async refresh() {
    if (!this.state.sessionId) return;
    this.stream?.abort(); this.stream = undefined;
    const session = await this.client.getSession(this.state.sessionId);
    this.set({ turns: session.turns, phase: 'idle' });
    if (this.attached) this.resume();
  }
}
