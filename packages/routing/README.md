# Routing

Small deterministic policy router for Isn’t Agent. The multi-backend extension is documented in [PROVIDER_CONTRACT.md](PROVIDER_CONTRACT.md). Default execution is local, synthetic, and free of provider dependencies. No key discovery, network client, telemetry exporter, installation hook, or live provider request runs when importing this package.

```sh
npm test -w @isnt/routing
npm run typecheck -w @isnt/routing
npm run demo -w @isnt/routing
npm run demo:providers -w @isnt/routing
```

Node 22.18+ runs these TypeScript entry points directly. The demo prints SSE frames, then replays the recorded turn with an empty adapter registry.

## Policy

The server assigns each message an explicit `dataClass`. The default policy permits only `synthetic` and `public` inputs. Missing labels and `restricted` inputs always fail. Classify messages on the trusted host.

For internal text, explicitly allow network access, add `internal` to the host and route data classes, and set `internalTextProviderId` to one allowed provider. Use matching OpenAI Responses route and adapter profiles with `internalText: true`, zero images and zero tools. Every message must be a string. Delegation and tools are disabled for the turn. Use `runRoutedTurn` to apply the host policy and check provider approval on replay. Direct `OpenAIResponsesAdapter.stream` calls rely on the configured route and adapter profile and do not apply an independent host policy. Labels are trusted metadata, not proof that content was scrubbed. Do not accept a browser-supplied label as authorization to transmit its contents.

`LOCAL_POLICY` permits only the `mock` provider and forbids network routes. A future provider must be explicitly allowed by provider ID, data class, and network policy. Each fallback candidate passes exactly the same gates as the primary.

`planRoute(input, catalog, policy)` applies hard constraints first:

1. Provider/network and every message’s data classification.
2. Text, JSON, native JSON Schema, vision and function-calling capabilities as requested. Advanced turns also require a pinned backend profile, supported tool-choice/image-detail modes and request limits.
3. Minimum quality, maximum expected latency, and estimated cost.
4. Deterministic ordering by the chosen quality/cost/latency preference, then the other dimensions and route ID.
5. Maximum attempt count and a conservative combined estimate for the complete fallback plan.

Quality scores and latency values are versioned operator inputs, ideally promoted from offline evals and measured runs. The mock catalog’s scores are fixtures. Costs use a character-based input token estimate, schema overhead, a 4,096-token planning allowance per image, and configured output ceiling; they are planning estimates rather than billing guarantees or reservations. Real adapters can report actual token usage. Rate cards, limits, and validated capability data must be updated separately.

## Server integration

```ts
import { DeterministicMockAdapter, LOCAL_POLICY, MOCK_CATALOG, runRoutedTurn } from '@isnt/routing';
import type { RoutingJournal } from '@isnt/routing';

// Implement on the server's session DB, with atomic create and revision CAS.
declare const durableJournal: RoutingJournal;

for await (const event of runRoutedTurn({
  input: {
    turnId: 'stable-turn-id',
    messages: [{ role: 'user', content: 'A synthetic fixture', dataClass: 'synthetic' }],
  },
  catalog: MOCK_CATALOG,
  policy: LOCAL_POLICY,
  adapters: [new DeterministicMockAdapter()],
  journal: durableJournal,
})) {
  // Write event.id as the SSE id; persist/authorize the enclosing session too.
  // event is already journaled before this loop receives it.
}
```

Exported `RoutingJournal` requires `read`, atomic `create` (false if turn exists), and revision-based atomic `replace`. Clone values on read/write. Store each checkpoint as one transactional record keyed by a session-scoped unique turn ID. `MemoryRoutingJournal` is strictly a demo/test implementation; it loses state on restart.

The initial checkpoint pins policy version, request fingerprint, ordered candidates, full model/config snapshots, and estimates before the first provider call. Each attempt records the concrete provider/model. Each event is persisted before it is yielded. The server owns session authorization, input bounds, durable storage, retention, and review/tool execution; the router performs none of those actions.

Completed and failed turns replay persisted event IDs and payloads without calling a provider, even if the current catalog order has changed. A reused ID with changed input or output settings fails. `afterSequence` supports terminal SSE replay after a saved cursor. A still-running record returns `turn_in_progress_or_interrupted`; the server can tail its durable event log. It never starts a second provider. A process crash may leave an uncertain running record; reconcile it explicitly or use a new turn ID. A consumer disconnect/early iterator return records an interrupted terminal failure when persistence is available. Failed turns replay their partial data and terminal failure, without automatic regeneration.

The SHA-256 request fingerprint protects reuse consistency; it is not anonymization. Checkpoints contain generated text and require the same handling as session data. They store no raw prompt. Do not log provider error bodies or prompts in routing metadata.

## Safe fallback and adapter seam

`ProviderAdapter.stream` receives a copied turn and concrete model route. It yields text deltas, usage, optional side-effect barrier, and an explicit finish event with an optional typed result. Response-schema values and function arguments are validated centrally; refusal remains a distinct terminal result. Silent iteration end is an incomplete response. Adapters must not silently retry, switch model, or execute tools. A `finish` is a contract that generation is terminal and complete.

Fallback is permitted only when all of these hold: the adapter throws `ProviderFailure` with `retryable` and `safeToFallback` true, no provider event has been observed, the request is not canceled, and a preapproved candidate remains. Unknown failures, ambiguous timeouts, partial streams, usage, side-effect barriers, and persistence failures stop execution. The public route event is deferred until a provider event arrives so switching never follows emitted response bytes. Selection and fallback attempts remain observable in the internal journal before then.

`OpenAIResponsesAdapter` is optional and transport-injected. Nothing creates a client or reads a key. It passes the pinned model, `store: false`, `maxRetries: 0`, timeout and abort signal to a Responses transport. Opt-in function definitions produce validated tool-call proposals without executing them. Response schemas use `text.format`; tool argument schemas use function parameters. The separate `OpenAICompatibleChatAdapter` maps these to the configured chat endpoint only after profile checks. Only explicit pre-stream 429 rejection is classified as safe fallback; connection/server errors are uncertain and stop. Completion requires `response.completed`; incomplete/failed/error events and silent stream termination fail. Stored output remains provisional until completion. This follows the [Responses streaming guide](https://developers.openai.com/api/docs/guides/streaming-responses) and the [official Node SDK retry options](https://github.com/openai/openai-node#retries). `store: false` is not a Zero Data Retention guarantee; data controls need separate review before any future live integration.

Future direct SDK wiring can inject `create: (request, options) => client.responses.create(request, options)` using an explicitly configured server-only SDK instance. This workstream intentionally installed no SDK, chose no live model, loaded no credentials, and made no provider call. All adapter verification uses an in-memory fake transport.

## Technology choice

| Option                              | Strength                                                                                         | Implication for this starter                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct official OpenAI SDK          | Provider-native typed Responses API and streaming events; explicit request-level retry controls. | Best first live adapter when authorized: small dependency and visible control flow. Keep all routing policy in this package.                                                                                                       |
| AI SDK with direct provider modules | Common provider interface, provider registry, aliases and middleware.                            | Useful when several providers justify normalization. It can wrap this adapter seam without changing the session contract.                                                                                                          |
| AI SDK + hosted AI Gateway          | Hosted provider/model routing, fallback and observability, with explicit provider constraints.   | Additional data recipient and potential implicit switching. A gateway adapter must constrain actual providers/models, disable hidden fallback/retries, and record the serving identity before claiming the same pinning guarantee. |
| LangGraph                           | Checkpointed graph state, thread continuity, interrupts and durable workflows.                   | Add when workflows justify a graph. Its persistence does not replace the router’s per-turn data gates or application-level idempotency for external effects.                                                                       |

These are separate layers: AI SDK normalizes model access, Gateway adds hosted routing, and LangGraph orchestrates workflows. The default stays dependency-free so the full application can run offline.

Sources checked 2026-12-16: [AI SDK provider management](https://ai-sdk.dev/docs/ai-sdk-core/provider-management), [AI Gateway routing options](https://ai-sdk.dev/providers/ai-sdk-providers/ai-gateway), [LangGraph persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence). Gateway’s provider `order` is a preference; `only` is the documented restriction. A future adapter must account for that distinction.

## Verification and limits

The package’s Node tests cover ranking/gates/budgets, atomic pin-before-call, serialized checkpoint replay, stable event IDs/cursor, changed-input rejection, known safe fallback, every streaming/effect barrier, cancellation, concurrent turn claims, persistence conflicts, incomplete streams, and fake OpenAI mapping. Explicit `DeterministicMockAdapter({scenario})` fixtures are `answer`, `missing-evidence`, `refuse`, and `escalate`. They test reproducible harness behavior, not model reasoning or domain accuracy.

The local CLI demo is this workstream’s user entry point. The repository now includes a server Postgres CAS journal, but this continuation did not rerun its database/HTTP/browser checks. Advanced server wire mapping, real SDK structural compatibility, live model quality/latency/billing and provider data handling remain unqualified. Live calls require a selected configured deployment/model and approved budget; none were made. Types and implementation live entirely in this owned package. No shared files, commits, remote repositories, deployments, or installations were created by this workstream.
