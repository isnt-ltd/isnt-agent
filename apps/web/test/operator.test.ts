import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMockOperatorClient, OperatorError } from '../src/operator/mock-client.ts';
import { createOperatorFixture, createReviewFixtures, lookupRecords } from '../src/operator/fixtures.ts';
import { fieldError, metrics, validateDecision, validateValue } from '../src/operator/model.ts';
import { safeArtifactSource } from '../src/operator/ComparisonViewer.tsx';
import { ComparisonViewer } from '../src/operator/ComparisonViewer.tsx';
import { FeedbackReceipt, ReviewPanel } from '../src/operator/ReviewPanel.tsx';
import { Evaluations } from '../src/operator/Panels.tsx';
import type { OperatorSnapshot, ReviewerAuthorization, SubmitReviewDecision } from '../src/operator/types.ts';

const authorization: ReviewerAuthorization = { actorId: 'demo-reviewer', displayName: 'Demo reviewer', source: 'synthetic', canReview: true, scope: 'Synthetic only', reason: 'Test fixture permission' };
function browserStorage(): Storage { const values = new Map<string, string>(); return { get length() { return values.size; }, key: index => [...values.keys()][index] ?? null, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); }, clear: () => values.clear() }; }
function accepted(snapshot: OperatorSnapshot, reviewId = 'R-105'): SubmitReviewDecision {
  const review = snapshot.reviews.find(review => review.id === reviewId)!;
  return { requestId: crypto.randomUUID(), reviewId, expectedRevision: review.revision, disposition: 'resolve', fields: review.fields.map(field => ({ fieldId: field.id, action: 'accept', evidenceIds: [] })) };
}

test('multi-field decisions retain before/after, evidence provenance and single-review scope', async () => {
  const persisted = browserStorage(); const client = createMockOperatorClient({ storage: persisted, delayMs: 0 }); const snapshot = await client.getSnapshot(); const request = accepted(snapshot, 'R-104');
  request.fields[0] = { fieldId: 'supplier', action: 'correct', correctedValue: { kind: 'lookup', value: { ...lookupRecords[0], label: 'Browser-supplied label is not authoritative' } }, reason: 'Source supplier matched.', evidenceIds: ['order-source'] };
  request.fields[1] = { fieldId: 'quantity', action: 'correct', correctedValue: { kind: 'number', value: 16, unit: 'packs' }, reason: 'Source says 16 packs.', evidenceIds: ['order-source'] };
  request.fields[3] = { fieldId: 'delivery', action: 'reject', evidenceIds: [] };
  request.reason = 'Synthetic evidence checked.';
  const result = await client.recordDecision(request);
  assert.equal(result.review.status, 'completed'); assert.equal(result.review.revision, 2); assert.equal(result.feedback.outcome, 'corrected');
  const quantity = result.feedback.fields.find(field => field.fieldId === 'quantity')!;
  assert.deepEqual(quantity.before.suggested, { kind: 'number', value: 18, unit: 'packs' }); assert.deepEqual(quantity.after, { kind: 'number', value: 16, unit: 'packs' });
  assert.equal(quantity.evidence[0].provenance.sourceId, 'order-source'); assert.equal(quantity.reason, 'Source says 16 packs.');
  const supplier = result.feedback.fields[0].after; assert.equal(supplier.kind, 'lookup'); if (supplier.kind === 'lookup') assert.equal(supplier.value?.label, 'Pine Studio');
  assert.equal(result.feedback.actor.id, 'demo-reviewer'); assert.equal(result.feedback.ruleStatus, 'observation-only'); assert.equal(result.feedback.scope, 'single-review');
  const restored = await createMockOperatorClient({ storage: persisted, delayMs: 0 }).getSnapshot(); assert.deepEqual(restored.feedback.at(-1), result.feedback); assert.equal(restored.reviews.find(review => review.id === 'R-104')?.status, 'completed');
});
test('tool availability never authorizes a reviewer, including direct adapter calls', async () => {
  const client = createMockOperatorClient({ role: 'observer', delayMs: 0 }); const snapshot = await client.getSnapshot(); assert.ok(snapshot.services.some(service => service.availableToTools)); assert.equal(snapshot.authorization.canReview, false);
  const search = await client.searchLookup({ serviceId: 'demo-catalog', query: 'Pine', limit: 10 }); assert.equal(search.records.length, 2);
  await assert.rejects(client.recordDecision(accepted(snapshot)), error => error instanceof OperatorError && error.code === 'forbidden');
  assert.equal((await client.getSnapshot()).feedback.length, snapshot.feedback.length);
});
test('retries reuse a decision receipt and reject changed payloads or stale revisions', async () => {
  const persisted = browserStorage(); const client = createMockOperatorClient({ storage: persisted, delayMs: 0 }); const before = await client.getSnapshot(); const request = accepted(before);
  const first = await client.recordDecision(request); const second = await createMockOperatorClient({ storage: persisted, delayMs: 0 }).recordDecision(request); assert.equal(second.feedback.id, first.feedback.id);
  assert.equal((await client.getSnapshot()).feedback.length, before.feedback.length + 1);
  await assert.rejects(client.recordDecision({ ...request, reason: 'Different request with reused key' }), error => error instanceof OperatorError && error.code === 'conflict');
  await assert.rejects(client.recordDecision({ ...request, requestId: crypto.randomUUID() }), error => error instanceof OperatorError && error.code === 'conflict');
});
test('typed corrections reject invalid numbers, dates, enum values and unselected lookup text', () => {
  const review = createReviewFixtures()[0]; const quantity = review.fields[1];
  assert.match(validateValue(quantity, { kind: 'number', value: Number.NaN }) ?? '', /valid number/);
  assert.match(validateValue(quantity, { kind: 'number', value: 16.5 }) ?? '', /increments/);
  assert.match(validateValue(quantity, { kind: 'number', value: -1 }) ?? '', /valid number/);
  assert.ok(validateValue(review.fields[2], { kind: 'date', value: '2026-02-30' })); assert.equal(validateValue(review.fields[2], { kind: 'date', value: '2028-02-29' }), undefined);
  assert.ok(validateValue(review.fields[3], { kind: 'enum', value: 'unlisted' })); assert.ok(validateValue(review.fields[0], { kind: 'lookup', value: null }));
  assert.match(fieldError(review, quantity, { fieldId: quantity.id, action: 'correct', correctedValue: quantity.suggested, evidenceIds: [] }) ?? '', /matches the suggestion/);
});
test('missing evidence and unsupported types stay unresolved; escalation applies no values', async () => {
  const client = createMockOperatorClient({ delayMs: 0 }); const snapshot = await client.getSnapshot(); const review = snapshot.reviews.find(review => review.id === 'R-107')!; const request = accepted(snapshot, review.id);
  assert.ok(Object.keys(validateDecision(review, request)).length); await assert.rejects(client.recordDecision(request), error => error instanceof OperatorError && error.code === 'validation');
  const escalated = { ...request, disposition: 'escalate' as const, fields: request.fields.map(field => ({ ...field, action: 'defer' as const })), reason: 'Source missing and schema unsupported.' };
  const result = await client.recordDecision(escalated); assert.equal(result.review.status, 'escalated'); assert.equal(result.feedback.outcome, 'escalated'); assert.deepEqual(result.feedback.fields[0].after, review.fields[0].current);
  assert.equal(metrics(await client.getSnapshot()).correctedFields, metrics(snapshot).correctedFields);
  const invalidEvidence = { ...escalated, expectedRevision: 2, requestId: crypto.randomUUID(), fields: [{ ...escalated.fields[0], evidenceIds: ['unrelated-artifact'] }] };
  await assert.rejects(client.recordDecision(invalidEvidence), error => error instanceof OperatorError && error.code === 'validation');
});
test('lookup search supports stable IDs, versions, pagination, no matches and cancellation', async () => {
  const client = createMockOperatorClient({ delayMs: 0 });
  const first = await client.searchLookup({ serviceId: 'demo-catalog', query: 'Pine', limit: 1 }); assert.equal(first.records[0].id, 'supplier-100'); assert.equal(first.records[0].provenance.version, 'fixture-v1'); assert.ok(first.nextCursor);
  const second = await client.searchLookup({ serviceId: 'demo-catalog', query: 'Pine', limit: 1, cursor: first.nextCursor }); assert.equal(second.records[0].id, 'supplier-101');
  assert.equal((await client.searchLookup({ serviceId: 'demo-catalog', query: 'no-match', limit: 10 })).records.length, 0);
  await assert.rejects(client.searchLookup({ serviceId: 'workspace-directory', query: '', limit: 10 }), error => error instanceof OperatorError && error.code === 'unavailable');
  const abort = new AbortController(); abort.abort(); await assert.rejects(client.searchLookup({ serviceId: 'demo-catalog', query: 'Pine', limit: 10 }, abort.signal), /abort/i);
});
test('metrics use explicit, separate review and eval denominators; zero eligible fields is unavailable', () => {
  const snapshot = createOperatorFixture(authorization); const data = metrics(snapshot);
  assert.equal(data.queueSize, 4); assert.equal(data.correctedFields, 1); assert.equal(data.agreement, .5); assert.equal(data.evaluationPassed, 4); assert.equal(data.evaluationEligible, 6); assert.equal(data.evaluationSkipped, 2); assert.equal(data.evaluationAccuracy, 4 / 6);
  snapshot.feedback = []; snapshot.evaluations[0].assertions = snapshot.evaluations[0].assertions.map(assertion => ({ ...assertion, status: 'skipped' })); assert.equal(metrics(snapshot).agreement, null); assert.equal(metrics(snapshot).evaluationAccuracy, null);
});
test('artifact resolution never loads a live page URL; overlay requires declared alignment', () => {
  const review = createReviewFixtures()[2]; const artifact = review.comparisons[0].before;
  assert.ok(safeArtifactSource(artifact)?.startsWith('data:image/svg+xml'));
  assert.equal(safeArtifactSource({ ...artifact, src: 'https://example.com/live', provenance: { ...artifact.provenance, source: 'configured' } }), undefined);
  assert.equal(safeArtifactSource({ ...artifact, src: 'javascript:alert(1)' }), undefined);
  assert.equal(safeArtifactSource({ ...artifact, src: '/api/operator/artifacts/example/content', provenance: { ...artifact.provenance, source: 'configured' } }), '/api/operator/artifacts/example/content');
  const unaligned = { ...review.comparisons[0], alignment: 'unverified' as const }; const html = renderToStaticMarkup(createElement(ComparisonViewer, { comparisons: [unaligned] })); assert.match(html, /disabled=""[^>]*>Overlay/); assert.doesNotMatch(html, /<iframe/);
});
test('feedback is escaped and records reviewer/evidence context rather than creating a rule', async () => {
  const client = createMockOperatorClient({ delayMs: 0 }); const snapshot = await client.getSnapshot(); const request = accepted(snapshot); request.reason = '<img src=x onerror=alert(1)>';
  const result = await client.recordDecision(request); const html = renderToStaticMarkup(createElement(FeedbackReceipt, { feedback: result.feedback }));
  assert.match(html, /&lt;img/); assert.doesNotMatch(html, /<img/); assert.match(html, /Feedback is scoped to this review/); assert.match(html, /observation-only/);
});
test('review and evaluation surfaces expose labels, field groups, table names and sample status', () => {
  const client = createMockOperatorClient({ delayMs: 0 }); const snapshot = createOperatorFixture(authorization);
  const html = renderToStaticMarkup(createElement(ReviewPanel, { review: snapshot.reviews[0], client, authorization, onSaved() {}, onReload() {} }));
  assert.match(html, /Decision for Supplier/); assert.match(html, /type="radio"/); assert.match(html, /Review reason \(optional\)/); assert.match(html, /aria-label="Evidence comparison"/);
  const report = renderToStaticMarkup(createElement(Evaluations, { runs: snapshot.evaluations })); assert.match(report, /Illustrative report/); assert.match(report, /aria-label="Evaluation assertions table"/); assert.match(report, /tabindex="0"/);
});
test('an optional custom validator is explicit; absent plugins cannot silently approve a value', () => {
  const review = createReviewFixtures()[3]; const field = review.fields[0];
  assert.ok(validateValue(field, field.suggested));
  assert.equal(validateValue(field, field.suggested, { 'shipping-window-v1': value => value && typeof value === 'object' && !Array.isArray(value) && 'start' in value ? undefined : 'Missing start' }), undefined);
});
test('storage failure leaves no committed feedback and does not report success', async () => {
  const persisted = browserStorage(); persisted.setItem = () => { throw new Error('Quota exceeded'); }; const client = createMockOperatorClient({ storage: persisted, delayMs: 0 }); const before = await client.getSnapshot();
  await assert.rejects(client.recordDecision(accepted(before)), error => error instanceof OperatorError && error.code === 'storage');
  assert.equal((await client.getSnapshot()).feedback.length, before.feedback.length);
});
test('invalid suggested values cannot be accepted, and artifact queries are bounded', () => {
  const review = createReviewFixtures()[0]; review.fields[1].suggested = { kind: 'number', value: Number.NaN, unit: 'packs' };
  assert.match(fieldError(review, review.fields[1], { fieldId: 'quantity', action: 'accept', evidenceIds: [] }) ?? '', /suggestion is invalid/);
  const artifact = createReviewFixtures()[2].comparisons[0].before;
  assert.equal(safeArtifactSource({ ...artifact, src: '/api/operator/artifacts/example/content?url=https://outside.invalid', provenance: { ...artifact.provenance, source: 'configured' } }), undefined);
});
