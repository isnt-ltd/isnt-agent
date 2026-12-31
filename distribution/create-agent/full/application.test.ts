import assert from 'node:assert/strict';
import test from 'node:test';
import { application, registry, report } from './application.ts';

test('only the permitted shop can submit this reviewed stock report', async () => {
  const source = { sourceId: 'stock', text: '12' };
  assert.deepEqual(application.pins.reports, [report.reference]);
  const module = registry.resolve('sample-shop', report.reference, source);
  const unavailable = async () => {
    throw new Error('This report requires no external access');
  };
  const result = await module.run({
    source,
    read: unavailable,
    model: unavailable,
    signal: new AbortController().signal,
  });
  assert.deepEqual(module.output.parse(result), { order: 8 });
  assert.throws(
    () => registry.resolve('other-shop', report.reference, source),
    /report_module_denied/,
  );
  assert.throws(
    () => registry.resolve('sample-shop', { ...report.reference, digest: '0'.repeat(64) }, source),
    /report_module_denied/,
  );
  assert.throws(
    () => registry.resolve('sample-shop', report.reference, { ...source, text: 'unknown' }),
    /invalid_module_source/,
  );
});
