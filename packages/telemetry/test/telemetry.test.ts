import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createTelemetry, exportRedacted, redactForExport, summarizeSpans, TelemetryError,
  type EndSpan, type RedactedTraceRecord, type StartSpan, type TraceContext, type TraceRecord,
} from '@isnt/telemetry';
import { createLocalJsonlSink } from '@isnt/telemetry/node';

const sessionId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
function fixture() {
  const records: TraceRecord[] = [];
  let wall = 1_000;
  let mono = 100;
  const telemetry = createTelemetry({
    sink: { write(record) { records.push(record); } },
    labels: { route: ['balanced'], model: ['synthetic-model'], tool: ['synthetic-search'], evaluator: ['evidence-check'] },
    clock: { wallTimeMs: () => wall, monotonicMs: () => mono },
  });
  return { records, telemetry, advance(ms: number) { mono += ms; wall += ms; }, setWall(ms: number) { wall = ms; } };
}

test('public API records a synthetic agent/model tree with monotonic duration and measured usage', () => {
  const f = fixture();
  const trace = f.telemetry.startTrace({ sessionId, runId });
  const root = trace.startSpan({ kind: 'agent', labels: { route: 'balanced' } });
  const model = trace.startSpan({ kind: 'model', parentSpanId: root.spanId, labels: { model: 'synthetic-model' } });
  f.advance(12);
  f.setWall(900);
  model.end({ status: 'ok', usage: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 5, costUsd: 0 }, metrics: { firstTokenMs: 4 } });
  root.end({ status: 'escalated', errorCode: 'missing_evidence', metrics: { missingEvidenceCount: 1 } });
  f.telemetry.flush();
  assert.equal(f.records.length, 4);
  assert.deepEqual(f.records.map(r => r.sequence), [1, 2, 3, 4]);
  const end = f.records[2];
  assert.equal(end?.type, 'span.ended');
  if (end?.type !== 'span.ended') throw new Error('expected end');
  assert.equal(end.parentSpanId, root.spanId);
  assert.equal(end.traceId, trace.context.traceId);
  assert.equal(end.durationMs, 12);
  assert.equal(end.endedAtMs, 900);
  assert.equal(end.sessionId, sessionId);
  assert.equal(end.usage.inputTokens, 10);
  assert.equal(end.metrics.firstTokenMs, 4);
});

test('unknown content fields never cross the sink boundary, including nested usage and labels', () => {
  const f = fixture();
  const secret = 'synthetic forbidden prompt and api-key';
  const trace = f.telemetry.startTrace(JSON.parse(JSON.stringify({ sessionId, prompt: secret, document: secret })) as TraceContext);
  const span = trace.startSpan(JSON.parse(JSON.stringify({ kind: 'tool', labels: { tool: 'synthetic-search', arguments: secret }, arguments: { query: secret }, image: secret })) as StartSpan);
  span.end(JSON.parse(JSON.stringify({ status: 'error', errorCode: 'internal', error: { message: secret, stack: secret }, output: secret, usage: { inputTokens: 0, prompt: secret }, metrics: { retryCount: 1, text: secret } })) as EndSpan);
  assert.equal(JSON.stringify(f.records).includes(secret), false);
  assert.equal(JSON.stringify(f.records).includes('prompt'), false);
  assert.equal(Object.isFrozen(f.records[0]), true);
  assert.equal(Object.isFrozen(f.records[0]?.labels), true);
});

test('no-op default works without a vendor or network transport', () => {
  const telemetry = createTelemetry();
  const span = telemetry.startTrace().startSpan({ kind: 'agent' });
  assert.equal(span.end({ status: 'refused', errorCode: 'policy_refusal' }), true);
  assert.equal(span.end({ status: 'ok' }), false);
  telemetry.flush();
});

test('correlation fields accept opaque UUIDs and reject content without echoing it', () => {
  assert.throws(() => createTelemetry().startTrace({ sessionId: 'synthetic-private@example.test' }), error => {
    assert.equal(error instanceof TelemetryError, true);
    assert.equal(String(error).includes('example'), false);
    return true;
  });
});

test('catalog is snapshotted and raw model/tool names cannot become high-cardinality metadata', () => {
  const aliases = ['safe'];
  const telemetry = createTelemetry({ labels: { model: aliases } });
  aliases.push('new');
  const trace = telemetry.startTrace();
  assert.throws(() => trace.startSpan({ kind: 'model', labels: { model: 'new' } }), TelemetryError);
  assert.throws(() => trace.startSpan({ kind: 'model', labels: { model: 'synthetic-private@example.test' } }), TelemetryError);
  assert.doesNotThrow(() => trace.startSpan({ kind: 'model', labels: { model: 'safe' } }));
});

test('parent spans must belong to the same trace', () => {
  const f = fixture();
  const first = f.telemetry.startTrace().startSpan({ kind: 'agent' });
  assert.throws(() => f.telemetry.startTrace().startSpan({ kind: 'tool', parentSpanId: first.spanId }), TelemetryError);
});

test('invalid numeric telemetry is rejected before accepting end; caller can correct it', () => {
  for (const result of [
    { status: 'ok', usage: { inputTokens: -1 } },
    { status: 'ok', usage: { outputTokens: Infinity } },
    { status: 'ok', usage: { inputTokens: 0.5 } },
    { status: 'ok', usage: { inputTokens: 1, cachedInputTokens: 2 } },
    { status: 'ok', metrics: { retryCount: 0.5 } },
    { status: 'ok', metrics: { evaluationScore: 1.01 } },
  ] as const) {
    const f = fixture();
    const span = f.telemetry.startTrace().startSpan({ kind: 'model' });
    assert.throws(() => span.end(result), TelemetryError);
    assert.equal(f.records.length, 1);
    assert.equal(span.end({ status: 'ok' }), true);
  }
});

test('sink failures surface with a fixed code; successful end is idempotent', () => {
  let fail = false;
  const records: TraceRecord[] = [];
  const telemetry = createTelemetry({ sink: {
    write(record) {
      if (fail) throw new Error('synthetic-secret from adapter');
      records.push(record);
    },
    flush() { throw new Error('synthetic-secret in flush'); },
  } });
  const span = telemetry.startTrace().startSpan({ kind: 'tool' });
  fail = true;
  assert.throws(() => span.end({ status: 'error' }), error => error instanceof TelemetryError && error.code === 'write_failed' && !String(error).includes('synthetic-secret'));
  fail = false;
  assert.equal(span.end({ status: 'error' }), true);
  assert.equal(span.end({ status: 'ok' }), false);
  assert.equal(records.length, 2);
  assert.throws(() => telemetry.flush(), error => error instanceof TelemetryError && error.code === 'flush_failed');
});

test('JSONL public entry point persists, appends, protects file permissions, and closes idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isnt-telemetry-'));
  try {
    const path = join(dir, 'nested', 'traces.jsonl');
    const sink = createLocalJsonlSink({ path });
    const telemetry = createTelemetry({ sink });
    const span = telemetry.startTrace({ sessionId }).startSpan({ kind: 'agent' });
    span.end({ status: 'ok', metrics: { eventCount: 3 } });
    span.end({ status: 'ok' });
    telemetry.flush();
    sink.close();
    sink.close();
    assert.equal(statSync(path).mode & 0o077, 0);
    const records = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as TraceRecord);
    assert.equal(records.length, 2);
    assert.equal(records[0]?.sessionId, sessionId);
    const resumed = createLocalJsonlSink({ path });
    const another = createTelemetry({ sink: resumed }).startTrace().startSpan({ kind: 'review' });
    another.end({ status: 'escalated' });
    resumed.close();
    assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 4);
    assert.throws(() => telemetry.startTrace().startSpan({ kind: 'agent' }), TelemetryError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('local sink strips runtime extra fields even when called directly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isnt-telemetry-'));
  try {
    const f = fixture();
    f.telemetry.startTrace().startSpan({ kind: 'agent' }).end({ status: 'ok' });
    const path = join(dir, 'traces.jsonl');
    const sink = createLocalJsonlSink({ path });
    const record = f.records[1];
    assert.ok(record);
    sink.write(Object.assign({}, record, { prompt: 'synthetic forbidden content', toolArguments: { key: 'secret' } }));
    sink.close();
    assert.equal(readFileSync(path, 'utf8').includes('synthetic forbidden'), false);
    assert.equal(readFileSync(path, 'utf8').includes('toolArguments'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('local sink refuses permissive files and a symlink target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isnt-telemetry-'));
  try {
    const target = join(dir, 'target.jsonl');
    writeFileSync(target, '');
    chmodSync(target, 0o644);
    assert.throws(() => createLocalJsonlSink({ path: target }), TelemetryError);
    chmodSync(target, 0o600);
    const link = join(dir, 'link.jsonl');
    symlinkSync(target, link);
    assert.throws(() => createLocalJsonlSink({ path: link }), TelemetryError);
    assert.equal(readFileSync(target, 'utf8'), '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('export requires explicit opt-in; no local IDs, labels, or content reach the adapter', async () => {
  const f = fixture();
  f.telemetry.startTrace({ sessionId, runId }).startSpan({ kind: 'model', labels: { model: 'synthetic-model' } }).end({ status: 'ok', usage: { outputTokens: 3 } });
  const record = f.records[1];
  assert.ok(record);
  const hostile = Object.assign({}, record, { prompt: 'synthetic secret', image: { url: 'private' } });
  let exported: readonly RedactedTraceRecord[] = [];
  let called = 0;
  const send = (records: readonly RedactedTraceRecord[]) => { called++; exported = records; };
  await exportRedacted([hostile], { enabled: false, send });
  assert.equal(called, 0);
  await exportRedacted([hostile], { enabled: true, send });
  assert.equal(called, 1);
  for (const forbidden of [sessionId, runId, 'synthetic-model', 'synthetic secret']) assert.equal(JSON.stringify(exported).includes(forbidden), false);
  assert.equal(Object.isFrozen(exported), true);
  assert.equal(Object.isFrozen(exported[0]), true);
  assert.deepEqual(exported[0]?.labels, {});
});

test('export rejects invalid strings and preserves fixed status and measured metrics', () => {
  const f = fixture();
  f.telemetry.startTrace().startSpan({ kind: 'evaluation' }).end({ status: 'refused', errorCode: 'policy_refusal', metrics: { evaluationScore: 0.5 } });
  const record = f.records[1];
  assert.ok(record);
  assert.throws(() => redactForExport(Object.assign({}, record, { status: 'synthetic-secret' })), TelemetryError);
  const redacted = redactForExport(record);
  assert.equal(redacted.type, 'span.ended');
  if (redacted.type === 'span.ended') {
    assert.equal(redacted.status, 'refused');
    assert.equal(redacted.metrics.evaluationScore, 0.5);
  }
});

test('summary separates unknown usage from measured zero, filters kind, and deduplicates completed spans', () => {
  const f = fixture();
  const trace = f.telemetry.startTrace();
  const a = trace.startSpan({ kind: 'model' });
  f.advance(10);
  a.end({ status: 'ok', usage: { inputTokens: 0, outputTokens: 5, costUsd: 0 } });
  const b = trace.startSpan({ kind: 'model' });
  f.advance(20);
  b.end({ status: 'refused' });
  trace.startSpan({ kind: 'agent' }).end({ status: 'ok' });
  trace.startSpan({ kind: 'model' });
  const end = f.records[1];
  assert.ok(end);
  const summary = summarizeSpans([...f.records, end], 'model');
  assert.equal(summary.completed, 2);
  assert.equal(summary.statuses.refused, 1);
  assert.deepEqual(summary.durationMs, { p50: 10, p95: 20 });
  assert.equal(summary.usageTotals.inputTokens, 0);
  assert.equal(summary.usageKnownSpans.inputTokens, 1);
  assert.equal(summary.usageTotals.cachedInputTokens, undefined);
  assert.equal(summary.usageKnownSpans.cachedInputTokens, 0);
  assert.deepEqual(summarizeSpans([], 'model').durationMs, { p50: null, p95: null });
});

test('async sink acceptance is rejected rather than mistaken for durable completion', async () => {
  const telemetry = createTelemetry({ sink: { async write() { throw new Error('synthetic secret'); } } });
  assert.throws(() => telemetry.startTrace().startSpan({ kind: 'agent' }), error => error instanceof TelemetryError && error.code === 'write_failed');
  const telemetryWithAsyncFlush = createTelemetry({ sink: { write() {}, async flush() { throw new Error('synthetic secret'); } } });
  assert.throws(() => telemetryWithAsyncFlush.flush(), error => error instanceof TelemetryError && error.code === 'flush_failed');
  await Promise.resolve();
});

test('failed end retries preserve record identity for consumer deduplication', () => {
  const attempts: TraceRecord[] = [];
  let fail = true;
  const telemetry = createTelemetry({ sink: { write(record) {
    attempts.push(record);
    if (record.type === 'span.ended' && fail) throw new Error('synthetic fsync failure after append');
  } } });
  const span = telemetry.startTrace().startSpan({ kind: 'review' });
  assert.throws(() => span.end({ status: 'escalated' }), TelemetryError);
  fail = false;
  span.end({ status: 'escalated' });
  assert.equal(attempts[1], attempts[2]);
  assert.equal(summarizeSpans(attempts, 'review').completed, 1);
});

test('reopen rejects an incomplete final record without truncating it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isnt-telemetry-'));
  try {
    const path = join(dir, 'traces.jsonl');
    const incomplete = '{"type":"span.started"';
    writeFileSync(path, incomplete, { mode: 0o600 });
    assert.throws(() => createLocalJsonlSink({ path }), TelemetryError);
    assert.equal(readFileSync(path, 'utf8'), incomplete);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
