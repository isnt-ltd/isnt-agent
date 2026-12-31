import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LOCAL_POLICY,
  MOCK_CATALOG,
  ProviderFailure,
  runRoutedTurn,
  type ProviderAdapter
} from '@isnt/routing';
import { createTelemetry, type SpanEnded, type TraceRecord } from '@isnt/telemetry';
import { MemoryStore } from '../src/memory-store.js';
import { TurnRunner } from '../src/runner.js';

async function exercise(adapter: ProviderAdapter) {
  const store = new MemoryStore(),
    records: TraceRecord[] = [];
  let invocations = 0;
  const runner = new TurnRunner(store, {
    telemetry: createTelemetry({
      sink: {
        write: (record) => {
          records.push(record);
        }
      }
    }),
    routedRun: (turn, signal, journal) => {
      invocations++;
      return runRoutedTurn({
        input: {
          turnId: turn.id,
          messages: [{ role: 'user', content: 'synthetic usage', dataClass: 'synthetic' }]
        },
        catalog: MOCK_CATALOG,
        policy: LOCAL_POLICY,
        adapters: [adapter],
        signal,
        journal
      });
    }
  });
  try {
    const session = await store.createSession();
    const { turn } = await store.createTurn(session.id, 'synthetic usage', 'usage-test');
    runner.schedule(turn.id);
    for (let i = 0; i < 1000; i++) {
      if (records.some((record) => record.type === 'span.ended' && record.kind === 'agent')) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const model = records.filter(
      (record): record is SpanEnded => record.type === 'span.ended' && record.kind === 'model'
    );
    assert.equal(model.length, 1);
    // Terminal request retry and event replay must not call the host/provider or emit another model span.
    const retry = await store.createTurn(session.id, 'synthetic usage', 'usage-test');
    assert.equal(retry.created, false);
    runner.schedule(retry.turn.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const events = await store.getEvents(turn.id, 0);
    assert.deepEqual(await store.getEvents(turn.id, 0), events);
    assert.equal(invocations, 1);
    assert.equal(
      records.filter((record) => record.type === 'span.started' && record.kind === 'model').length,
      1
    );
    return { model: model[0]!, events, turn: await store.getTurn(turn.id) };
  } finally {
    await runner.shutdown();
  }
}

test('model telemetry uses latest measured usage snapshot without summing repeated totals', async () => {
  const { model, events } = await exercise({
    id: 'mock',
    async *stream() {
      yield { type: 'usage', inputTokens: 7, outputTokens: 1 };
      yield { type: 'usage', inputTokens: 7, outputTokens: 3 };
      yield { type: 'usage', inputTokens: 7, outputTokens: 3 };
      yield { type: 'finish' };
    }
  });
  assert.deepEqual(model.usage, { inputTokens: 7, outputTokens: 3 });
  assert.equal(events.filter((event) => event.event === 'usage').length, 3);
  assert.equal(model.status, 'ok');
});

test('unknown usage stays absent while measured zero remains zero', async () => {
  const unknown = await exercise({
    id: 'mock',
    async *stream() {
      yield { type: 'finish' };
    }
  });
  assert.deepEqual(unknown.model.usage, {});
  const zero = await exercise({
    id: 'mock',
    async *stream() {
      yield { type: 'usage', inputTokens: 0, outputTokens: 0 };
      yield { type: 'finish' };
    }
  });
  assert.deepEqual(zero.model.usage, { inputTokens: 0, outputTokens: 0 });
  assert.equal(Object.hasOwn(zero.model.usage, 'costUsd'), false);
});

test('safe pre-stream fallback reports only the selected provider attempt usage', async () => {
  const calls: string[] = [];
  const { model, turn } = await exercise({
    id: 'mock',
    async *stream(_input, route) {
      calls.push(route.id);
      if (route.id === 'mock-quality')
        throw new ProviderFailure('synthetic_pre_stream', { retryable: true, safeToFallback: true });
      yield { type: 'usage', inputTokens: 4, outputTokens: 2 };
      yield { type: 'finish' };
    }
  });
  assert.deepEqual(calls, ['mock-quality', 'mock-fast']);
  assert.equal(turn.route?.routeId, 'mock-fast');
  assert.deepEqual(model.usage, { inputTokens: 4, outputTokens: 2 });
});

test('accepted usage survives failure and closes fallback', async () => {
  let calls = 0;
  const { model, turn } = await exercise({
    id: 'mock',
    async *stream() {
      calls++;
      yield { type: 'usage', inputTokens: 5, outputTokens: 2 };
      throw new ProviderFailure('synthetic_after_usage', { retryable: true, safeToFallback: true });
    }
  });
  assert.equal(calls, 1);
  assert.equal(turn.status, 'failed');
  assert.equal(model.status, 'error');
  assert.deepEqual(model.usage, { inputTokens: 5, outputTokens: 2 });
});
