# Server module

Node TypeScript HTTP API with PostgreSQL sessions, immutable request IDs, durable SSE events, synthetic local model routing, metadata telemetry and optional review. Complete wire contract and limits: [API.md](./API.md).

Runtime dependencies are `pg`, `@isnt/routing`, `@isnt/telemetry` and `@isnt/tools`; source execution uses `tsx`. TypeScript and Node/pg types are development dependencies. Node 24 or later is required for the local SQLite tool. The production entry point permits no network provider adapter, credentials or client prompts. Tool inputs are generated synthetic fixtures only; OCR uses an explicitly reviewed offline Tesseract process.

From the repository root, after the root workspace install and local PostgreSQL startup:

```sh
DATABASE_URL=postgres://isnt:isnt-local-demo@127.0.0.1:54329/isnt npm start -w @isnt/server
npm run typecheck -w @isnt/server
npm test -w @isnt/server
TEST_DATABASE_URL=postgres://isnt:isnt-local-demo@127.0.0.1:54329/isnt npm run test:postgres -w @isnt/server
```

The URL above contains explicitly synthetic local demonstration credentials from root compose.yaml. Never use real credentials or data. Main requires PostgreSQL and applies checksum-verified SQL migrations on startup. `npm run migrate -w @isnt/server` runs the same migration path. There is no in-memory fallback for the user entry point. `MemoryStore` is an explicit HTTP test adapter.

Root integration: run the API on port 3001 and proxy `/api` from Vite. Exported `createApi({store,runner,...})` and `TurnRunner` allow in-process HTTP eval fixtures. Main reads root `agent.config.json` features; `CHAT_ENABLED`/`REVIEW_ENABLED`/`TOOLS_ENABLED` true/false overrides the corresponding manifest flags. `REQUIRE_REVIEW=true` gates every run when review is enabled. `HOST` defaults to 127.0.0.1; `PORT` defaults to 3001. `ALLOWED_ORIGINS` replaces the default allowlist. Telemetry uses a no-op sink by default. Explicit `TELEMETRY_ENABLED=true` enables structured metadata spans on stdout, or an fsync local JSONL sink if TRACE_PATH is also set. TRACE_PATH alone does not enable collection; its parent directory must be writable by the runtime user. Logs and traces omit prompts/output; PostgreSQL contains synthetic conversation text and the committed event history. No telemetry exporter is activated.

`runRoutedTurn` selects deterministic local mocks under `LOCAL_POLICY`, backed by PostgreSQL RoutingJournal unique create/revision CAS. The complete pinned plan and attempts survive restarts; mapped SSE status/output/sequence updates are atomic. The server uses the same turn boundary for durable events and cancellation. Running/uncertain checkpoints block regeneration. Terminal replay invokes no adapter. The mock adapter supplies fixed chunks; `[fallback]` exercises safe pre-stream fallback from mock-quality to mock-fast and `[slow]` adds an abortable 80 ms chunk delay. No model fallback is attempted after bytes have been emitted. Any future network adapter must preserve this contract and add explicit policy, budget, timeout and effect-boundary handling first.

## Runtime decisions

| Option                   | Tradeoff for this starter                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Raw Node HTTP — selected | Small dependency surface and direct control over durable SSE/backpressure. This module supplies its own bounded JSON validation, routing, errors and CORS. |
| Fastify                  | Its JSON Schema validation/serialization and plugin ecosystem suit a larger HTTP surface; it adds framework lifecycle conventions and dependencies.        |
| Hono                     | Compact routes and Web Request/Response portability, with streamSSE helper; Node adds an adapter boundary. Useful if shared runtimes become a requirement. |

These are engineering judgments based on current primary [Node HTTP documentation](https://nodejs.org/api/http.html), [Fastify validation documentation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/) and [Hono streaming documentation](https://hono.dev/docs/helpers/streaming), read during implementation.

For a future live provider, start with a narrow direct SDK adapter to the Responses API when this application should own turn state, retry rules and tools. An orchestration wrapper such as the Agents SDK can provide agent loops and handoffs, but its persistence, cancellation and approval behavior still needs mapping to this HTTP contract. OpenAI's [runtime comparison](https://developers.openai.com/api/docs/guides/agents#compare-agent-runtime-options) describes those boundaries. This starter keeps both choices replaceable and makes no live SDK call.

## Verification

The loopback HTTP suite exercises creation/history, exact concurrent retries, conflicting request IDs, SSE replay/Last-Event-ID, browser disconnect, explicit cancellation, pending review/approval/rejection, review-disabled mode, failure visibility, validation/origin checks, route metadata and telemetry content exclusion. The tool HTTP suite exercises lookup/comparison, mandatory OCR review, unknown/extra argument refusal, tools-disabled mode, call counts on retry/replay, exact persisted input reuse, OCR cancellation and interrupted tool recovery. Native OCR is opt-in with ISNT_TEST_TESSERACT=1. The PostgreSQL suite is opt-in via TEST_DATABASE_URL; it creates and removes its own random schema, verifies actual migrations/transactional concurrency, streams HTTP events backed by PostgreSQL, reopens storage, and checks pending-review and interrupted-run recovery, persisted normalized tool proposals/results, revision CAS races, routing terminal replay and duplicate SSE mapping. It never drops a shared schema or database.

## v1 interactive tools

Use exact messages `/tool demo_lookup`, `/tool compare_screenshots` and `/tool ocr_document`. TOOLS_ENABLED defaults true for only these generated synthetic fixtures. OCR always requires explicit approval; review disabled refuses it. The normalized private call is pinned before any event/review; only its digest and summary are exposed. Retries/replay cannot dispatch a started tool again. Unknown names and extra arguments are refused. The runner can inject a trusted `ocrAdapter` or `toolExecutor` for tests; these never come from HTTP. Default OCR is native offline Tesseract. See API.md for all event/result shapes and restart/cancellation semantics.
