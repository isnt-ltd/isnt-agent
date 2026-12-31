import { applyToolEvent, toolEventNames } from './tool-events.ts';
import type { AgentSession, AgentTurn, TurnEvent } from './types.ts';

interface MockTurn extends AgentTurn {
  events: TurnEvent[]; toolEvents?: TurnEvent[]; dropped?: boolean;
  decision?: { decision: string; requestId: string };
}
interface MockDb { sessions: Record<string, AgentSession>; turns: Record<string, MockTurn>; }
const toolNames = new Set(['demo_lookup', 'compare_screenshots', 'ocr_document']);
function mockResult(name: string): Record<string, unknown> {
  const data = name === 'demo_lookup' ? { kind: 'demo-lookup', source: 'synthetic', table: 'demo_items', count: 3, rows: [
    { id: 'demo-001', name: 'Synthetic welcome screen', category: 'design', status: 'ready' },
    { id: 'demo-004', name: 'Synthetic export checklist', category: 'operations', status: 'ready' },
    { id: 'demo-005', name: 'Synthetic session replay', category: 'engineering', status: 'ready' },
  ] } : name === 'compare_screenshots' ? { kind: 'pixel-diff', width: 4, height: 4, totalPixels: 16, changedPixels: 1, changedRatio: 1 / 16, maxChannelDelta: 255, channelThreshold: 0, bounds: { x: 1, y: 1, width: 1, height: 1 } }
    : { kind: 'ocr-document', text: 'LOCAL DEMO', pages: [{ page: 1, text: 'LOCAL DEMO' }], provenance: 'untrusted-extracted-text', requiresHumanReview: true, adapter: 'synthetic-mock' };
  return { status: 'ok', data };
}
function toolRunEvents(name: string, toolCallId: string, after: number): TurnEvent[] {
  return [
    { id: after + 1, event: 'tool_started', data: { toolCallId, toolName: name } },
    { id: after + 2, event: 'tool_result', data: { toolCallId, toolName: name, result: mockResult(name) } },
    { id: after + 3, event: 'delta', data: { text: 'The synthetic tool completed locally.' } },
    { id: after + 4, event: 'completed', data: { status: 'completed', output: 'The synthetic tool completed locally.' } },
  ];
}
/** Synthetic fetch adapter exercises the HTTP/SSE boundary without provider or tool execution. */
export function createMockFetch(options: { storage?: Storage; delayMs?: number; toolsEnabled?: boolean; disconnectAfterEvent?: number } = {}): typeof globalThis.fetch {
  const key = 'isnt-agent.synthetic-demo.v1';
  let db: MockDb = { sessions: {}, turns: {} };
  try { const saved = options.storage?.getItem(key); if (saved) db = JSON.parse(saved) as MockDb; } catch { /* Memory-only demo when storage is unavailable. */ }
  const persist = () => { try { options.storage?.setItem(key, JSON.stringify(db)); } catch { /* Memory-only demo. */ } };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  function sync(turn: MockTurn) {
    const { events: _events, dropped: _dropped, decision: _decision, ...snapshot } = turn;
    for (const session of Object.values(db.sessions)) session.turns = session.turns.map(item => item.id === turn.id ? snapshot : item);
    persist();
  }
  function finish(turn: MockTurn, event: TurnEvent) {
    turn.lastEventId = event.id;
    if (toolEventNames.has(event.event)) {
      turn.tools = applyToolEvent(turn.tools ?? [], event);
      turn.toolEvents = [...(turn.toolEvents ?? []), event];
      if (turn.status === 'queued' || ['tool_started', 'tool_result'].includes(event.event)) turn.status = 'running';
    } else if (event.event === 'delta') { turn.output += event.data.text; turn.status = 'running'; }
    else if (event.event === 'completed') { turn.status = event.data.status === 'cancelled' ? 'cancelled' : 'completed'; if (typeof event.data.output === 'string') turn.output = event.data.output; }
    else if (event.event === 'error') { turn.status = 'error'; turn.error = String(event.data.message); }
    else if (event.event === 'review_required') { turn.status = 'review_required'; turn.review = { id: turn.id, reason: String(event.data.summary) }; }
    sync(turn);
  }
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, string> : {};
    init?.signal?.throwIfAborted();
    if (parts[1] === 'sessions' && parts.length === 2 && method === 'POST') {
      const id = crypto.randomUUID(); db.sessions[id] = { id, turns: [] }; persist(); return json({ id }, 201);
    }
    if (parts[1] === 'sessions' && parts.length === 3 && method === 'GET') return db.sessions[parts[2]] ? json(db.sessions[parts[2]]) : json({ error: 'Session not found' }, 404);
    if (parts[1] === 'sessions' && parts[3] === 'turns' && method === 'POST') {
      const session = db.sessions[parts[2]];
      if (!session) return json({}, 404);
      const existing = session.turns.find(turn => turn.requestId === body.requestId);
      if (existing) return existing.message === body.message ? json({ id: existing.id }) : json({}, 409);
      if (session.turns.some(turn => ['running', 'queued', 'review_required'].includes(turn.status))) return json({}, 409);
      const id = crypto.randomUUID();
      const text = 'Here is a synthetic first draft.\n\nThe project has a clear goal, but its supporting evidence is incomplete. Record the source for each important claim, keep uncertain facts visible, and ask a person to review any action that changes an external system.\n\nThis response used no model provider or real client data.';
      let events: TurnEvent[];
      if (/^\/tool(?:\s|$)/.test(body.message)) {
        const match = /^\/tool ([a-z_]+)$/.exec(body.message);
        const name = match?.[1];
        if (options.toolsEnabled === false || !name || !toolNames.has(name)) {
          events = [
            { id: 1, event: 'tool_refused', data: { ...(name ? { toolName: name } : {}), code: options.toolsEnabled === false ? 'tools_disabled' : name ? 'unknown_tool' : 'invalid_tool_command', message: options.toolsEnabled === false ? 'Local tools are disabled by the host.' : 'Use one of the three exact synthetic tool commands without arguments.' } },
            { id: 2, event: 'completed', data: { status: 'completed' } },
          ];
        } else {
          const toolCallId = `${id}:tool`;
          events = [{ id: 1, event: 'tool_requested', data: { toolCallId, toolName: name, inputDigest: `mock:${name}:v1`, requiresReview: name === 'ocr_document', summary: name === 'demo_lookup' ? 'Read the seeded synthetic demo records.' : name === 'compare_screenshots' ? 'Compare two host-generated 4 × 4 synthetic screenshots.' : 'Extract text from a host-generated synthetic document after your review.' } }];
          if (name === 'ocr_document') events.push({ id: 2, event: 'review_required', data: { reviewId: id, summary: 'Approve local OCR of the built-in synthetic document. No file was uploaded or captured.' } });
          else events.push(...toolRunEvents(name, toolCallId, 1));
        }
      } else if (body.message.includes('[review]')) events = [{ id: 1, event: 'review_required', data: { reviewId: id, summary: 'The source evidence is missing. A human must inspect this synthetic proposal before continuing.' } }];
      else if (body.message.includes('[fail]')) events = [{ id: 1, event: 'error', data: { message: 'Synthetic failure. Start a new turn to try another request.' } }];
      else events = [...(text.match(/.{1,22}/gs) ?? []).map((part, index) => ({ id: index + 1, event: 'delta', data: { text: part } })), { id: Math.ceil(text.length / 22) + 1, event: 'completed', data: { status: 'completed' } }];
      const turn: MockTurn = { id, message: body.message, requestId: body.requestId, output: '', status: 'queued', lastEventId: 0, events };
      db.turns[id] = turn; session.turns.push({ ...turn }); persist(); return json({ id }, 202);
    }
    const turn = db.turns[parts[2]];
    if (!turn) return json({}, 404);
    if (parts[1] === 'turns' && parts[3] === 'cancel' && method === 'POST') {
      const event = { id: (turn.events.at(-1)?.id ?? 0) + 1, event: 'completed', data: { status: 'cancelled' } };
      turn.events.push(event); finish(turn, event); return json({ id: turn.id, status: 'cancelled' });
    }
    if (parts[1] === 'turns' && parts[3] === 'review' && method === 'POST') {
      if (turn.decision?.requestId === body.requestId && turn.decision.decision === body.decision) return json({ id: turn.id, status: turn.status });
      if (turn.status !== 'review_required') return json({}, 409);
      turn.decision = { decision: body.decision, requestId: body.requestId }; turn.review = undefined;
      const after = turn.events.at(-1)?.id ?? 0;
      if (body.decision === 'reject') {
        const requested = turn.events.find(event => event.event === 'tool_requested');
        let terminalId = after + 1;
        if (requested) {
          const refused = { id: terminalId++, event: 'tool_refused', data: { toolCallId: requested.data.toolCallId, toolName: requested.data.toolName, code: 'review_rejected', message: 'A human rejected this tool proposal.' } };
          turn.events.push(refused); finish(turn, refused);
        }
        const event = { id: terminalId, event: 'completed', data: { status: 'cancelled' } };
        turn.events.push(event); finish(turn, event);
      } else {
        const requested = turn.events.find(event => event.event === 'tool_requested');
        if (requested) turn.events.push(...toolRunEvents(String(requested.data.toolName), String(requested.data.toolCallId), after));
        else turn.events.push({ id: after + 1, event: 'delta', data: { text: 'Human approval recorded. This is a synthetic response; no action was executed.' } }, { id: after + 2, event: 'completed', data: { status: 'completed' } });
        turn.status = 'queued'; sync(turn);
      }
      return json({ id: turn.id, status: turn.status });
    }
    if (parts[1] === 'turns' && parts[3] === 'events') {
      const after = Number(url.searchParams.get('after') ?? 0);
      const events = turn.events.filter(event => event.id > after);
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const abort = () => { cancelled = true; try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* Already closed. */ } };
          init?.signal?.addEventListener('abort', abort, { once: true });
          try {
            for (const event of events) {
              await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 90));
              if (cancelled) return;
              if (event.id > turn.lastEventId) finish(turn, event);
              controller.enqueue(new TextEncoder().encode(`id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`));
              if ((turn.message.includes('[disconnect]') || options.disconnectAfterEvent === event.id) && !turn.dropped && event.id === (options.disconnectAfterEvent ?? 2)) { turn.dropped = true; persist(); break; }
            }
            if (!cancelled) controller.close();
          } finally { init?.signal?.removeEventListener('abort', abort); }
        },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({}, 404);
  }) as typeof globalThis.fetch;
}
