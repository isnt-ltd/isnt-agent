import { planRoute, turnFingerprint, validateTurn } from './policy.ts';
import { ProviderFailure, RoutingError } from './types.ts';
import { assertAdapterSupport } from './capabilities.ts';
import { validateResult } from './schema.ts';
import { assertPlannedModelUnits, validatePinnedReservation } from './reservation.ts';
import type {
  ModelRoute,
  ProviderAdapter,
  RoutedEvent,
  RoutedPayload,
  RoutingCheckpoint,
  RoutingJournal,
  RoutingPolicy,
  TurnInput,
} from './types.ts';

/** Ephemeral demo/test implementation. The server must inject a durable journal. */
export class MemoryRoutingJournal implements RoutingJournal {
  private records = new Map<string, RoutingCheckpoint>();
  async read(turnId: string): Promise<RoutingCheckpoint | undefined> {
    const record = this.records.get(turnId);
    return record ? structuredClone(record) : undefined;
  }
  async create(record: RoutingCheckpoint): Promise<boolean> {
    if (this.records.has(record.plan.turnId)) return false;
    this.records.set(record.plan.turnId, structuredClone(record));
    return true;
  }
  async replace(
    turnId: string,
    expectedRevision: number,
    record: RoutingCheckpoint,
  ): Promise<boolean> {
    if (this.records.get(turnId)?.revision !== expectedRevision) return false;
    this.records.set(turnId, structuredClone(record));
    return true;
  }
}

export interface RunTurnOptions {
  input: TurnInput;
  catalog: readonly ModelRoute[];
  policy: RoutingPolicy;
  adapters: readonly ProviderAdapter[];
  journal: RoutingJournal;
  signal?: AbortSignal;
  /** Host-reserved units for all planned fallback attempts; independent of estimated USD. */
  plannedModelUnits?: number;
  /** SSE Last-Event-ID can map to this sequence. Resume returns saved events only. */
  afterSequence?: number;
}

export async function* runRoutedTurn(options: RunTurnOptions): AsyncGenerator<RoutedEvent> {
  // Snapshot caller-owned objects before yielding or calling arbitrary adapter code.
  const input = structuredClone(options.input);
  const policy = structuredClone(options.policy);
  const plannedModelUnits = options.plannedModelUnits;
  validateTurn(input, policy);
  if (plannedModelUnits !== undefined) assertPlannedModelUnits(plannedModelUnits);
  const after = options.afterSequence ?? 0;
  if (!Number.isInteger(after) || after < 0) throw new RoutingError('invalid_cursor');
  let checkpoint = await options.journal.read(input.turnId);
  if (checkpoint) {
    if (checkpoint.plan.fingerprint !== turnFingerprint(input))
      throw new RoutingError('turn_input_mismatch');
    if (
      input.messages.some((m) => m.dataClass === 'internal') &&
      checkpoint.plan.candidates.some(
        ({ route }) => route.provider !== policy.internalTextProviderId,
      )
    )
      throw new RoutingError('data_class_denied');
    validatePinnedReservation(checkpoint.plan, plannedModelUnits);
    if (checkpoint.status === 'running') throw new RoutingError('turn_in_progress_or_interrupted');
    for (const event of checkpoint.events) if (event.sequence > after) yield structuredClone(event);
    return;
  }
  if (after !== 0) throw new RoutingError('unknown_resume_cursor');
  if (options.signal?.aborted) throw new RoutingError('aborted');
  const adapters = new Map<string, ProviderAdapter>();
  for (const adapter of options.adapters) {
    if (adapters.has(adapter.id)) throw new RoutingError('duplicate_adapter');
    adapters.set(adapter.id, adapter);
  }
  const plan = planRoute(input, options.catalog, policy, plannedModelUnits);
  if (plan.candidates.some((c) => !adapters.has(c.route.provider)))
    throw new RoutingError('adapter_missing');
  for (const candidate of plan.candidates)
    assertAdapterSupport(input, candidate.route, adapters.get(candidate.route.provider)!.profile);
  checkpoint = { schemaVersion: 1, revision: 0, plan, status: 'running', attempts: [], events: [] };
  // This atomically pins the complete catalog snapshot before any provider call.
  if (!(await options.journal.create(checkpoint)))
    throw new RoutingError('turn_in_progress_or_interrupted');
  const persist = async (payload?: RoutedPayload): Promise<RoutedEvent | undefined> => {
    const expected = checkpoint!.revision;
    const event = payload
      ? ({
          ...payload,
          turnId: input.turnId,
          sequence: checkpoint!.events.length + 1,
          id: `${input.turnId}:${checkpoint!.events.length + 1}`,
        } as RoutedEvent)
      : undefined;
    if (event) checkpoint!.events.push(event);
    checkpoint!.revision += 1;
    if (!(await options.journal.replace(input.turnId, expected, checkpoint!)))
      throw new RoutingError('journal_conflict');
    return event ? structuredClone(event) : undefined;
  };
  let consumerFinished = false;
  try {
    for (const [index, candidate] of plan.candidates.entries()) {
      const route = candidate.route;
      const attempt: RoutingCheckpoint['attempts'][number] = {
        routeId: route.id,
        provider: route.provider,
        model: route.model,
        outcome: 'running',
      };
      checkpoint.attempts.push(attempt);
      await persist();
      let observed = false;
      let routed = false;
      let finished = false;
      let text = '';
      let result: import('./types.ts').ProviderResult | undefined;
      try {
        if (options.signal?.aborted) throw new RoutingError('aborted');
        for await (const event of adapters
          .get(route.provider)!
          .stream(structuredClone(input), structuredClone(route), options.signal)) {
          if (options.signal?.aborted) throw new RoutingError('aborted');
          // Any provider event, including usage/effect markers, closes fallback.
          observed = true;
          if (
            !['text-delta', 'usage', 'side-effect-started', 'finish'].includes(event.type) ||
            (event.type === 'usage' &&
              ![event.inputTokens, event.outputTokens].every(
                (n) => Number.isSafeInteger(n) && n >= 0,
              ))
          )
            throw new ProviderFailure('invalid_provider_event');
          if (!routed) {
            routed = true;
            yield (await persist({
              type: 'route',
              routeId: route.id,
              provider: route.provider,
              model: route.model,
              policyVersion: plan.policyVersion,
              attempt: index + 1,
            }))!;
          }
          if (event.type === 'finish') {
            result = validateResult(input, text, event.result);
            finished = true;
            break;
          }
          if (event.type === 'text-delta') {
            if (typeof event.text !== 'string' || text.length + event.text.length > 65_536)
              throw new ProviderFailure('output_limit_exceeded');
            text += event.text;
          }
          yield (await persist(event))!;
        }
        if (!finished) throw new ProviderFailure('incomplete_stream');
      } catch (error) {
        // Persistence and consumer failures must never trigger a second model.
        if (error instanceof RoutingError && error.code === 'journal_conflict') throw error;
        const code = options.signal?.aborted
          ? 'aborted'
          : error instanceof ProviderFailure || error instanceof RoutingError
            ? error.code
            : 'provider_error';
        const fallback =
          !options.signal?.aborted &&
          !observed &&
          error instanceof ProviderFailure &&
          error.retryable &&
          error.safeToFallback &&
          index + 1 < plan.candidates.length;
        attempt.outcome = fallback ? 'fallback' : 'failed';
        attempt.code = code;
        if (fallback) {
          await persist();
          continue;
        }
        checkpoint.status = 'failed';
        const failure = await persist({ type: 'failed', code });
        consumerFinished = true;
        yield failure!;
        return;
      }
      attempt.outcome = 'completed';
      checkpoint.status = 'completed';
      const completed = await persist({ type: 'completed', ...(result ? { result } : {}) });
      consumerFinished = true;
      yield completed!;
      return;
    }
  } finally {
    // Disconnect/early return leaves an explicit failed record, never a rerun.
    // On process death a durable 'running' record also blocks automatic reruns.
    if (!consumerFinished && checkpoint.status === 'running') {
      checkpoint.status = 'failed';
      const attempt = checkpoint.attempts.at(-1);
      if (attempt) {
        attempt.outcome = 'failed';
        attempt.code = 'interrupted';
      }
      await persist({ type: 'failed', code: 'interrupted' });
    }
  }
}
