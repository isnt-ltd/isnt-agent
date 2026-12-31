import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createLocalTools, previewToolCall, ToolFault, type OfflineOcrAdapter } from '@isnt/tools';
import { LOCAL_POLICY, MOCK_CATALOG, runRoutedTurn } from '@isnt/routing';
import { createApi } from '../src/http.js';
import { MemoryStore } from '../src/memory-store.js';
import { TurnRunner, type RunnerOptions } from '../src/runner.js';
import { syntheticProposal } from '../src/tool-proposal.js';
import type { TurnEvent } from '../src/types.js';

function executor(ocrAdapter?: OfflineOcrAdapter) {
  const local = createLocalTools({ocrAdapter});
  const calls: unknown[] = [];
  return {calls, tools: {...local, execute: async (...args: Parameters<typeof local.execute>) => {calls.push(structuredClone(args[0])); return local.execute(...args);}}};
}
async function fixture(options: RunnerOptions = {}, store = new MemoryStore()) {
  const runner = new TurnRunner(store, options), server = createApi({store, runner, reviewEnabled: options.reviewEnabled, toolsEnabled: options.toolsEnabled, pollMs: 1});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, value: unknown) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)});
  const session = async () => (await (await post('/api/sessions', {})).json() as {id: string}).id;
  const turn = async (sessionId: string, message: string, requestId: string = randomUUID()) => {
    const response = await post(`/api/sessions/${sessionId}/turns`, {message, requestId});
    assert([200, 202].includes(response.status)); return (await response.json() as {id: string}).id;
  };
  const events = async (id: string, after = 0) => {
    const response = await fetch(`${base}/api/turns/${id}/events?after=${after}`, {signal: AbortSignal.timeout(4000)}); assert.equal(response.status, 200);
    return (await response.text()).split('\n\n').flatMap(frame => {
      const data = frame.split('\n').find(line => line.startsWith('data: '));
      return data ? [{id: Number(frame.match(/id: (\d+)/)?.[1]), event: frame.match(/event: (\w+)/)?.[1], data: JSON.parse(data.slice(6))} as TurnEvent] : [];
    });
  };
  const close = async () => {await runner.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));};
  return {base, post, session, turn, events, close, store, runner};
}
const mockOcr: OfflineOcrAdapter = {id: 'test-offline-ocr', offline: true, recognizePng: async () => 'LOCAL DEMO'};

test('HTTP tools: fixed lookup/comparison dispatch, immutable proposal, no raw input exposure and no retry execution', async t => {
  const counted = executor(), f = await fixture({toolExecutor: counted.tools}); t.after(f.close);
  const session = await f.session(), key = randomUUID();
  const ids = await Promise.all(Array.from({length: 12}, () => f.turn(session, '/tool demo_lookup', key)));
  assert.equal(new Set(ids).size, 1);
  const events = await f.events(ids[0]!);
  assert.deepEqual(events.map(e => e.event), ['tool_requested', 'tool_started', 'tool_result', 'delta', 'completed']);
  assert.equal(counted.calls.length, 1);
  assert.equal((events.find(e => e.event === 'tool_result')!.data.result as any).data.count, 3);
  const snapshot = await (await fetch(`${f.base}/api/sessions/${session}`)).json();
  assert.equal(JSON.stringify({events, snapshot}).includes('base64'), false);
  assert.equal(JSON.stringify({events, snapshot}).includes('tool_proposal'), false);
  assert.equal((await f.store.getTurn(ids[0]!)).tool?.status, 'completed');
  assert.match((await f.store.getToolProposal(ids[0]!))!.inputDigest, /^[a-f0-9]{64}$/);
  await f.events(ids[0]!, 1); await f.turn(session, '/tool demo_lookup', key);
  assert.equal(counted.calls.length, 1);
  assert.equal((await f.post(`/api/sessions/${session}/turns`, {message: '/tool compare_screenshots', requestId: key})).status, 409);
  const compared = await f.turn(session, '/tool compare_screenshots');
  const comparison = await f.events(compared);
  const data = (comparison.find(e => e.event === 'tool_result')!.data.result as any).data;
  assert.equal(data.kind, 'pixel-diff'); assert.equal(data.changedPixels, 1); assert.equal(counted.calls.length, 2);
});

test('HTTP tools: unknown names, dynamic arguments and disabled tools refuse durably without dispatch', async t => {
  const counted = executor(), f = await fixture({toolExecutor: counted.tools}); t.after(f.close);
  for (const message of ['/tool shell', '/tool demo_lookup SELECT *', '/tool ocr_document https://example.invalid/a.png', '/tool compare_screenshots {}', '/tool']) {
    const id = await f.turn(await f.session(), message), events = await f.events(id);
    assert(events.some(e => e.event === 'tool_refused'));
    assert.equal(events.some(e => e.event === 'tool_started'), false);
    assert.match((await f.store.getTurn(id)).output, /without arguments/);
  }
  assert.equal(counted.calls.length, 0);
  const disabled = await fixture({toolsEnabled: false, toolExecutor: counted.tools}); t.after(disabled.close);
  const config = await (await fetch(disabled.base + '/api/config')).json() as any; assert.equal(config.toolsEnabled, false);
  const id = await disabled.turn(await disabled.session(), '/tool demo_lookup');
  assert.equal((await disabled.events(id))[0]?.data.code, 'tools_disabled'); assert.equal(counted.calls.length, 0);
});

test('HTTP tools: OCR always waits for digest-bound review; exact approval/replay executes once; rejection never runs', async t => {
  const counted = executor(mockOcr), f = await fixture({toolExecutor: counted.tools}); t.after(f.close);
  const id = await f.turn(await f.session(), '/tool ocr_document');
  const pending = await f.events(id); assert.deepEqual(pending.map(e => e.event), ['tool_requested', 'review_required']);
  assert.equal(counted.calls.length, 0);
  const before = await f.store.getTurn(id); assert.equal(before.review?.inputDigest, before.tool?.inputDigest);
  assert.equal(before.tool?.requiresReview, true);
  const decision = {decision: 'approve', requestId: randomUUID()};
  const results = await Promise.all(Array.from({length: 8}, () => f.post(`/api/turns/${id}/review`, decision)));
  assert(results.every(r => r.status === 200));
  const events = await f.events(id, pending.at(-1)!.id);
  assert.equal(counted.calls.length, 1);
  const result = events.find(e => e.event === 'tool_result')?.data.result as any;
  assert.equal(result.data.text, 'LOCAL DEMO'); assert.equal(result.data.provenance, 'untrusted-extracted-text');
  await f.events(id); assert.equal(counted.calls.length, 1);
  assert.equal((await f.post(`/api/turns/${id}/review`, {...decision, decision: 'reject'})).status, 409);
  const rejected = await f.turn(await f.session(), '/tool ocr_document'); await f.events(rejected);
  await f.post(`/api/turns/${rejected}/review`, {decision: 'reject', requestId: randomUUID()});
  assert((await f.events(rejected)).some(e => e.event === 'tool_refused' && e.data.code === 'review_rejected'));
  assert.equal(counted.calls.length, 1);
});

test('HTTP tools: OCR with review disabled is refused; global review can gate lookup', async t => {
  const counted = executor(mockOcr), f = await fixture({reviewEnabled: false, toolExecutor: counted.tools}); t.after(f.close);
  const id = await f.turn(await f.session(), '/tool ocr_document'), events = await f.events(id);
  assert(events.some(e => e.event === 'tool_refused' && e.data.code === 'review_disabled'));
  assert.equal(events.some(e => e.event === 'review_required' || e.event === 'tool_started'), false);
  assert.equal(counted.calls.length, 0);
  const gated = await fixture({requireReview: true, toolExecutor: executor().tools}); t.after(gated.close);
  const lookup = await gated.turn(await gated.session(), '/tool demo_lookup');
  assert.equal((await gated.events(lookup)).at(-1)?.event, 'review_required');
  assert.equal((await gated.store.getTurn(lookup)).review?.inputDigest, (await gated.store.getTurn(lookup)).tool?.inputDigest);
});

test('HTTP tools: cancellation propagates into active OCR and never emits a later result', {timeout: 5000}, async t => {
  let started!: () => void; const start = new Promise<void>(resolve => {started = resolve;}); let aborted = 0;
  const adapter: OfflineOcrAdapter = {id: 'cancel-fixture', offline: true, recognizePng: ({signal}) => new Promise((_, reject) => {
    started(); const abort = () => {aborted++; reject(new ToolFault('cancelled', 'Cancelled'));};
    signal.addEventListener('abort', abort, {once: true}); if (signal.aborted) abort();
  })};
  const counted = executor(adapter), f = await fixture({toolExecutor: counted.tools}); t.after(f.close);
  const id = await f.turn(await f.session(), '/tool ocr_document'); await f.events(id);
  await f.post(`/api/turns/${id}/review`, {decision: 'approve', requestId: randomUUID()}); await start;
  assert.equal((await f.post(`/api/turns/${id}/cancel`, {})).status, 200);
  await f.post(`/api/turns/${id}/cancel`, {});
  const events = await f.events(id);
  assert.equal(events.at(-1)?.data.status, 'cancelled'); assert.equal(aborted, 1); assert.equal(counted.calls.length, 1);
  assert.equal(events.some(e => e.event === 'tool_result'), false);
  assert.equal((await f.store.getTurn(id)).tool?.status, 'cancelled');
});

test('tool proposal survives code/fixture regeneration and approval uses the persisted exact call', async t => {
  const store = new MemoryStore(), session = await store.createSession();
  const {turn} = await store.createTurn(session.id, '/tool demo_lookup', 'persisted'); await store.claimTurn(turn.id);
  const proposal = syntheticProposal('demo_lookup', true);
  assert.equal(proposal.call.name, 'demo_lookup'); if (proposal.call.name !== 'demo_lookup') throw new Error('fixture');
  proposal.call.input.limit = 1; const preview = previewToolCall(proposal.call); assert.equal(preview.status, 'ok'); if (preview.status !== 'ok') throw new Error('fixture');
  proposal.inputDigest = preview.plan.inputDigest;
  await store.saveToolProposal(turn.id, proposal);
  assert.deepEqual((await store.saveToolProposal(turn.id, syntheticProposal('demo_lookup', false)))?.call, proposal.call);
  await store.append(turn.id, 'review_required', {reviewId: turn.id, inputDigest: proposal.inputDigest, summary: proposal.summary}, 'awaiting_review');
  await store.recover(); assert.equal((await store.getTurn(turn.id)).status, 'awaiting_review');
  const counted = executor(), f = await fixture({toolExecutor: counted.tools}, store); t.after(f.close);
  await f.post(`/api/turns/${turn.id}/review`, {decision: 'approve', requestId: randomUUID()});
  const events = await f.events(turn.id);
  assert.equal((events.find(e => e.event === 'tool_result')!.data.result as any).data.count, 1);
  assert.deepEqual(counted.calls[0], proposal.call); assert.equal(counted.calls.length, 1);
});

test('uncertain started tools fail on recovery and exact retry never redispatches', async t => {
  const store = new MemoryStore(), session = await store.createSession();
  const {turn} = await store.createTurn(session.id, '/tool demo_lookup', 'uncertain'); await store.claimTurn(turn.id);
  const proposal = syntheticProposal('demo_lookup', false); await store.saveToolProposal(turn.id, proposal); await store.startTool(turn.id, proposal.inputDigest);
  assert.deepEqual(await store.recover(), []);
  const recovered = await store.getTurn(turn.id); assert.equal(recovered.status, 'failed'); assert.equal(recovered.tool?.status, 'failed'); assert.equal(recovered.tool?.uncertain, true);
  const counted = executor(), f = await fixture({toolExecutor: counted.tools}, store); t.after(f.close);
  assert.equal(await f.turn(session.id, '/tool demo_lookup', 'uncertain'), turn.id);
  const events = await f.events(turn.id); assert.equal(events.at(-1)?.data.code, 'interrupted'); assert.equal(counted.calls.length, 0);
});

test('HTTP routing: safe pre-stream fallback persists attempts/events and terminal replay calls no adapter', async t => {
  const f = await fixture(); t.after(f.close); const message = '[fallback] synthetic route fixture';
  const id = await f.turn(await f.session(), message), events = await f.events(id);
  const routes = events.filter(e => e.event === 'route_selected'); assert.equal(routes.length, 1);
  assert.equal(routes[0]?.data.routeId, 'mock-fast'); assert.equal(routes[0]?.data.attempt, 2);
  assert.equal((await f.store.getTurn(id)).route?.routeId, 'mock-fast');
  const checkpoint = await f.store.routingJournal.read(id); assert.equal(checkpoint?.status, 'completed');
  assert.deepEqual(checkpoint?.attempts.map(a => a.outcome), ['fallback', 'completed']);
  const replay = [];
  for await (const event of runRoutedTurn({input: {turnId: id, messages: [{role: 'user', content: message, dataClass: 'synthetic'}]}, catalog: MOCK_CATALOG, policy: LOCAL_POLICY, adapters: [], journal: f.store.routingJournal})) replay.push(event);
  assert.deepEqual(replay, checkpoint?.events); assert.equal(events.at(-1)?.event, 'completed');
});

test('HTTP tools: native offline Tesseract runs only after explicit OCR approval', {skip: process.env.ISNT_TEST_TESSERACT !== '1', timeout: 20000}, async t => {
  const f = await fixture(); t.after(f.close);
  const id = await f.turn(await f.session(), '/tool ocr_document');
  const pending = await f.events(id); assert.equal(pending.at(-1)?.event, 'review_required');
  await f.post(`/api/turns/${id}/review`, {decision: 'approve', requestId: randomUUID()});
  const result = (await f.events(id)).find(event => event.event === 'tool_result')?.data.result as any;
  assert.equal(result?.status, 'ok'); assert.equal(result.data.adapter, 'tesseract-stdin-eng'); assert.match(result.data.text, /LOCAL\s+DEMO/);
});


test('tool shutdown records interrupted uncertainty and cannot resume a started OCR', {timeout: 5000}, async t => {
  let started!: () => void; const start = new Promise<void>(resolve => {started = resolve;});
  const adapter: OfflineOcrAdapter = {id: 'shutdown-fixture', offline: true, recognizePng: ({signal}) => new Promise((_, reject) => {
    started(); signal.addEventListener('abort', () => reject(new ToolFault('cancelled', 'Cancelled')), {once: true});
  })};
  const counted = executor(adapter), f = await fixture({toolExecutor: counted.tools}); t.after(f.close);
  const id = await f.turn(await f.session(), '/tool ocr_document'); await f.events(id);
  await f.post(`/api/turns/${id}/review`, {decision: 'approve', requestId: randomUUID()}); await start;
  await f.runner.shutdown();
  const turn = await f.store.getTurn(id); assert.equal(turn.status, 'failed'); assert.equal(turn.tool?.status, 'failed'); assert.equal(turn.tool?.uncertain, true);
  assert.equal((await f.events(id)).at(-1)?.data.code, 'interrupted'); assert.equal(counted.calls.length, 1);
});
