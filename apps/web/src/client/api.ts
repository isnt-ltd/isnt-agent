import { parseRoutedResult } from '@isnt/contracts/routed-result';
import { applyToolEvent, restorePublicTool, restoreToolCards } from './tool-events.ts';
import { streamTurnEvents } from './sse.ts';
import type { AgentClient, AgentSession, AgentTurn, PendingSubmission, TurnStatus } from './types.ts';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.name = 'ApiError'; this.status = status; }
}
const statuses = new Set<TurnStatus>(['queued', 'running', 'completed', 'error', 'review_required', 'cancelled']);
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The server returned an invalid response.');
  return value as Record<string, unknown>;
};
const string = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new Error(`The server returned an invalid ${field}.`);
  return value;
};
function parseTurn(value: unknown): AgentTurn {
  const turn = object(value);
  const wireStatus = string(turn.status, 'turn status');
  const status = ({ awaiting_review: 'review_required', failed: 'error' }[wireStatus] ?? wireStatus) as TurnStatus;
  if (!statuses.has(status)) throw new Error('The server returned an unknown turn status.');
  const cursor = turn.lastEventId ?? 0;
  if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error('The server returned an invalid replay cursor.');
  return {
    id: string(turn.id, 'turn ID'), requestId: string(turn.requestId, 'request ID'),
    message: string(turn.message, 'message'), output: turn.lastEventId === undefined && ['queued', 'running'].includes(status) ? '' : string(turn.output ?? '', 'output'),
    status, lastEventId: cursor,
    ...(status === 'completed' && turn.result !== undefined ? { result: parseRoutedResult(turn.result) } : {}),
    tools: turn.lastEventId === undefined && ['queued', 'running'].includes(status) ? [] : turn.toolEvents !== undefined ? restoreToolCards(turn.toolEvents) : restorePublicTool(turn.tool),
    error: typeof turn.error === 'string' ? turn.error : status === 'error' ? 'This turn failed on the server. Start a new turn to try again.' : undefined,
    review: turn.review ? {
      id: string(object(turn.review).id, 'review ID'), reason: typeof object(turn.review).reason === 'string' ? String(object(turn.review).reason) : 'Review this synthetic proposal before it continues.',
    } : undefined,
  };
}
export function createHttpClient(options: { baseUrl?: string; dataClass?: 'public'; fetch?: typeof globalThis.fetch } = {}): AgentClient {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (options.baseUrl ?? '/api').replace(/\/$/, '');
  const segment = encodeURIComponent;
  async function json(path: string, init?: RequestInit): Promise<unknown> {
    const response = await fetcher(`${base}${path}`, { ...init, headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers } });
    if (!response.ok) throw new ApiError(response.status, `The server returned HTTP ${response.status}.`);
    return response.json();
  }
  const id = (value: unknown) => ({ id: string(object(value).id, 'ID') });
  return {
    createSession: async signal => id(await json('/sessions', { method: 'POST', body: '{}', signal })),
    getSession: async (sessionId, signal): Promise<AgentSession> => {
      const result = object(await json(`/sessions/${segment(sessionId)}`, { signal, cache: 'no-store' }));
      if (!Array.isArray(result.turns)) throw new Error('Session history must include turns.');
      const turns = result.turns.map(parseTurn);
      // Refusals without a public proposal are still durable in the per-turn event log.
      // Replay only those finished tool turns; history text is retained rather than appended.
      for (let index = 0; index < turns.length; index++) {
        const raw = object(result.turns[index]);
        const turn = turns[index];
        const incompleteCard = !turn.tools?.length || turn.tools.some(tool => ['refused', 'error'].includes(tool.status) && !tool.result);
        if (!options.dataClass && raw.toolEvents === undefined && /^\/tool(?:\s|$)/.test(turn.message) && !['queued', 'running', 'review_required'].includes(turn.status) && incompleteCard) {
          let tools = turn.tools ?? [];
          await streamTurnEvents({ url: `${base}/turns/${segment(turn.id)}/events`, fetch: fetcher, after: 0,
            signal: signal ?? new AbortController().signal, onConnection() {}, onEvent(event) { tools = applyToolEvent(tools, event); } });
          turn.tools = tools;
        }
      }
      return { id: string(result.id, 'session ID'), turns };
    },
    createTurn: async (sessionId: string, body: PendingSubmission, signal) => id(await json(`/sessions/${segment(sessionId)}/turns`, { method: 'POST', body: JSON.stringify(options.dataClass ? { ...body, dataClass: options.dataClass } : body), signal })),
    cancelTurn: async (turnId, signal) => { await json(`/turns/${segment(turnId)}/cancel`, { method: 'POST', body: '{}', signal }); },
    resolveReview: async (reviewId, decision, requestId) => { await json(`/turns/${segment(reviewId)}/review`, { method: 'POST', body: JSON.stringify({ decision, requestId }) }); },
    streamTurn: (turnId, streamOptions) => streamTurnEvents({ ...streamOptions, fetch: fetcher, url: `${base}/turns/${segment(turnId)}/events` }),
  };
}
