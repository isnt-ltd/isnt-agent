import type { ConnectionState, TurnEvent } from './types.ts';

export class StreamError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'StreamError';
    this.retryable = retryable;
  }
}
interface RawEvent { id?: string; event: string; data: string; retry?: number; }

/** Incremental UTF-8 SSE parser, including split CRLF and multiline data fields. */
export async function* parseEventStream(body: ReadableStream<Uint8Array>): AsyncGenerator<RawEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lines: string[] = [];
  let frameSize = 0;
  let first = true;
  function parseFrame(): RawEvent | undefined {
    let id: string | undefined;
    let event = 'message';
    let retry: number | undefined;
    const data: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'id' && !value.includes('\0')) id = value;
      if (field === 'event') event = value;
      if (field === 'data') data.push(value);
      if (field === 'retry' && /^\d+$/.test(value)) retry = Number(value);
    }
    lines = [];
    frameSize = 0;
    return data.length || retry !== undefined ? { id, event, data: data.join('\n'), retry } : undefined;
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      let chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (first && chunk.length) { chunk = chunk.replace(/^\uFEFF/, ''); first = false; }
      buffer += chunk;
      if (buffer.length > 1_048_576) throw new StreamError('An event exceeded the 1 MB limit.');
      while (true) {
        const match = /[\r\n]/.exec(buffer);
        if (!match) break;
        const index = match.index;
        if (buffer[index] === '\r' && index === buffer.length - 1 && !done) break;
        const line = buffer.slice(0, index);
        const delimiterLength = buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
        buffer = buffer.slice(index + delimiterLength);
        frameSize += line.length;
        if (frameSize > 1_048_576) throw new StreamError('An event exceeded the 1 MB limit.');
        if (line === '') { const event = parseFrame(); if (event) yield event; }
        else lines.push(line);
      }
      // An incomplete event at EOF is discarded; reconnect replays it from the last applied ID.
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const terminalEvents = new Set(['completed', 'error', 'cancelled']);
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal.throwIfAborted();
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
  signal.addEventListener('abort', abort, { once: true });
});

export interface StreamOptions {
  url: string;
  fetch?: typeof globalThis.fetch;
  after: number;
  signal: AbortSignal;
  onEvent(event: TurnEvent): void;
  onConnection(state: ConnectionState): void;
  maxReconnects?: number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** A connection drop never resubmits a turn: it reopens GET with the last applied cursor. */
export async function streamTurnEvents(options: StreamOptions): Promise<void> {
  const fetcher = options.fetch ?? globalThis.fetch;
  let cursor = options.after;
  let reconnects = 0;
  let retryMs = 500;
  while (true) {
    options.signal.throwIfAborted();
    options.onConnection(reconnects ? 'reconnecting' : 'connecting');
    try {
      const url = `${options.url}${options.url.includes('?') ? '&' : '?'}after=${cursor}`;
      const response = await fetcher(url, {
        headers: { Accept: 'text/event-stream' }, signal: options.signal, cache: 'no-store',
      });
      if (!response.ok) throw new StreamError(`Event stream returned HTTP ${response.status}.`, response.status >= 500 || [408, 429].includes(response.status));
      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        throw new StreamError('The server did not return an event stream.');
      }
      options.onConnection('connected');
      let awaitingReview = false;
      for await (const raw of parseEventStream(response.body)) {
        options.signal.throwIfAborted();
        if (raw.retry !== undefined) retryMs = Math.min(30_000, Math.max(250, raw.retry));
        if (!raw.data) continue;
        if (!raw.id || !/^\d+$/.test(raw.id) || !Number.isSafeInteger(Number(raw.id))) {
          throw new StreamError('The server sent an event without a valid numeric ID.');
        }
        const id = Number(raw.id);
        if (id <= cursor) continue;
        let data: unknown;
        try { data = JSON.parse(raw.data); } catch { throw new StreamError('The server sent invalid event JSON.'); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new StreamError('The server sent an invalid event payload.');
        try { options.onEvent({ id, event: raw.event, data: data as Record<string, unknown> }); }
        catch { throw new StreamError('An event could not be applied safely. Check the server event schema.'); }
        cursor = id;
        awaitingReview = raw.event === 'review_required';
        if (terminalEvents.has(raw.event)) return;
      }
      if (awaitingReview) return;
      throw new StreamError('The connection closed before the turn finished.', true);
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      if (error instanceof StreamError && !error.retryable) throw error;
      if (reconnects >= (options.maxReconnects ?? 6)) {
        throw new StreamError('Updates could not reconnect. Resume updates to try again.');
      }
      options.onConnection('reconnecting');
      await (options.wait ?? sleep)(Math.min(30_000, retryMs * 2 ** reconnects), options.signal);
      reconnects += 1;
    }
  }
}
