import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { AgentWorkspace } from '../src/components/AgentWorkspace.tsx';
import { AgentSessionController } from '../src/client/controller.ts';
import { createHttpClient } from '../src/client/api.ts';
import { createMockFetch } from '../src/client/mock.ts';
import type { AgentClient, SessionReference, SessionStorage } from '../src/client/types.ts';
const memory = (): SessionStorage => { let value: SessionReference | undefined; return { load: () => structuredClone(value), save: ref => { value = structuredClone(ref); }, clear: () => { value = undefined; } }; };
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
async function settled(controller: AgentSessionController) { for (let i = 0; i < 1000; i++) { if (['idle', 'error'].includes(controller.getSnapshot().phase)) return; await tick(); } throw new Error('Controller did not settle'); }

test('user entry client sends, completes, and restores one persistent session', async () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) });
  const storage = memory(); const first = new AgentSessionController(client, storage);
  await first.start(); const id = first.getSnapshot().sessionId;
  await first.send('Synthetic project'); await settled(first);
  const output = first.getSnapshot().turns[0].output;
  assert.match(output, /synthetic first draft/); first.disconnect();
  const second = new AgentSessionController(client, storage); await second.start();
  assert.equal(second.getSnapshot().sessionId, id); assert.equal(second.getSnapshot().turns.length, 1); assert.equal(second.getSnapshot().turns[0].output, output);
  second.disconnect();
});
test('uncertain POST retries reuse requestId and produce one turn', async () => {
  const base = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) }); let loseResponse = true; const ids: string[] = [];
  const client: AgentClient = { ...base, async createTurn(id, body, signal) { ids.push(body.requestId); const result = await base.createTurn(id, body, signal); if (loseResponse) { loseResponse = false; throw new TypeError('Connection lost after commit'); } return result; } };
  const storage = memory(); const controller = new AgentSessionController(client, storage); await controller.start();
  await controller.send('Synthetic project'); assert.ok(storage.load()?.pending); assert.equal(controller.getSnapshot().phase, 'error');
  await controller.retrySend(); await settled(controller);
  assert.equal(ids[0], ids[1]); assert.equal(controller.getSnapshot().turns.length, 1); assert.equal(storage.load()?.pending, undefined); controller.disconnect();
});
test('pause and resume preserve cursor and output', async () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 2 }) }); const controller = new AgentSessionController(client, memory()); await controller.start();
  await controller.send('Synthetic project'); await tick(); controller.pause();
  const before = controller.getSnapshot().turns[0]; assert.equal(controller.getSnapshot().phase, 'paused');
  controller.resume(); await settled(controller);
  const after = controller.getSnapshot().turns[0]; assert.ok(after.output.startsWith(before.output)); assert.equal(after.output.indexOf('Here is a synthetic first draft.', 1), -1); assert.equal(after.status, 'completed'); controller.disconnect();
});
test('review approval resumes and cancellation is server-confirmed', async () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) }); const controller = new AgentSessionController(client, memory()); await controller.start();
  await controller.send('[review] inspect proposal'); await settled(controller);
  const turn = controller.getSnapshot().turns[0]; assert.equal(turn.status, 'review_required');
  await controller.resolveReview(turn.review!.id, 'approve'); await settled(controller);
  assert.equal(controller.getSnapshot().turns[0].status, 'completed'); assert.match(controller.getSnapshot().turns[0].output, /approval recorded/);
  await controller.send('Another synthetic project'); await controller.cancel();
  assert.equal(controller.getSnapshot().turns[1].status, 'cancelled'); controller.disconnect();
});
test('chat off boundary mounts no session and exposes no composer', () => {
  let calls = 0; const client = { createSession: async () => { calls++; return { id: 'unexpected' }; } } as AgentClient;
  const html = renderToStaticMarkup(createElement(AgentWorkspace, { client, storage: memory(), chatEnabled: false }));
  assert.match(html, /Chat is turned off/); assert.doesNotMatch(html, /textarea/); assert.equal(calls, 0);
});
test('failed session restoration does not replace the session automatically', async () => {
  let creates = 0; const storage = memory(); storage.save({ sessionId: 'existing' });
  const client = { createSession: async () => { creates++; return { id: 'new' }; }, getSession: async () => { throw new Error('Unavailable'); } } as unknown as AgentClient;
  const controller = new AgentSessionController(client, storage); await controller.start();
  assert.equal(creates, 0); assert.equal(storage.load()?.sessionId, 'existing'); assert.equal(controller.getSnapshot().phase, 'error'); controller.disconnect();
});
test('uncertain review decisions retain the same idempotency key after reload', async () => {
  const base = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) }); const ids: string[] = []; let fail = true;
  const client: AgentClient = { ...base, resolveReview: async (reviewId, decision, requestId) => { ids.push(requestId); if (fail) { fail = false; throw new Error('Offline before confirmation'); } await base.resolveReview!(reviewId, decision, requestId); } };
  const storage = memory(); const first = new AgentSessionController(client, storage); await first.start(); await first.send('[review] synthetic'); await settled(first);
  await first.resolveReview(first.getSnapshot().turns[0].review!.id, 'approve'); assert.ok(storage.load()?.reviewDecision); first.disconnect();
  const second = new AgentSessionController(client, storage); await second.start(); assert.ok(second.getSnapshot().reviewDecision); await second.retryReview(); await settled(second);
  assert.equal(ids[0], ids[1]); assert.equal(second.getSnapshot().reviewDecision, undefined); assert.equal(second.getSnapshot().turns[0].status, 'completed'); second.disconnect();
});
test('HTTP boundary normalizes server states and replays active output from zero without duplication', async () => {
  const client = createHttpClient({ fetch: (async input => new Response(JSON.stringify({ id: 'session', turns: [{ id: 'active', message: 'synthetic', requestId: 'request', status: 'running', output: 'Already persisted' }, { id: 'review', message: 'synthetic', requestId: 'request2', status: 'awaiting_review', output: '', review: { id: 'review', status: 'pending' } }, { id: 'failed', message: 'synthetic', requestId: 'request3', status: 'failed', output: '' }] }), { headers: { 'Content-Type': 'application/json', 'X-URL': String(input) } })) as typeof fetch });
  const session = await client.getSession('session'); assert.equal(session.turns[0].output, ''); assert.equal(session.turns[0].lastEventId, 0); assert.equal(session.turns[1].status, 'review_required'); assert.equal(session.turns[1].review?.id, 'review'); assert.equal(session.turns[2].status, 'error'); assert.ok(session.turns[2].error);
});
