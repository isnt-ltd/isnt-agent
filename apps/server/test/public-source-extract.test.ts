import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceUnits, selectedSource } from '../src/public-source-extract.js';

test('source partitions are reversible and contiguous selection never synthesizes prose', () => {
  const source = 'First sentence. Second sentence. Third sentence.';
  const units = sourceUnits(source)!;
  assert.equal(units.map(unit => unit.text).join(''), source);
  assert.equal(selectedSource(units, { decision: 'extract', unitIds: [0, 1], contextComplete: true }), 'First sentence. Second sentence.');
  for (const unitIds of [[0, 2], [0, 0], [2, 1], [4], [-1], [0.1], ['0'], []]) {
    assert.equal(selectedSource(units, { decision: 'extract', unitIds, contextComplete: true }), undefined);
  }
  for (const text of [
    'Notice: “Bring a ticket. Arrive early.” This applies Saturday.',
    "Notice: 'Bring a ticket. Arrive early.' This applies Saturday.",
    'The inspector says: «The bridge might reopen. No date is confirmed.» No report is published.',
    "Riders can't board without a ticket. Bring one."
  ]) assert.equal(sourceUnits(text)!.map(unit => unit.text).join(''), text);
  assert.equal(sourceUnits('Notice: “Unfinished.'), undefined);
  assert.equal(sourceUnits('Unexpected close.”'), undefined);
});
