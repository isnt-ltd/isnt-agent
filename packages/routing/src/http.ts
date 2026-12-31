import { ProviderFailure, RoutingError } from "./types.ts";
import type { CompatibleChatTransport, ChatChunk } from "./compatible.ts";
import type { OpenAIResponsesTransport, OpenAIStreamEvent, TransportOptions } from "./openai.ts";

export interface HttpTransportTiming {
  /** Wall clock for correlation; all durations are monotonic offsets from request start. */
  requestStartedAt: string;
  headersMs?: number;
  firstBytesMs?: number;
  firstSseDataMs?: number;
  /** Arrival of the first nonempty output text delta, excluding role, usage and reasoning metadata. */
  firstContentMs?: number;
  /** Arrival of an explicit stream terminator (including Responses completed) or clean wire EOF. */
  streamCompletedMs?: number;
  elapsedMs: number;
  status?: number;
  outcome: "completed" | "failed" | "consumer_closed";
  errorStage?: "fetch" | "headers" | "body" | "sse" | "event";
  errorCategory?: "deadline" | "aborted" | "connection" | "fetch_error" | "http_status" | "stream_required"
    | "body_read" | "invalid_sse" | "invalid_event" | "provider_error" | "stream_limit";
}

export interface ConfiguredHttpTransport {
  /** Full existing endpoint URL, never model-controlled or read from ambient env. */
  endpoint: string;
  allowedOrigin: string;
  /** Caller supplies existing server-owned auth. Never logged or persisted. */
  headers?: Readonly<Record<string, string>>;
  fetch?: typeof globalThis.fetch;
}

function configured(options: ConfiguredHttpTransport, suffix: string) {
  let url: URL;
  try { url = new URL(options.endpoint); } catch { throw new RoutingError("invalid_provider_endpoint"); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.origin !== options.allowedOrigin || url.username || url.password || url.search || url.hash
    || !(url.protocol === "https:" || url.protocol === "http:" && loopback)
    || !url.pathname.endsWith(suffix)) throw new RoutingError("provider_endpoint_denied");
  return { endpoint: url.href, fetch: options.fetch ?? globalThis.fetch,
    headers: { ...options.headers, "Content-Type": "application/json", Accept: "text/event-stream" } };
}

type Milestone = "headersMs" | "firstBytesMs" | "firstSseDataMs" | "firstContentMs" | "streamCompletedMs";
type Stage = NonNullable<HttpTransportTiming["errorStage"]>;
type Category = NonNullable<HttpTransportTiming["errorCategory"]>;

/** Enforce the same deadline even if an injected fetch or body read ignores cancellation. */
function withSignal<T>(operation: Promise<T>, signal: AbortSignal, onLateResult?: (value: T) => void) {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    operation.then(value => {
      if (signal.aborted) onLateResult?.(value);
      else resolve(value);
    }, reject).finally(() => signal.removeEventListener("abort", aborted));
    if (signal.aborted) aborted();
  });
}

/** Incremental UTF-8/SSE parsing. Bounded frames and stream; no body/error/credential logging. */
async function* sse(body: ReadableStream<Uint8Array>, signal: AbortSignal,
  mark: (field: Milestone) => void, stage: (value: Stage) => void): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", frame: string[] = [], frameBytes = 0, total = 0;
  const decode = (lines: string[]) => {
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return undefined;
    mark("firstSseDataMs");
    if (data === "[DONE]") return "done";
    try { return { value: JSON.parse(data) as unknown }; } catch { throw new ProviderFailure("invalid_sse_json"); }
  };
  try {
    while (true) {
      stage("body");
      const next = await withSignal(reader.read(), signal);
      signal.throwIfAborted();
      stage("sse");
      if (next.done) {
        buffer += decoder.decode();
        // Unterminated data isn't a complete SSE event and must not become a result.
        if (buffer || frame.length) throw new ProviderFailure("incomplete_sse_frame");
        mark("streamCompletedMs");
        return;
      }
      if (next.value.byteLength > 0) mark("firstBytesMs");
      total += next.value.byteLength;
      if (total > 4_194_304) throw new ProviderFailure("provider_stream_limit");
      buffer += decoder.decode(next.value, { stream: true });
      if (buffer.length > 1_048_576) throw new ProviderFailure("provider_frame_limit");
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        signal.throwIfAborted();
        const line = buffer.slice(0, end).replace(/\r$/, ""); buffer = buffer.slice(end + 1);
        if (line === "") {
          const decoded = decode(frame); frame = []; frameBytes = 0;
          if (decoded === "done") { mark("streamCompletedMs"); return; }
          if (decoded) { yield decoded.value; stage("sse"); }
        } else if (!line.startsWith(":")) {
          frameBytes += line.length;
          if (frameBytes > 1_048_576) throw new ProviderFailure("provider_frame_limit");
          frame.push(line);
        }
      }
    }
  } finally {
    // A rejected or stalled cancellation must not mask the parsing failure
    // or extend the caller's absolute deadline.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only known transport codes establish a connection failure. Raw messages and causes stay local. */
function connectionFailure(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("cause" in error)) return false;
  const cause = error.cause;
  if (!cause || typeof cause !== "object") return false;
  const connectionCodes = ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT",
    "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"];
  if ("code" in cause && typeof cause.code === "string" && connectionCodes.includes(cause.code)) return true;
  return cause instanceof AggregateError && cause.errors.some(item => item && typeof item === "object"
    && typeof item.code === "string" && connectionCodes.includes(item.code));
}

function transport<T>(options: ConfiguredHttpTransport, suffix: string, check: (value: unknown) => value is T,
  inspect: (value: T) => { content: boolean; complete?: boolean; error?: boolean }) {
  const settings = configured(options, suffix);
  return async (request: unknown, call: TransportOptions): Promise<AsyncIterable<T>> => {
    if (call.maxRetries !== 0 || !Number.isInteger(call.timeout) || call.timeout < 1 || call.timeout > 120_000) throw new RoutingError("invalid_transport_options");
    const started = performance.now();
    const timing: HttpTransportTiming = { requestStartedAt: new Date().toISOString(), elapsedMs: 0, outcome: "consumer_closed" };
    const deadline = AbortSignal.timeout(call.timeout);
    const signal = AbortSignal.any([deadline, ...(call.signal ? [call.signal] : [])]);
    const elapsed = () => Math.round(performance.now() - started);
    const mark = (field: Milestone) => { timing[field] ??= elapsed(); };
    let stage: Stage = "fetch";
    let reported = false;
    const report = (outcome: HttpTransportTiming["outcome"]) => {
      if (reported) return;
      reported = true;
      timing.outcome = outcome;
      timing.elapsedMs = elapsed();
      // Observability cannot change the request result or expose provider input.
      try { call.onTiming?.(Object.freeze({ ...timing })); } catch {}
    };
    const fail = (category: Category) => {
      timing.errorStage = stage;
      timing.errorCategory = signal.aborted
        ? signal.reason === deadline.reason && deadline.aborted ? "deadline" : "aborted"
        : category;
      report("failed");
    };
    const interruption = () => {
      if (timing.errorCategory === "deadline") throw new ProviderFailure("provider_deadline");
      if (timing.errorCategory === "aborted") throw new ProviderFailure("aborted");
    };
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await withSignal(settings.fetch(settings.endpoint, { method: "POST", headers: settings.headers,
        body: JSON.stringify(request), redirect: "error", signal }), signal,
      late => { void late.body?.cancel().catch(() => {}); });
      stage = "headers";
      timing.status = response.status;
      mark("headersMs");
      signal.throwIfAborted();
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        fail("http_status");
        // Only status is retained. Provider error bodies can contain sensitive input.
        throw Object.assign(new Error("provider_http_error"), { status: response.status });
      }
      if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
        void response.body?.cancel().catch(() => {});
        fail("stream_required");
        throw new ProviderFailure("provider_stream_required");
      }
    } catch (error) {
      if (!reported) fail(stage === "fetch" ? (connectionFailure(error) ? "connection" : "fetch_error") : "stream_required");
      interruption();
      if (timing.errorCategory === "connection") throw new ProviderFailure("provider_connection");
      if (timing.errorCategory === "fetch_error") throw new ProviderFailure("provider_request_failed");
      throw error;
    }
    return (async function* () {
      try {
        for await (const value of sse(response.body!, signal, mark, value => { stage = value; })) {
          stage = "event";
          const providerError = value && typeof value === "object" && "error" in value && value.error;
          if (!check(value) || (suffix === "/chat/completions" && providerError)) {
            if (providerError) fail("provider_error");
            throw new ProviderFailure("invalid_provider_event");
          }
          const observation = inspect(value);
          if (observation.error) fail("provider_error");
          if (observation.content) mark("firstContentMs");
          if (observation.complete) mark("streamCompletedMs");
          yield value;
        }
        report("completed");
      } catch (error) {
        if (!reported) {
          const failureStage = stage as Stage;
          const category = failureStage === "body" ? "body_read" : failureStage === "event" ? "invalid_event"
            : error instanceof ProviderFailure && ["provider_stream_limit", "provider_frame_limit"].includes(error.code)
              ? "stream_limit" : "invalid_sse";
          fail(category);
        }
        interruption();
        if (error instanceof ProviderFailure) throw error;
        throw new ProviderFailure("provider_request_failed");
      } finally {
        if (!reported) {
          if (signal.aborted) fail("body_read");
          else report(timing.streamCompletedMs === undefined ? "consumer_closed" : "completed");
        }
      }
    })();
  };
}

const nonempty = (value: unknown): boolean => typeof value === "string" && value.length > 0;

/** Optional built-in fetch transport; construction performs no I/O. */
export function createResponsesHttpTransport(options: ConfiguredHttpTransport): OpenAIResponsesTransport {
  return { create: transport<OpenAIStreamEvent>(options, "/responses",
    (v): v is OpenAIStreamEvent => !!v && typeof v === "object" && "type" in v && typeof v.type === "string",
    event => ({
      content: event.type === "response.output_text.delta" && nonempty(event.delta),
      complete: event.type === "response.completed",
      error: ["response.failed", "response.incomplete", "error"].includes(event.type),
    })) };
}
export function createCompatibleChatHttpTransport(options: ConfiguredHttpTransport): CompatibleChatTransport {
  return { create: transport<ChatChunk>(options, "/chat/completions",
    (v): v is ChatChunk => !!v && typeof v === "object" && "choices" in v && Array.isArray(v.choices)
      && v.choices.every(choice => choice && typeof choice === "object" && choice.delta && typeof choice.delta === "object"
        && (choice.delta.content == null || typeof choice.delta.content === "string")),
    chunk => ({ content: chunk.choices.some(choice => nonempty(choice.delta.content)) })) };
}
