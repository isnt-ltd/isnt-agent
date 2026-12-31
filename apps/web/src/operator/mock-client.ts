import { createOperatorFixture, lookupRecords } from './fixtures.ts';
import { outcome, validateDecision } from './model.ts';
import type { FieldDecisionInput, OperatorClient, OperatorSnapshot, ReviewFeedback, SubmitReviewDecision } from './types.ts';

export class OperatorError extends Error {
  readonly code: 'forbidden' | 'conflict' | 'validation' | 'storage' | 'unavailable';
  readonly fields?: Record<string, string>;
  constructor(code: OperatorError['code'], message: string, fields?: Record<string, string>) { super(message); this.name = 'OperatorError'; this.code = code; this.fields = fields; }
}
interface SavedState { schemaVersion: 1; reviews: OperatorSnapshot['reviews']; feedback: OperatorSnapshot['feedback']; requests?: Record<string, string>; }
const key = 'isnt-agent.operator.synthetic.v1';
const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal?.throwIfAborted();
  const stop = () => { clearTimeout(timer); reject(signal?.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});
/** A local-only demonstration adapter. Its simulated role cannot authorize any real backend action. */
export function createMockOperatorClient(options: { storage?: Storage; role?: 'reviewer' | 'observer'; delayMs?: number } = {}): OperatorClient {
  const authorization = { actorId: options.role === 'observer' ? 'demo-observer' : 'demo-reviewer', displayName: options.role === 'observer' ? 'Demo observer' : 'Demo reviewer', source: 'synthetic' as const, canReview: options.role !== 'observer', scope: 'Synthetic sandbox only', reason: options.role === 'observer' ? 'Observer role can inspect evidence and services but cannot record decisions.' : 'Simulated permission to decide synthetic reviews only.' };
  let state = createOperatorFixture(authorization);
  let requests: Record<string, string> = {};
  function load() {
    const raw = options.storage?.getItem(key);
    if (!raw) return;
    let saved: SavedState;
    try { saved = JSON.parse(raw) as SavedState; } catch { throw new OperatorError('storage', 'Saved synthetic feedback cannot be read. Export or reset the demo storage before continuing.'); }
    if (saved.schemaVersion !== 1 || !Array.isArray(saved.reviews) || !Array.isArray(saved.feedback)) throw new OperatorError('storage', 'The saved synthetic workspace has an unsupported schema.');
    requests = saved.requests ?? {};
    state = { ...state, reviews: saved.reviews, feedback: saved.feedback };
  }
  function persist(next: OperatorSnapshot, nextRequests: Record<string, string>) {
    try { options.storage?.setItem(key, JSON.stringify({ schemaVersion: 1, reviews: next.reviews, feedback: next.feedback, requests: nextRequests } satisfies SavedState)); }
    catch { throw new OperatorError('storage', 'Browser storage could not save this decision. No decision was committed.'); }
    state = next; requests = nextRequests;
  }
  return {
    async getSnapshot(signal) { await wait(options.delayMs ?? 30, signal); load(); return structuredClone(state); },
    async searchLookup(request, signal) {
      await wait(options.delayMs ?? 100, signal);
      if (request.serviceId !== 'demo-catalog') throw new OperatorError('unavailable', 'This lookup service has no configured adapter.');
      if (request.query.length > 100 || !Number.isInteger(request.limit) || request.limit < 1 || request.limit > 25) throw new OperatorError('validation', 'Search supports up to 100 characters and 25 results.');
      const offset = request.cursor ? Number(request.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new OperatorError('validation', 'The lookup cursor is invalid.');
      const query = request.query.trim().toLocaleLowerCase('en');
      const matches = lookupRecords.filter(record => `${record.id} ${record.label} ${record.description}`.toLocaleLowerCase('en').includes(query));
      return { records: structuredClone(matches.slice(offset, offset + request.limit)), queryId: crypto.randomUUID(), ...(offset + request.limit < matches.length ? { nextCursor: String(offset + request.limit) } : {}) };
    },
    async recordDecision(request: SubmitReviewDecision, signal) {
      await wait(options.delayMs ?? 60, signal); load();
      if (!authorization.canReview) throw new OperatorError('forbidden', 'This actor has no permission to record a review decision. Service availability does not grant it.');
      const previous = state.feedback.find(feedback => feedback.requestId === request.requestId);
      const review = state.reviews.find(review => review.id === request.reviewId);
      if (!review) throw new OperatorError('conflict', 'This review is no longer in the queue.');
      if (previous) {
        if (requests[request.requestId] !== JSON.stringify(request)) throw new OperatorError('conflict', 'This request ID was used with different decision values.');
        if (previous.reviewId !== request.reviewId) throw new OperatorError('conflict', 'This request ID belongs to another review.');
        return { review: structuredClone(review), feedback: structuredClone(previous) };
      }
      const errors = validateDecision(review, request);
      if (Object.keys(errors).length) throw new OperatorError(review.revision !== request.expectedRevision || review.status === 'completed' ? 'conflict' : 'validation', errors.form ?? 'Resolve the highlighted fields before recording a decision.', errors);
      const artifacts = review.comparisons.flatMap(comparison => [comparison.before, comparison.suggested]);
      const fields = review.fields.map(field => {
        const input: FieldDecisionInput = request.fields.find(item => item.fieldId === field.id)!;
        let after = input.action === 'accept' ? field.suggested : input.action === 'correct' ? input.correctedValue! : field.current;
        if (after.kind === 'lookup' && after.value) {
          const selected = after.value;
          const record = lookupRecords.find(record => record.id === selected.id && record.serviceId === field.lookupServiceId && record.provenance.version === selected.provenance.version);
          if (!record) throw new OperatorError('validation', 'The chosen catalog record changed. Search again before recording the decision.');
          after = { kind: 'lookup', value: structuredClone(record) };
        }
        return { fieldId: field.id, label: field.label, kind: field.kind, action: input.action, before: { current: structuredClone(field.current), suggested: structuredClone(field.suggested) }, after: structuredClone(after), ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}), evidence: input.evidenceIds.map(id => { const artifact = artifacts.find(artifact => artifact.id === id)!; return { artifactId: artifact.id, provenance: structuredClone(artifact.provenance) }; }) };
      });
      const feedback: ReviewFeedback = { id: crypto.randomUUID(), requestId: request.requestId, reviewId: review.id, reviewRevision: review.revision, reviewTitle: review.title, outcome: outcome(fields, request.disposition === 'escalate'), fields, ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}), actor: { id: authorization.actorId, displayName: authorization.displayName, source: 'synthetic' }, recordedAt: new Date().toISOString(), proposal: structuredClone(review.proposal), scope: 'single-review', ruleStatus: 'observation-only' };
      const updated = { ...review, revision: review.revision + 1, status: request.disposition === 'escalate' ? 'escalated' as const : 'completed' as const };
      persist({ ...state, reviews: state.reviews.map(item => item.id === review.id ? updated : item), feedback: [...state.feedback, feedback] }, { ...requests, [request.requestId]: JSON.stringify(request) });
      return { review: structuredClone(updated), feedback: structuredClone(feedback) };
    },
  };
}
