import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createHttpClient } from '../src/client/api.ts';
import { AgentSessionController } from '../src/client/controller.ts';
import { createMockFetch } from '../src/client/mock.ts';
import { applyToolEvent, parseToolResult, restorePublicTool } from '../src/client/tool-events.ts';
import { AgentWorkspace, Turn } from '../src/components/AgentWorkspace.tsx';
import { ToolCards } from '../src/components/ToolCards.tsx';
import type { AgentClient, SessionReference, SessionStorage, TurnEvent } from '../src/client/types.ts';
const storage = (): SessionStorage => { let value: SessionReference | undefined; return { load: () => structuredClone(value), save: ref => { value = structuredClone(ref); }, clear: () => { value = undefined; } }; };
const tick = () => new Promise(resolve => setTimeout(resolve, 2));
async function settled(controller: AgentSessionController) { for (let i = 0; i < 1500; i++) { if (['idle', 'error'].includes(controller.getSnapshot().phase)) return; await tick(); } throw new Error('Tool turn did not settle'); }
const requested: TurnEvent = { id: 1, event: 'tool_requested', data: { toolCallId: 'call', toolName: 'demo_lookup', inputDigest: 'synthetic-digest', requiresReview: false, summary: 'Read the synthetic database.' } };
const lookupResult = { status: 'ok', data: { kind: 'demo-lookup', count: 1, rows: [{ id: 'demo-001', name: 'Synthetic record', category: 'design', status: 'ready' }] } };

test('lookup and comparison run through the entry client and restore one result card', async () => {
  for (const [name, kind] of [['demo_lookup', 'demo-lookup'], ['compare_screenshots', 'pixel-diff']]) {
    const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) }); const reference = storage();
    const first = new AgentSessionController(client, reference); await first.start(); await first.send(`/tool ${name}`); await settled(first);
    const turn = first.getSnapshot().turns[0]; assert.equal(turn.status, 'completed'); assert.equal(turn.tools?.length, 1); assert.equal(turn.tools?.[0].status, 'completed');
    assert.equal(turn.tools?.[0].result?.status, 'ok'); if (turn.tools?.[0].result?.status === 'ok') assert.equal(turn.tools[0].result.data.kind, kind);
    first.disconnect(); const second = new AgentSessionController(client, reference); await second.start();
    assert.deepEqual(second.getSnapshot().turns[0].tools, turn.tools); assert.equal(second.getSnapshot().turns[0].output, turn.output); second.disconnect();
  }
});
test('OCR cannot run before review, restores the proposal, then runs once after approval', async () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) }); const reference = storage();
  const first = new AgentSessionController(client, reference); await first.start(); await first.send('/tool ocr_document'); await settled(first);
  const proposal = first.getSnapshot().turns[0]; assert.equal(proposal.status, 'review_required'); assert.equal(proposal.tools?.[0].requiresReview, true); assert.equal(proposal.tools?.[0].result, undefined); assert.equal(proposal.tools?.[0].status, 'requested'); first.disconnect();
  const second = new AgentSessionController(client, reference); await second.start(); assert.equal(second.getSnapshot().turns[0].tools?.[0].id, proposal.tools?.[0].id);
  await second.resolveReview(proposal.review!.id, 'approve'); await settled(second);
  const completed = second.getSnapshot().turns[0]; assert.equal(completed.status, 'completed'); assert.equal(completed.tools?.length, 1); const result = completed.tools?.[0].result;
  assert.equal(result?.status, 'ok'); if (result?.status === 'ok') { assert.equal(result.data.kind, 'ocr-document'); if (result.data.kind === 'ocr-document') assert.equal(result.data.text, 'LOCAL DEMO'); }
  second.disconnect();
});
test('OCR rejection remains refused on reload and produces no result', async () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) }); const reference = storage(); const first = new AgentSessionController(client, reference);
  await first.start(); await first.send('/tool ocr_document'); await settled(first); await first.resolveReview(first.getSnapshot().turns[0].review!.id, 'reject');
  assert.equal(first.getSnapshot().turns[0].status, 'cancelled'); assert.equal(first.getSnapshot().turns[0].tools?.[0].status, 'refused'); assert.equal(first.getSnapshot().turns[0].tools?.[0].result, undefined); first.disconnect();
  const second = new AgentSessionController(client, reference); await second.start(); assert.equal(second.getSnapshot().turns[0].tools?.[0].refusal?.code, 'review_rejected'); second.disconnect();
});
test('unknown and disabled tools produce a visible refusal card with no result', async () => {
  for (const [command, toolsEnabled, code] of [['/tool unknown_tool', true, 'unknown_tool'], ['/tool demo_lookup', false, 'tools_disabled']] as const) {
    const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0, toolsEnabled }) }); const reference = storage(); const controller = new AgentSessionController(client, reference); await controller.start(); await controller.send(command); await settled(controller);
    const tool = controller.getSnapshot().turns[0].tools?.[0]; assert.equal(tool?.status, 'refused'); assert.equal(tool?.refusal?.code, code); assert.equal(tool?.result, undefined);
    const html = renderToStaticMarkup(createElement(ToolCards, { tools: [tool!] })); assert.match(html, /Refused/); controller.disconnect();
    const restored = new AgentSessionController(client, reference); await restored.start(); assert.equal(restored.getSnapshot().turns[0].tools?.length, 1); assert.equal(restored.getSnapshot().turns[0].tools?.[0].id, tool?.id); restored.disconnect();
  }
});
test('stream reconnect replays without duplicate cards or output', async () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0, disconnectAfterEvent: 2 }) }); const controller = new AgentSessionController(client, storage()); await controller.start(); await controller.send('/tool demo_lookup'); await settled(controller);
  const turn = controller.getSnapshot().turns[0]; assert.equal(turn.status, 'completed'); assert.equal(turn.tools?.length, 1); assert.equal(turn.output, 'The synthetic tool completed locally.'); controller.disconnect();
});
test('active history without an atomic cursor rebuilds cards and text from zero', async () => {
  const baseFetch = createMockFetch({ delayMs: 2 });
  const fetcher = (async (input, init) => {
    const response = await baseFetch(input, init);
    if (String(input).includes('/sessions/') && !init?.method) {
      const value = await response.json(); for (const turn of value.turns) delete turn.lastEventId;
      return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    }
    return response;
  }) as typeof fetch;
  const base = createHttpClient({ fetch: fetcher }); const reference = storage();
  let paused = false;
  const client: AgentClient = { ...base, streamTurn: (id, options) => base.streamTurn(id, { ...options, onEvent(event) { options.onEvent(event); if (event.event === 'delta' && !paused) { paused = true; first.pause(); } } }) };
  const first = new AgentSessionController(client, reference); await first.start(); await first.send('/tool compare_screenshots');
  for (let i = 0; i < 500 && first.getSnapshot().phase !== 'paused'; i++) await tick(); assert.equal(first.getSnapshot().phase, 'paused'); first.disconnect();
  const second = new AgentSessionController(base, reference); await second.start(); await settled(second); assert.equal(second.getSnapshot().turns[0].tools?.length, 1); assert.equal(second.getSnapshot().turns[0].output, 'The synthetic tool completed locally.'); second.disconnect();
});
test('public tool snapshots select known fields and map completed/refused/uncertain states', () => {
  const publicTool = { ...requested.data, status: 'completed', result: lookupResult, call: { input: { base64: 'PRIVATE_IMAGE_BYTES' } } };
  const cards = restorePublicTool(publicTool); assert.equal(cards[0].status, 'completed'); assert.equal(cards[0].result?.status, 'ok'); assert.doesNotMatch(JSON.stringify(cards), /PRIVATE_IMAGE_BYTES/);
  assert.equal(restorePublicTool({ ...publicTool, status: 'refused', result: undefined })[0].refusal?.code, 'refused');
  assert.equal(restorePublicTool({ ...publicTool, status: 'failed', result: undefined, uncertain: true })[0].result?.status, 'error');
});
test('refusal without a proposal restores from the event log without duplicating history text', async () => {
  const frames = 'id: 1\nevent: tool_refused\ndata: {"code":"unknown_tool","message":"Unknown tool refused."}\n\nid: 2\nevent: delta\ndata: {"text":"Unknown tool refused."}\n\nid: 3\nevent: completed\ndata: {}\n\n';
  const client = createHttpClient({ fetch: (async input => String(input).includes('/events') ? new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } }) : new Response(JSON.stringify({ id: 'session', turns: [{ id: 'turn', requestId: 'request', message: '/tool unknown_tool', status: 'completed', output: 'Unknown tool refused.' }] }), { headers: { 'Content-Type': 'application/json' } })) as typeof fetch });
  const session = await client.getSession('session'); assert.equal(session.turns[0].tools?.length, 1); assert.equal(session.turns[0].tools?.[0].refusal?.code, 'unknown_tool'); assert.equal(session.turns[0].output, 'Unknown tool refused.');
});
test('structured results are escaped text; arbitrary HTML/base64 keys are discarded', () => {
  const unsafe = '<img src=x onerror=alert(1)>';
  const result = parseToolResult({ status: 'ok', data: { kind: 'ocr-document', text: unsafe, pages: [{ page: 1, text: unsafe }], base64: 'PRIVATE_IMAGE_BYTES', html: '<iframe></iframe>' } });
  const html = renderToStaticMarkup(createElement(ToolCards, { tools: [{ id: 'ocr', toolName: 'ocr_document', status: 'completed', lastEventId: 3, result }] }));
  assert.match(html, /&lt;img/); assert.doesNotMatch(html, /<img|<iframe|PRIVATE_IMAGE_BYTES/); assert.match(html, /untrusted content/);
  assert.deepEqual(parseToolResult({ status: 'ok', data: { kind: 'future-tool', base64: 'PRIVATE_IMAGE_BYTES' } }), { status: 'ok', data: { kind: 'unsupported' } });
  const error = parseToolResult({ status: 'error', error: { code: 'adapter_unavailable', message: 'Offline OCR is unavailable.' } }); assert.equal(error.status, 'error');
});
test('duplicate event IDs remain one card and changing bound inputs or OCR policy fails safely', () => {
  let cards = applyToolEvent([], requested); cards = applyToolEvent(cards, requested);
  cards = applyToolEvent(cards, { id: 2, event: 'tool_result', data: { toolCallId: 'call', toolName: 'demo_lookup', result: lookupResult } }); cards = applyToolEvent(cards, requested);
  assert.equal(cards.length, 1); assert.equal(cards[0].status, 'completed');
  assert.throws(() => applyToolEvent(cards, { ...requested, id: 3, data: { ...requested.data, inputDigest: 'different-input' } }), /input changed/);
  assert.throws(() => applyToolEvent([], { ...requested, data: { ...requested.data, toolName: 'ocr_document', requiresReview: false } }), /explicit human review/);
});
test('synthetic examples are discoverable and toolsEnabled=false hides them', () => {
  const client = createHttpClient({ fetch: createMockFetch({ delayMs: 0 }) });
  const on = renderToStaticMarkup(createElement(AgentWorkspace, { client, storage: storage() })); assert.match(on, /Demo lookup/); assert.match(on, /Compare screenshots/); assert.match(on, /Read document/); assert.match(on, /No upload or screen capture/);
  const off = renderToStaticMarkup(createElement(AgentWorkspace, { client, storage: storage(), toolsEnabled: false })); assert.doesNotMatch(off, /Synthetic tool examples/);
});


test('refusal card and restored assistant output render the same reason once, preserving distinct output', () => {
  const reason = 'This synthetic tool request is outside the allowlist.';
  const turn = { id: 'turn', requestId: 'request', message: '/tool unknown', output: reason, status: 'completed' as const, lastEventId: 3,
    tools: [{ id: 'refusal:1', toolName: 'Unknown tool', status: 'refused' as const, lastEventId: 1, refusal: { code: 'unknown_tool', message: reason } }] };
  const props = { turn, reviewEnabled: true, canReview: true, reviewPending: false, onReview: async () => {} };
  const html = renderToStaticMarkup(createElement(Turn, props));
  assert.equal(html.split(reason).length - 1, 1);
  assert.match(html, /Refused/);
  const explanation = 'Use one of the supported synthetic commands.';
  const distinct = renderToStaticMarkup(createElement(Turn, { ...props, turn: { ...turn, output: explanation } }));
  assert.match(distinct, new RegExp(reason));
  assert.match(distinct, new RegExp(explanation));
});
