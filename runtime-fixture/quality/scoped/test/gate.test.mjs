import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateScopedQuality } from '../assertions.mjs';
import { gradeCapture } from '../gate.mjs';

const root = resolve(import.meta.dirname, '../../../..');
const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));

test('malformed or absent controlled evidence cannot qualify', () => {
  for (const value of [null, {}, [], [{ id: 'report-matched' }]]) {
    const grade = evaluateScopedQuality(manifest, value);
    assert.equal(grade.passed, false);
    assert.equal(grade.metrics.requiredChecks.denominator, 10);
  }
});

test('absent and extra case files are rejected without publishing a report', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quality-negative-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capture = join(dir, 'observations'),
    out = join(dir, 'report.json');
  await mkdir(capture, { mode: 0o700 });
  await assert.rejects(gradeCapture(root, capture, out, undefined));
  for (const { id } of manifest.cases)
    await writeFile(join(capture, id + '.json'), '{}', { mode: 0o600 });
  await writeFile(join(capture, 'unexpected.json'), '{}', { mode: 0o600 });
  await assert.rejects(gradeCapture(root, capture, out, undefined));
  await assert.rejects(readFile(out), { code: 'ENOENT' });
});

test('historical version1 manifest retains the original required denominator', () => {
  const legacy = { ...manifest, version: 1, cases: manifest.cases.slice(0, 6) };
  const grade = evaluateScopedQuality(legacy, []);
  assert.equal(grade.metrics.requiredChecks.denominator, 7);
  assert.equal(grade.passed, false);
});

test('historical version2 manifest retains its own denominator', () => {
  const legacy = { ...manifest, version: 2, cases: manifest.cases.slice(0, 8) };
  const grade = evaluateScopedQuality(legacy, []);
  assert.equal(grade.metrics.requiredChecks.denominator, 9);
  assert.equal(grade.passed, false);
});
