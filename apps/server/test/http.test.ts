import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createApi } from '../src/http.js';
import { MemoryStore } from '../src/memory-store.js';
import { createTelemetry, type TraceRecord } from '@isnt/telemetry';
import { TurnRunner, type AgentRun } from '../src/runner.js';
import type { TurnEvent } from '../src/types.js';

async function fixture(options: {run?: AgentRun; reviewEnabled?: boolean; chatEnabled?: boolean; telemetry?: ReturnType<typeof createTelemetry>; pollMs?: number} = {}) {
  const store = new MemoryStore();
  const runner = new TurnRunner(store, options);
  const server = createApi({store, runner, reviewEnabled: options.reviewEnabled, chatEnabled: options.chatEnabled, pollMs: options.pollMs ?? 1});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const post = (path: string, data: unknown, headers: Record<string, string> = {}) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(data)});
  const create = async () => {const response = await post('/api/sessions', {}); assert.equal(response.status, 201); return (await response.json() as {id: string}).id;};
  const turn = async (sessionId: string, message: string, requestId = randomUUID()) => {
    const response = await post(`/api/sessions/${sessionId}/turns`, {message, requestId});
    assert.equal(response.status, 202); return (await response.json() as {id: string}).id;
  };
  const events = async (id: string, after = 0, headers?: Record<string, string>) => {
    const response = await fetch(`${base}/api/turns/${id}/events?after=${after}`, {headers, signal: AbortSignal.timeout(4000)});
    assert.equal(response.status, 200);
    const text = await response.text();
    return text.split('\n\n').flatMap(frame => {
      const data = frame.split('\n').find(line => line.startsWith('data: '));
      if (!data) return [];
      return [{id: Number(frame.match(/id: (\d+)/)?.[1]), event: frame.match(/event: (\w+)/)?.[1], data: JSON.parse(data.slice(6))} as TurnEvent];
    });
  };
  const close = async () => {await runner.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await store.close();};
  return {store, runner, server, base, post, create, turn, events, close};
}

test('HTTP: committed stream, cursor replay, persistent snapshot and session separation', async t => {
  const f = await fixture(); t.after(f.close);
  const one = await f.create(), two = await f.create();
  const turn = await f.turn(one, 'Synthetic fixture only.');
  const events = await f.events(turn);
  assert.equal(events.at(-1)?.event, 'completed');
  assert.deepEqual(events.map(e => e.id), events.map((_, i) => i + 1));
  const snapshot = await (await fetch(f.base + '/api/sessions/' + one)).json() as any;
  const output = events.filter(e => e.event === 'delta').map(e => e.data.text).join('');
  assert.equal(snapshot.turns[0].output, output);
  assert.equal(snapshot.turns[0].status, 'completed');
  assert.equal((await f.store.getSession(two)).turns.length, 0);
  assert.deepEqual((await f.events(turn, 1)).map(e => e.id), events.slice(1).map(e => e.id));
  assert.deepEqual((await f.events(turn, 0, {'Last-Event-ID': String(events.length - 1)})).map(e => e.id), [events.length]);
  assert.deepEqual(await f.events(turn, events.length), []);
  assert.equal((await fetch(f.base + `/api/turns/${turn}/events?after=99999`)).status, 400);
});

test('HTTP: concurrent exact retries create one turn; conflicting payload and parallel turn rejected', async t => {
  const f = await fixture({run: async ({signal}) => {await pause(10000, undefined, {signal});}}); t.after(f.close);
  const session = await f.create(), key = randomUUID();
  const responses = await Promise.all(Array.from({length: 12}, () => f.post(`/api/sessions/${session}/turns`, {message: 'one', requestId: key})));
  assert.equal(responses.filter(r => r.status === 202).length, 1);
  const ids = await Promise.all(responses.map(async r => (await r.json() as any).id));
  assert.equal(new Set(ids).size, 1);
  assert.equal((await f.post(`/api/sessions/${session}/turns`, {message: 'changed', requestId: key})).status, 409);
  assert.equal((await f.post(`/api/sessions/${session}/turns`, {message: 'two', requestId: randomUUID()})).status, 409);
  assert.equal((await f.store.getSession(session)).turns.length, 1);
});

test('HTTP: approval is idempotent and bound to the turn', async t => {
  const f = await fixture(); t.after(f.close);
  const id = await f.turn(await f.create(), '[review] synthetic proposal');
  const initial = await f.events(id);
  assert.deepEqual(initial.map(e => e.event), ['review_required']);
  assert.equal((await f.store.getTurn(id)).status, 'awaiting_review');
  const key = randomUUID(), path = `/api/turns/${id}/review`;
  assert.equal((await f.post(path, {decision: 'approve', requestId: key})).status, 200);
  assert.equal((await f.post(path, {decision: 'approve', requestId: key})).status, 200);
  assert.equal((await f.post(path, {decision: 'reject', requestId: key})).status, 409);
  const after = await f.events(id, 1);
  assert.equal(after.at(-1)?.event, 'completed');
  assert.equal((await f.store.getTurn(id)).review?.status, 'approved');
  assert.equal((await f.store.getEvents(id, 0)).filter(e => e.event === 'completed').length, 1);
});

test('HTTP: reject and cancellation produce one terminal event and no later output', async t => {
  const f = await fixture({run: async ({emit, signal}) => {await emit('partial'); await pause(200, undefined, {signal}); await emit('must not appear');}}); t.after(f.close);
  const rejected = await f.turn(await f.create(), '[review] proposal');
  await f.events(rejected);
  const decision = {decision: 'reject', requestId: randomUUID()};
  await f.post(`/api/turns/${rejected}/review`, decision); await f.post(`/api/turns/${rejected}/review`, decision);
  assert.equal((await f.events(rejected, 1)).length, 1);
  const id = await f.turn(await f.create(), 'cancellable synthetic run');
  for (let i = 0; i < 100 && !(await f.store.getTurn(id)).output; i++) await pause(2);
  await f.post(`/api/turns/${id}/cancel`, {}); await f.post(`/api/turns/${id}/cancel`, {});
  await pause(20);
  const events = await f.events(id);
  assert.equal(events.filter(e => e.event === 'completed').length, 1);
  assert.equal((await f.store.getTurn(id)).status, 'cancelled');
  assert.equal((await f.store.getTurn(id)).output, 'partial');
});

test('HTTP: disconnect leaves work running; reconnect receives final event', async t => {
  const f = await fixture({run: async ({emit, signal}) => {await emit('first'); await pause(40, undefined, {signal}); await emit('last');}}); t.after(f.close);
  const id = await f.turn(await f.create(), 'disconnect fixture');
  const response = await fetch(`${f.base}/api/turns/${id}/events`);
  const reader = response.body!.getReader(); await reader.read(); await reader.cancel();
  const replay = await f.events(id);
  assert.equal(replay.at(-1)?.event, 'completed');
  assert.equal((await f.store.getTurn(id)).output, 'firstlast');
});

test('HTTP: failures visible, generic evidence patterns and review-disabled mode', async t => {
  const f = await fixture({reviewEnabled: false}); t.after(f.close);
  const id = await f.turn(await f.create(), '[fail]');
  const failed = await f.events(id);
  assert.equal(failed.at(-1)?.event, 'error');
  assert.equal(failed.at(-1)?.data.code, 'runner_failed');
  assert.equal(JSON.stringify(failed).includes('Synthetic runner failure'), false);
  const evidence = await f.turn(await f.create(), 'missing evidence'); await f.events(evidence);
  assert.match((await f.store.getTurn(evidence)).output, /evidence|Evidence/);
  const refusal = await f.turn(await f.create(), 'invent evidence'); await f.events(refusal);
  assert.match((await f.store.getTurn(refusal)).output, /cannot/i);
  const disabled = await f.turn(await f.create(), '[review]');
  assert.equal((await f.events(disabled)).some(e => e.event === 'review_required'), false);
  assert.equal((await f.post(`/api/turns/${disabled}/review`, {decision: 'approve', requestId: 'x'})).status, 409);
});

test('HTTP: body, media type, cursor, UUID and origin validation', async t => {
  const f = await fixture(); t.after(f.close);
  assert.equal((await f.post('/api/sessions', {}, {Origin: 'https://example.invalid'})).status, 403);
  assert.equal((await f.post('/api/sessions', {}, {'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await fetch(f.base + '/api/sessions', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{'})).status, 400);
  assert.equal((await f.post('/api/sessions', {data: 'x'.repeat(17000)})).status, 413);
  assert.equal((await fetch(f.base + '/api/sessions/not-a-uuid')).status, 400);
  assert.equal((await fetch(f.base + '/api/sessions/' + randomUUID())).status, 404);
  const session = await f.create();
  assert.equal((await f.post(`/api/sessions/${session}/turns`, {message: ' ', requestId: 'x'})).status, 400);
  assert.equal((await f.post(`/api/sessions/${session}/turns`, {message: 'ok', requestId: 'bad space'})).status, 400);
  const id = await f.turn(session, 'ok'); await f.events(id);
  for (const after of ['-1', 'nan', '1.5']) assert.equal((await fetch(f.base + `/api/turns/${id}/events?after=${after}`)).status, 400);
});

test('recovery preserves pending reviews, resumes queued turns, and fails interrupted work visibly', async () => {
  const store = new MemoryStore();
  const session = await store.createSession();
  const {turn} = await store.createTurn(session.id, 'interrupted', '1');
  await store.claimTurn(turn.id); await store.append(turn.id, 'delta', {text: 'partial'});
  const queuedSession = await store.createSession();
  const queued = await store.createTurn(queuedSession.id, 'queued', '2');
  assert.deepEqual(await store.recover(), [queued.turn.id]);
  assert.equal((await store.getTurn(turn.id)).status, 'failed');
  assert.equal((await store.getEvents(turn.id, 0)).at(-1)?.data.code, 'interrupted');
  assert.equal((await store.getTurn(turn.id)).output, 'partial');
});


test('HTTP: manifest-level chat flag disables submissions; telemetry excludes content', async t => {
  const disabled = await fixture({chatEnabled: false}); t.after(disabled.close);
  const config = await (await fetch(disabled.base + '/api/config')).json() as any;
  assert.equal(config.chatEnabled, false);
  assert.equal((await disabled.post('/api/sessions', {})).status, 409);
  const records: TraceRecord[] = [];
  const f = await fixture({telemetry: createTelemetry({sink: {write: record => records.push(record)}})}); t.after(f.close);
  const privateText = 'SYNTHETIC_CONTENT_MUST_NOT_APPEAR_IN_TELEMETRY';
  const id = await f.turn(await f.create(), privateText); await f.events(id);
  assert.equal((await f.store.getTurn(id)).route?.provider, 'mock');
  assert(records.some(record => record.type === 'span.ended' && record.kind === 'model'));
  assert.equal(JSON.stringify(records).includes(privateText), false);
});


test('HTTP: [slow] keeps the real mock active for reconnect and cancellation at the default SSE poll interval', async t => {
  const f = await fixture({pollMs: 100}); t.after(f.close);
  const firstDelta = async (id: string) => {
    const response = await fetch(`${f.base}/api/turns/${id}/events`, {signal: AbortSignal.timeout(4000)});
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: delta\n')) {
      const next = await reader.read();
      assert.equal(next.done, false, 'stream must deliver a delta before closing');
      text += decoder.decode(next.value, {stream: true});
    }
    const cursor = Math.max(...Array.from(text.matchAll(/^id: (\d+)$/gm), match => Number(match[1])));
    assert.equal(text.includes('event: completed'), false);
    assert.equal((await f.store.getTurn(id)).status, 'running');
    await reader.cancel();
    return cursor;
  };
  const reconnectId = await f.turn(await f.create(), '[slow] synthetic reconnect fixture');
  const cursor = await firstDelta(reconnectId);
  assert(cursor > 0);
  const remaining = await f.events(reconnectId, cursor);
  assert(remaining.every(event => event.id > cursor));
  assert.equal(remaining.at(-1)?.event, 'completed');
  assert.equal((await f.store.getTurn(reconnectId)).status, 'completed');

  const cancelId = await f.turn(await f.create(), '[slow] synthetic Stop fixture');
  const cancelCursor = await firstDelta(cancelId);
  const cancellation = await f.post(`/api/turns/${cancelId}/cancel`, {});
  assert.equal(cancellation.status, 200);
  assert.equal((await cancellation.json() as {status: string}).status, 'cancelled');
  const cancelled = await f.store.getTurn(cancelId);
  assert(cancelled.output.length > 0);
  const terminal = await f.events(cancelId, cancelCursor);
  assert.equal(terminal.at(-1)?.event, 'completed');
  assert.equal(terminal.at(-1)?.data.status, 'cancelled');
  await pause(100);
  assert.equal((await f.store.getTurn(cancelId)).output, cancelled.output);
  assert.equal((await f.store.getEvents(cancelId, 0)).filter(event => event.event === 'completed').length, 1);
});
