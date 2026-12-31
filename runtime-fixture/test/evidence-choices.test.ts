import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectEvidence, interview } from '../src/evidence-choices';

const questions = [
  {
    id: 'source',
    question: 'When can the warehouse start packing?',
    options: ['Order', 'Payment'],
    source: 'Fulfillment',
  },
];
const notes = ['Pack as soon as the order arrives.', 'Wait for payment.'];
test('conflicting accounts remain proposals, unsupported citations and options are discarded', () => {
  const report = collectEvidence(questions, notes, [
    { id: 'source', option: 'Order', quote: notes[0]! },
    { id: 'source', option: 'Payment', quote: notes[1]! },
    { id: 'source', option: 'Payment', quote: 'Pack as soon' },
    { id: 'source', option: 'Order', quote: 'Nobody needs to review this.' },
    { id: 'source', option: 'Ship', quote: notes[0]! },
  ]);
  assert.equal(report.source!.conflict, true);
  assert.equal(report.source!.evidence.length, 2);
  assert.throws(() => interview(questions, {}));
  assert.deepEqual(interview(questions, {}, true), { source: 'Order' });
  assert.deepEqual(interview(questions, { source: 'Payment' }), { source: 'Payment' });
  assert.throws(() => interview(questions, { source: 'Other' }));
  assert.throws(() => interview(questions, { source: 'Order', approve: 'yes' }));
  assert.throws(() => interview([...questions, ...questions], { source: 'Order' }));
});
