import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEventStream, streamTurnEvents } from '../src/client/sse.ts';
import type { TurnEvent } from '../src/client/types.ts';
const stream = (chunks: string[]) => new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } });
const response = (text: string) => new Response(stream([text]), { headers: { 'Content-Type': 'text/event-stream' } });

test('SSE parser accepts split CRLF, comments, BOM, multiline data and fragmented unicode', async () => {
  const bytes = new TextEncoder().encode('\uFEFF: heartbeat\r\nid: 1\r\nevent: delta\r\ndata: {"text":\r\ndata: "café"}\r\n\r\n');
  const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i++) c.enqueue(bytes.slice(i, i + 1)); c.close(); } });
  const events = [];
  for await (const event of parseEventStream(body)) events.push(event);
  assert.equal(events.length, 1); assert.equal(events[0].id, '1');
  assert.deepEqual(JSON.parse(events[0].data), { text: 'café' });
});
test('reconnect resumes with applied cursor and does not duplicate replayed deltas', async () => {
  const urls: string[] = []; const events: TurnEvent[] = [];
  const fetcher = (async input => {
    urls.push(String(input));
    return urls.length === 1 ? response('id: 1\nevent: delta\ndata: {"text":"Hello"}\n\n') : response('id: 1\nevent: delta\ndata: {"text":"Hello"}\n\nid: 2\nevent: delta\ndata: {"text":" world"}\n\nid: 3\nevent: completed\ndata: {}\n\n');
  }) as typeof fetch;
  await streamTurnEvents({ url: '/api/turns/one/events', fetch: fetcher, after: 0, signal: new AbortController().signal, onEvent: event => events.push(event), onConnection() {}, wait: async () => {} });
  assert.deepEqual(urls, ['/api/turns/one/events?after=0', '/api/turns/one/events?after=1']);
  assert.equal(events.map(event => event.data.text ?? '').join(''), 'Hello world');
});
test('historical review events do not stop an approved turn replay', async () => {
  const events: TurnEvent[] = [];
  await streamTurnEvents({ url: '/events', fetch: (async () => response('id: 1\nevent: review_required\ndata: {"reviewId":"1","summary":"Review"}\n\nid: 2\nevent: delta\ndata: {"text":"Approved"}\n\nid: 3\nevent: completed\ndata: {}\n\n')) as typeof fetch, after: 0, signal: new AbortController().signal, onEvent: e => events.push(e), onConnection() {} });
  assert.deepEqual(events.map(e => e.event), ['review_required', 'delta', 'completed']);
});
test('review closes cleanly; incomplete EOF frames are discarded', async () => {
  const events: TurnEvent[] = [];
  await streamTurnEvents({ url: '/events', fetch: (async () => response('id: 1\nevent: review_required\ndata: {}\n\nid: 2\nevent: delta\ndata: {"text":"partial"}')) as typeof fetch, after: 0, signal: new AbortController().signal, onEvent: e => events.push(e), onConnection() {} });
  assert.equal(events.length, 1);
});
test('HTTP 4xx and malformed events fail without retry; abort cancels reconnect', async () => {
  let calls = 0;
  await assert.rejects(streamTurnEvents({ url: '/events', fetch: (async () => { calls++; return new Response('', { status: 404 }); }) as typeof fetch, after: 0, signal: new AbortController().signal, onEvent() {}, onConnection() {} }), /404/);
  assert.equal(calls, 1);
  await assert.rejects(streamTurnEvents({ url: '/events', fetch: (async () => response('event: delta\ndata: {}\n\n')) as typeof fetch, after: 0, signal: new AbortController().signal, onEvent() {}, onConnection() {} }), /numeric ID/);
  const abort = new AbortController();
  await assert.rejects(streamTurnEvents({ url: '/events', fetch: (async () => response('')) as typeof fetch, after: 0, signal: abort.signal, onEvent() {}, onConnection(state) { if (state === 'reconnecting') abort.abort(); } }), /abort/i);
});
test('retry-only control frames set the reconnect delay', async () => {
  let calls = 0; let delay = 0;
  await streamTurnEvents({ url: '/events', fetch: (async () => ++calls === 1 ? response('retry: 1200\n\n') : response('id: 1\nevent: completed\ndata: {}\n\n')) as typeof fetch, after: 0, signal: new AbortController().signal, onEvent() {}, onConnection() {}, wait: async ms => { delay = ms; } });
  assert.equal(delay, 1200);
});
test('tool results and refusals are nonterminal and replay uses the same cursor', async () => {
  const events: TurnEvent[] = []; const urls: string[] = [];
  const frame = (id: number, event: string, data: object) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const started = frame(2, 'tool_started', { toolCallId: 'call', toolName: 'demo_lookup' });
  const fetcher = (async input => { urls.push(String(input)); return urls.length === 1 ? response(frame(1, 'tool_requested', { toolCallId: 'call', toolName: 'demo_lookup', requiresReview: false, inputDigest: 'synthetic', summary: 'Demo lookup' }) + started) : response(started + frame(3, 'tool_result', { toolCallId: 'call', toolName: 'demo_lookup', result: { status: 'ok', data: { kind: 'demo-lookup', rows: [], count: 0 } } }) + frame(4, 'tool_refused', { code: 'unknown_tool', message: 'Unknown tool refused.' }) + frame(5, 'completed', {})); }) as typeof fetch;
  await streamTurnEvents({ url: '/events', fetch: fetcher, after: 0, signal: new AbortController().signal, onEvent: event => events.push(event), onConnection() {}, wait: async () => {} });
  assert.deepEqual(events.map(event => event.id), [1, 2, 3, 4, 5]); assert.equal(urls[1], '/events?after=2');
});
test('OCR review replay continues through tool events after approval', async () => {
  const events: TurnEvent[] = [];
  const text = 'id: 1\nevent: tool_requested\ndata: {"toolCallId":"ocr","toolName":"ocr_document","requiresReview":true,"inputDigest":"synthetic","summary":"Read document"}\n\nid: 2\nevent: review_required\ndata: {"reviewId":"turn","summary":"Approve OCR"}\n\nid: 3\nevent: tool_started\ndata: {"toolCallId":"ocr","toolName":"ocr_document"}\n\nid: 4\nevent: tool_result\ndata: {"toolCallId":"ocr","toolName":"ocr_document","result":{"status":"error","error":{"code":"adapter_unavailable","message":"Offline adapter unavailable."}}}\n\nid: 5\nevent: error\ndata: {"message":"Offline adapter unavailable."}\n\n';
  await streamTurnEvents({ url: '/events', fetch: (async () => response(text)) as typeof fetch, after: 0, signal: new AbortController().signal, onEvent: event => events.push(event), onConnection() {} });
  assert.deepEqual(events.map(event => event.event), ['tool_requested', 'review_required', 'tool_started', 'tool_result', 'error']);
});
