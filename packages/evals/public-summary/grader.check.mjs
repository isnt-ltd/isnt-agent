import assert from 'node:assert/strict';
import test from 'node:test';
import { cases } from './cases.mjs';
import { gradeSummary } from './grader.mjs';
const result = (summary) => ({ kind: 'structured', value: { summary } });
for (const fixture of cases) {
  test(fixture.id + ' positive and negative controls', () => {
    assert.equal(gradeSummary(fixture, result(fixture.positive)).passed, true);
    assert.equal(gradeSummary(fixture, result(fixture.negative)).passed, false);
    assert.equal(gradeSummary(fixture, result(fixture.positive)).humanReviewRequired, true);
  });
}
test('missing, refused, oversized and malformed summaries cannot pass', () => {
  for (const bad of [
    undefined,
    { kind: 'refusal', reason: 'no' },
    result(''),
    result('x'.repeat(2001)),
    result(42),
    { kind: 'structured', value: [] }
  ])
    assert.equal(gradeSummary(cases[0], bad).passed, false);
});
test('lexical pass deliberately retains human review for unsupported additions', () => {
  const scored = gradeSummary(
    cases[0],
    result(cases[0].positive + ' The mayor will deliver them personally.')
  );
  assert.equal(scored.passed, true);
  assert.equal(scored.humanReviewRequired, true);
});
