import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { ApiError, isFinal, type Store } from './types.js';
import type { TurnRunner } from './runner.js';
import {authorizedBearer,PUBLIC_WORKLOAD,type PublicModelProfile} from './public-model-profile.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface HttpOptions {
  publicModelProfile?: PublicModelProfile;
  store: Store;
  runner: TurnRunner;
  reviewEnabled?: boolean;
  chatEnabled?: boolean;
  toolsEnabled?: boolean;
  allowedOrigins?: string[];
  pollMs?: number;
  log?: (data: Record<string, unknown>) => void;
}
const json = (response: ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  response.end(JSON.stringify(value));
};
function identifier(value: string | undefined) {
  if (!value || !UUID.test(value)) throw new ApiError(400, 'invalid_id', 'Expected a UUID resource id.');
  return value;
}
function requestKey(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw new ApiError(400, 'invalid_request_id', 'requestId must be 1–128 letters, digits, periods, colons, underscores or hyphens.');
  return value;
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json')) throw new ApiError(415, 'unsupported_media_type', 'Use application/json.');
  if (Number(request.headers['content-length'] ?? 0) > 16384) { request.resume(); throw new ApiError(413, 'body_too_large', 'JSON body exceeds 16 KiB.'); }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > 16384) { request.resume(); throw new ApiError(413, 'body_too_large', 'JSON body exceeds 16 KiB.'); }
    chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new ApiError(400, 'invalid_json', 'Expected valid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'invalid_body', 'Expected a JSON object.');
  return value as Record<string, unknown>;
}
export function createApi(options: HttpOptions) {
  const {store, runner} = options;
  const origins = new Set(options.allowedOrigins ?? ['http://localhost:5173', 'http://127.0.0.1:5173']);
  const streams = new Map<string, number>();
  let totalStreams = 0;
  const server = createServer((request, response) => {
    const requestId = randomUUID();
    const startedAt = Date.now();
    response.setHeader('X-Request-ID', requestId);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.once('finish', () => options.log?.({event: 'http_request', requestId, method: request.method, status: response.statusCode, durationMs: Date.now() - startedAt}));
    void handle(request, response).catch(error => {
      const known = error instanceof ApiError;
      options.log?.({event: 'http_error', requestId, code: known ? error.code : 'internal_error'});
      if (!response.headersSent) json(response, known ? error.status : 503, {error: {code: known ? error.code : 'service_unavailable', message: known ? error.message : 'The local service is unavailable. Retry after checking the server.', request_id: requestId}});
      else response.destroy(); // Reconnect can replay committed events; no invented durable SSE id.
    });
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if(options.publicModelProfile&&!authorizedBearer(request.headers.authorization,options.publicModelProfile))throw new ApiError(401,'unauthorized','A valid operator bearer token is required.');
    const host = new URL('http://' + (request.headers.host ?? 'invalid')).hostname;
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw new ApiError(403, 'invalid_host', 'Use the local loopback address.');
    const origin = request.headers.origin;
    if (origin && !origins.has(origin)) throw new ApiError(403, 'origin_forbidden', 'Origin is not allowed.');
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Last-Event-ID, Authorization');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
    const url = new URL(request.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    if (request.method === 'GET' && url.pathname === '/api/health') { await store.getEvents('00000000-0000-0000-0000-000000000000', 0).catch(error => {if (!(error instanceof ApiError && error.status === 404)) throw error;}); json(response, 200, {status: 'ok'}); return; }
    if (request.method === 'GET' && url.pathname === '/api/config') { json(response, 200, {toolsEnabled: options.publicModelProfile?false:options.toolsEnabled !== false, chatEnabled: options.chatEnabled !== false, reviewEnabled: options.publicModelProfile?false:options.reviewEnabled !== false, mode: options.publicModelProfile?'public-local-model':'deterministic', persistence: 'postgres',...(options.publicModelProfile?{workload:PUBLIC_WORKLOAD,dataClass:'public',authentication:'single-principal-bearer',model:options.publicModelProfile.model,summaryPolicy:options.publicModelProfile.summaryPolicy ?? 'v1',...(options.publicModelProfile.reasoningEffort === undefined ? {} : {reasoningEffort:options.publicModelProfile.reasoningEffort}),...(options.publicModelProfile.responseModel && options.publicModelProfile.responseModel !== options.publicModelProfile.model ? {responseModel:options.publicModelProfile.responseModel}:{}),deployment:options.publicModelProfile.deployment}: {})}); return; }
    if (request.method === 'POST' && url.pathname === '/api/sessions') {
      if (options.chatEnabled === false) throw new ApiError(409, 'chat_disabled', 'Chat is disabled for this starter.');
      await body(request);
      const session = await store.createSession();
      response.setHeader('Location', '/api/sessions/' + session.id);
      json(response, 201, session); return;
    }
    if (parts[0] === 'api' && parts[1] === 'sessions' && parts[2]) {
      const sessionId = identifier(parts[2]);
      if (request.method === 'GET' && parts.length === 3) { json(response, 200, await store.getSession(sessionId)); return; }
      if (request.method === 'POST' && parts[3] === 'turns' && parts.length === 4) {
        if (options.chatEnabled === false) throw new ApiError(409, 'chat_disabled', 'Chat is disabled for this starter.');
        const value = await body(request);
        if(options.publicModelProfile&&(value.dataClass!=='public'||typeof value.message!=='string'||value.message.length>4000||Object.keys(value).some(key=>!['message','requestId','dataClass'].includes(key))))throw new ApiError(400,'public_summary_required','Supply dataClass public and 1–4000 characters of public source text.');
        if (typeof value.message !== 'string' || !value.message.trim() || value.message.length > 8000) throw new ApiError(400, 'invalid_message', 'message must contain 1–8000 characters.');
        const result = await store.createTurn(sessionId, value.message, requestKey(value.requestId));
        // Exact retries also wake a durable queued admission whose original
        // HTTP acknowledgement was lost before scheduling.
        if (result.turn.status === 'queued') runner.schedule(result.turn.id);
        response.setHeader('Location', '/api/turns/' + result.turn.id + '/events');
        json(response, result.created ? 202 : 200, {id: result.turn.id}); return;
      }
    }
    if (parts[0] === 'api' && parts[1] === 'turns' && parts[2] && parts.length === 4) {
      const turnId = identifier(parts[2]);
      if (request.method === 'POST' && parts[3] === 'cancel') {
        await body(request);
        const turn = await runner.cancel(turnId);
        json(response, 200, {id: turn.id, status: turn.status}); return;
      }
      if (request.method === 'POST' && parts[3] === 'review') {
        if (options.publicModelProfile||options.reviewEnabled === false) throw new ApiError(409, 'review_disabled', 'Human review is disabled for this starter.');
        const value = await body(request);
        if (value.decision !== 'approve' && value.decision !== 'reject') throw new ApiError(400, 'invalid_decision', 'decision must be approve or reject.');
        const turn = await store.decideReview(turnId, value.decision, requestKey(value.requestId));
        if (turn.status === 'queued') runner.schedule(turnId);
        json(response, 200, {id: turn.id, status: turn.status}); return;
      }
      if (request.method === 'GET' && parts[3] === 'events') { await stream(request, response, turnId, url); return; }
    }
    throw new ApiError(404, 'not_found', 'Resource not found.');
  }
  async function stream(request: IncomingMessage, response: ServerResponse, id: string, url: URL) {
    await store.getTurn(id);
    const raw = request.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new ApiError(400, 'invalid_cursor', 'after / Last-Event-ID must be a non-negative integer.');
    let cursor = Number(raw);
    const last = await store.latestEventId(id);
    if (cursor > last) throw new ApiError(400, 'invalid_cursor', 'Cursor is ahead of the persisted event log.');
    if (totalStreams >= 100 || (streams.get(id) ?? 0) >= 5) { response.setHeader('Retry-After', '2'); throw new ApiError(429, 'stream_limit', 'Too many open event streams.'); }
    totalStreams++; streams.set(id, (streams.get(id) ?? 0) + 1);
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'});
    response.flushHeaders();
    let lastHeartbeat = Date.now();
    async function write(frame: string) {
      controller.signal.throwIfAborted();
      if (!response.write(frame)) await once(response, 'drain', {signal: controller.signal});
    }
    try {
      await write('retry: 1000\n\n');
      while (!controller.signal.aborted) {
        const events = await store.getEvents(id, cursor);
        for (const event of events) {
          await write(`id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
          cursor = event.id;
          if (event.event === 'completed' || event.event === 'error') { response.end(); return; }
        }
        const turn = await store.getTurn(id);
        if ((isFinal(turn.status) || turn.status === 'awaiting_review') && cursor >= await store.latestEventId(id)) { response.end(); return; }
        if (Date.now() - lastHeartbeat >= 15000) { await write(': keepalive\n\n'); lastHeartbeat = Date.now(); }
        if (events.length < 100) await pause(options.pollMs ?? 100, undefined, {signal: controller.signal});
      }
    } catch (error) { if (!controller.signal.aborted) throw error; }
    finally { totalStreams--; const remaining = (streams.get(id) ?? 1) - 1; if (remaining) streams.set(id, remaining); else streams.delete(id); }
  }
  return server;
}
