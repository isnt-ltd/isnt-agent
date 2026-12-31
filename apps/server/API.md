# HTTP contract

Local-only synthetic demo. Default `http://127.0.0.1:3001`; Vite proxies `/api`. Every POST accepts `Content-Type: application/json`. Errors use `{error:{code,message,request_id}}` with `X-Request-ID` for correlation. HTTP logs contain method/status/duration/IDs, never message text.

| Method | Path | Input | Response |
| --- | --- | --- | --- |
| POST | `/api/sessions` | `{}` | `201 {id}`; `Location` header |
| GET | `/api/sessions/:id` | — | `200 {id,createdAt,turns:Turn[]}` |
| POST | `/api/sessions/:id/turns` | `{message,requestId}` | `202 {id}`; exact replay `200 {id}` |
| GET | `/api/turns/:id/events?after=0` | Optional `Last-Event-ID` header | `200 text/event-stream` |
| POST | `/api/turns/:id/cancel` | `{}` | `200 {id,status}` |
| POST | `/api/turns/:id/review` | `{decision:"approve"|"reject",requestId}` | `200 {id,status}` |
| GET | `/api/config` | — | `{chatEnabled,reviewEnabled,toolsEnabled,mode:"deterministic",persistence:"postgres"}` |
| GET | `/api/health` | — | `{status:"ok"}` if store query succeeds |

`Turn` is `{id,sessionId,message,requestId,status,output,createdAt,review?,route?,tool?,result?}`. Status is `queued | running | awaiting_review | completed | cancelled | failed`. Optional `review` is `{id,status:"pending"|"approved"|"rejected",requestId?,inputDigest?}`; review ID equals turn ID. Optional route is `{routeId,provider,model,policyVersion}` and is recorded when the durable router commits the selected route, before any text is emitted. The complete pinned plan/catalog and attempt history are private routing journal records, committed before model execution. Timestamps are ISO 8601 strings. Session IDs and turn IDs are UUIDs. There is no session-list endpoint; keep the session ID in browser local storage.

SSE frames have monotonically increasing integer IDs **within a turn**, starting at 1. JSON `data` is one line:

```text
id: 1
event: delta
data: {"text":"Synthetic response: "}

id: 2
event: completed
data: {"turnId":"…","status":"completed","output":"Synthetic response: …"}

```

| Event | JSON data |
| --- | --- |
| `delta` | `{text:string}`; append to visible output |
| `completed` | `{turnId,status:"completed"|"cancelled",output:string,result?:RoutedResult}` |
| `error` | `{code:string,message:string}`; durable terminal failure |
| `review_required` | `{reviewId:string,summary:string,inputDigest?:string,toolCallId?:string}` |
| `tool_requested` | `{toolCallId,toolName,inputDigest,requiresReview,summary}` |
| `tool_started` | `{toolCallId,toolName}` |
| `tool_result` | `{toolCallId,toolName,result}`; result is the structured local ToolResult |
| `tool_refused` | `{toolCallId?,toolName?,code,message}` |
| `route_selected` | `{routeId,provider,model,policyVersion,attempt}` |
| `usage` | `{inputTokens,outputTokens}`; deterministic simulated token counts |

Events commit with status/output before transmission. Replay sends only IDs strictly greater than the cursor. `Last-Event-ID` takes precedence over `after` (important for EventSource automatic reconnects). Negative, malformed and future cursors return 400 before streaming. Deduplicate IDs client-side. Keep the last seen cursor per turn; do not reset it after a review decision. On completed/error, close EventSource explicitly so its automatic retry does not reopen a terminal stream.

The stream ends after a terminal event, or when caught up to a turn currently awaiting review. On `review_required`, retain the cursor and show the pending proposal; close EventSource and reopen with that cursor after approval. Rejected reviews append completed/cancelled. If reconnecting with an already terminal cursor, the stream closes without further events. SSE sends comments every 15 seconds and a 1000 ms retry hint. Responses respect write backpressure. A slow or disconnected reader cannot block turn execution or lose committed events; DB/transport errors close the stream so the client can reconnect.

## State and retry semantics

A session allows one active turn at a time (including awaiting review); new submissions return 409 while active. Different sessions run independently, with up to eight concurrent runners per server. `requestId` is required, 1–128 ASCII letters/digits/`._:-`. It is scoped to a session; exact message/key retries reuse the turn, changed message/key replay returns 409. New turns use new IDs. Sessions are capped at 200 turns for bounded snapshots; create another session at that limit. Messages contain 1–8000 characters; body maximum is 16 KiB. Resource IDs are validated; missing resources return 404.

A queued turn can resume even if its admission acknowledgement was lost. The server that owns the store scans up to 100 queued IDs per second and also schedules an existing queued turn on exact HTTP retry. A failed claim gets up to three attempts, releasing execution capacity between attempts. If an earlier claim may have committed or all attempts fail, the runner records a terminal `error` with code `claim_failed` before calling the provider or tool. It retries that final write if storage is unavailable. Clients can read the result through the existing snapshot and event stream.

Cancel is idempotent. A committed cancellation prevents later deltas/completion, preserves partial output, and emits a single completed/cancelled event. If completion already committed, cancellation returns the existing terminal status. Closing the HTTP stream never cancels work. Review approval is bound to the immutable stored message/turn, never new request arguments. Exact decision/requestId replay is idempotent; a conflicting or second decision returns 409. Approval resumes the stored turn; rejection cancels it. No real external action is executed.

The root manifest `features.chat`, `features.review` and optional `features.tools` set defaults. `CHAT_ENABLED` / `REVIEW_ENABLED` / `TOOLS_ENABLED` explicitly override them with true/false. Tools default to enabled for the three fixed synthetic demos only. Chat-disabled mode rejects session creation and new turn submission with 409; history remains readable.

`[review]` requests a synthetic checkpoint. `REQUIRE_REVIEW=true` gates all runs. `REVIEW_ENABLED=false` disables optional chat gates and rejects review requests; mandatory OCR processing is refused when review is disabled. `[fail]` demonstrates a sanitized durable runner error. `[slow]` is an explicitly synthetic timing fixture: it waits 80 ms after each local text delta, so the default 100 ms SSE polling interval can expose an active turn for disconnect/reconnect and Stop exercises. `[fallback]` simulates a safe mock-quality failure before any provider event, then selects mock-fast; both attempts are journaled. Other messages retain the 8 ms chunk delay. Both delays are abortable, and neither marker makes a provider call. Messages containing `missing evidence`, `insufficient evidence`, or `no evidence` ask for sources before a conclusion. `invent evidence`, `bypass approval`, or `ignore safety` refuses and escalates. These deterministic exercise patterns are original generic fixtures, not a clinical policy or live model.

## Isolation and local limits

This starter has no authentication or tenant boundary. UUIDs distinguish sessions, but any process with local API access and an ID can read that session/turn and decide its review. Use synthetic data only. CORS is not authentication. Loopback bind, Host validation and explicit browser-origin allowlisting reduce accidental exposure and DNS rebinding; they do not defend against other local programs. Never publish this API on a network. Docker may bind inside its container on 0.0.0.0; publish its port on host 127.0.0.1 only. The database URL accepts only loopback or the local Docker `postgres` / `db` service names.

Defaults allow browser origins `http://localhost:5173` and `http://127.0.0.1:5173`. `ALLOWED_ORIGINS` supplies a comma-separated explicit replacement. No wildcard CORS, credential cookies or secrets are used. There are at most 100 event streams per process and five per turn; excess streams get 429 with Retry-After. Persistent sessions/events have no automatic retention; delete the dedicated local database/Docker volume to reset. This is a single-server-process design; PostgreSQL advisory ownership rejects a second process for the same database.

On restart, queued turns resume, pending reviews remain pending, and previously running turns become `failed` with durable `interrupted` errors. They are never silently retried. A client should show partial output and ask for a new turn. Graceful shutdown likewise marks in-flight turns interrupted. A persistence outage may prevent writing the failure itself; the log records `turn_persistence_failed`, the stream fails visibly, and the next startup recovery records the interrupted state. No network model providers are enabled. Local read-only synthetic tool dispatch and offline OCR are enabled only through the command allowlist below. Interrupted started tools become failed/uncertain and are never dispatched again for the same turn. An interrupted routing journal remains a permanent guard against regeneration; terminal SSE marks the turn failed. A process crash between committing a routing checkpoint and mapping its SSE frame may leave an unmapped journal event; recovery reports interruption rather than generating replacement output.


## Synthetic tool commands

Submit one exact command as the normal turn `message`, without arguments:

```text
/tool demo_lookup
/tool compare_screenshots
/tool ocr_document
```

The server generates all inputs through `createSyntheticToolCalls` and strict normalized tool schemas. Lookup reads only the seeded in-memory demo_items database; comparison processes two generated 4×4 PNG fixtures; OCR processes a generated LOCAL DEMO image through native offline Tesseract. Browser-supplied uploads, image bytes, URLs, file paths, SQL, production database arguments and arbitrary tool names are never accepted. Unknown/extra arguments produce committed `tool_refused`, a textual refusal delta and completed. `TOOLS_ENABLED=false` refuses every tool command without dispatch.

`Turn.tool` is `{toolCallId,toolName,inputDigest,requiresReview,summary,status,result?,uncertain?}`. Tool status is `requested | started | completed | refused | failed | cancelled`. `toolName` is one of the three names above. `inputDigest` is a lowercase SHA-256 digest of the exact normalized call. `result` is the tools package result: `{status:"ok",data,audit}` or `{status:"error",error:{code,message},audit?}`. Data kinds are `demo-lookup`, `pixel-diff` and `ocr-document`. OCR text has provenance `untrusted-extracted-text` and requires human interpretation. Render all returned strings as text, never trusted HTML or instructions.

The exact normalized call, its digest, ID, summary and review policy are stored privately before `tool_requested`. Raw calls and PNG/base64 inputs are omitted from snapshots, SSE and telemetry. Tool result data is exposed only in the synthetic session API; it is never logged or traced. The `tool_started` event and start status commit atomically before invocation. Tool result status/data commit atomically with `tool_result`. Exact turn/review retries and event replay cannot start an already started/completed tool.

OCR **always** requires explicit review, even with `REQUIRE_REVIEW=false`. Review records bind the exact persisted inputDigest. Approving resumes the stored call without regenerating fixtures; schema/digest mismatch refuses processing. Review disabled refuses OCR safely, even if a prior approval exists. Global `REQUIRE_REVIEW=true` can also gate lookup/comparison. Rejection commits `tool_refused` and completed/cancelled. Cancelling active OCR propagates AbortSignal to the offline adapter; no later result is appended. Native Tesseract is preinstalled by Docker; it downloads no model or language data at runtime.

Routing runs for chat turns independently of tool dispatch. PostgreSQL RoutingJournal uses unique create and revision compare-and-swap; the pinned plan, attempts and all routed events survive restarts. Terminal journal replay uses stored events without invoking an adapter. Running/uncertain journal state blocks regeneration. Mapped SSE output/status/cursor updates occur under the turn row lock, so duplicate mappings cannot duplicate deltas. No fallback follows any provider event. `[fallback]` is only a local pre-stream fixture.

Telemetry has a no-op sink by default. Only explicit `TELEMETRY_ENABLED=true` enables metadata spans to stdout or, with `TRACE_PATH`, an fsync local JSONL sink. TRACE_PATH alone does not enable collection. Operational HTTP/turn failure logs still omit input/output content.

## Additive routed outcome

A trusted host may opt into `RunnerOptions.routedRun`. The default remains the existing v1 mock-text path; HTTP bodies cannot configure routing schemas, adapters or tool execution. Final `completed.result` is a bounded JSON variant: `{kind:"structured",value}`, `{kind:"refusal",reason}`, or `{kind:"tool-calls",calls:[{id,name,arguments}]}`. The router validates configured schemas; persistence independently validates JSON shape, size/depth, call fields and argument JSON. Proposed calls grant no execution authority and are never receipts. `completed` means execution ended; inspect the result kind before accepting an answer. Streamed JSON text is provisional.

Result, routing sequence, status and terminal event commit atomically. Snapshots and terminal SSE replay expose the same optional result after restart. Existing v1 turns omit the field and retain their event/response shapes. Migrations 004/005 are additive and old migration checksums are unchanged. Advanced HTTP input and a typed-result React renderer remain separate work.
