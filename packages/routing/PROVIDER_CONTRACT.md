# Multi-backend contract

The package supports a provider-neutral request, two transport-injected adapters and optional dependency-free fetch/SSE transports. Importing it never discovers a service, reads a credential, downloads a model, opens a port, or makes an inference request. The default catalog and policy are still mock-only. Neither a matching HTTP shape nor a `/v1/models` entry qualifies a backend.

## Configured HTTP transport

`createResponsesHttpTransport` and `createCompatibleChatHttpTransport` accept an explicit full endpoint, exact `allowedOrigin`, optional server-owned headers and optional injected `fetch`. They read no environment values. Constructing them performs no I/O; only `create` sends a request. HTTPS or loopback HTTP only; user info, query strings, fragments, unexpected origin/path and redirects are rejected. No retries or service discovery. Existing configured services can use these without installing an SDK. Endpoint/auth stay outside route metadata.

Requests propagate cancellation and a bounded timeout. SSE parsing handles incremental UTF-8, LF/CRLF, comments and compatible `[DONE]`; it bounds frames to 1 MiB and total stream bytes to 4 MiB, cancels readers on early exit and rejects malformed JSON or unterminated events. HTTP error bodies are never read/logged. The fake-fetch demo exercises this parser plus both adapters, routing, validation and replay end to end without opening a connection. Actual network/DNS/TLS/auth interoperability remains unqualified.

## Requests, model selection and capabilities

`TurnInput.messages[].content` retains string support and can also be an array of `{type:'text', text}` and `{type:'image', dataUrl, detail?}`. Only user messages can contain images. The whole message's server-owned `dataClass` covers every part. Images accept only public and synthetic classes. The [internal text policy](README.md#policy) requires string messages and an explicitly approved Responses backend. Images must be inline base64 PNG, JPEG or WebP with a matching signature; there are no remote URLs or file references to fetch. The backend must decode/validate the actual image. This package bounds sizes but does not perform a full image decode.

Package ceilings: 64 messages, 32 parts per message, 131,072 text characters, 4 images, 2 MB per image, output ceiling 1–8,192 tokens, 65,536 buffered output characters, 16 tools/calls, 16 KB response/tool schema each, depth 8 and 256 schema nodes. A backend profile can impose lower limits. Prompt/schema token estimates and the image planning allowance are estimates rather than model-tokenizer/context-window guarantees; the provider can still reject context exhaustion.

`select: {routeId}` requests one catalog route. It cannot bypass provider/network/data/quality/cost/capability gates. An exact selection has no automatic fallback outside that route. Without a selection the existing preference policy orders eligible candidates; every fallback has already passed the same gates and combined estimate.

Advanced routes declare `ModelRoute.backend: BackendProfile`; each real adapter exposes a matching `profile`. The profile pins protocol, deployment label, model IDs, capabilities and numeric limits. `toolCalling` separately declares supported `auto`, `none`, `required`, and `named` choices plus native strict argument-schema support. `imageDetails` separately declares supported detail settings, including `auto`. A model supporting tool calls need not support forcing a named tool. A vision endpoint need not accept `high` detail. These features are checked before any transport call.

The route's capability set and its backend profile must both cover the request. Backend profiles are server-owned configuration assertions, not measured quality or proof of compliance. Deployments must be independently qualified and re-versioned after changing model weights, adapters, templates, engines or decoding constraints. Use deployment/model digest labels for local models where possible. Do not put endpoint URLs, keys or secrets in persisted profiles.

## Distinct schemas

```ts
const summarySchema = {
  type: 'object' as const,
  properties: { summary: { type: 'string' as const, maxLength: 1000 } },
  required: ['summary'],
  additionalProperties: false as const,
};

const request = {
  turnId: 'synthetic-review',
  messages: [
    { role: 'user' as const, content: 'A synthetic fixture', dataClass: 'synthetic' as const },
  ],
  responseSchema: { name: 'summary', schema: summarySchema },
  tools: [{ name: 'lookup_evidence', parameters: summarySchema }],
  toolChoice: 'auto' as const,
};
```

`responseSchema` defines the assistant's final answer structure. `tools[].parameters` defines arguments for a function proposal; it does not authorize execution. Both may be present: a turn can end with either validated tool proposals or a validated final answer. JSON mode (`output:'json'`) only requests an object; it is not schema-constrained output. Some providers also require an explicit JSON instruction in the prompt for this legacy mode; no prompt is silently rewritten.

| Contract            | Responses wire                                                  | Compatible chat wire                                                            |
| ------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Final answer schema | `text.format = {type:'json_schema', name, schema, strict:true}` | `response_format = {type:'json_schema', json_schema:{name,schema,strict:true}}` |
| Function parameters | `tools:[{type:'function',name,parameters,strict?}]`             | `tools:[{type:'function',function:{name,parameters,strict?}}]`                  |
| Named tool choice   | `{type:'function',name}`                                        | `{type:'function',function:{name}}`                                             |
| Image content       | `input_image.image_url`                                         | `image_url.url`                                                                 |
| Output bound        | `max_output_tokens`                                             | `max_tokens`                                                                    |

Native tool `strict:true` is sent only when the profile explicitly declares it. Local argument validation always runs, including for non-strict backends. Native response-schema support is an explicit `json-schema` capability; unsupported schemas are rejected, never silently downgraded to prompting or JSON mode. The compatible chat adapter intentionally uses this bounded wire dialect; other token fields, vendor extensions, audio, files and stateful Responses require another tested adapter.

`OutputSchema` is a deliberately restricted JSON Schema subset, not a full validator. It accepts typed object/array/string/number/integer/boolean/null nodes, scalar enums, string length, numeric range and array length bounds. Every object is closed (`additionalProperties:false`) with every property required. Object roots only. `$ref`, pattern/format, optional properties, combinators and unknown keywords are rejected before inference. Nullable unions are not supported in this iteration. Never claim a business rule or factual evidence check is established by a successful shape check.

`assertSchema` validates the schema, and `validateSchemaValue` checks data without coercion, field stripping, repair or code execution. `validateResult` parses the complete raw response itself, even when an adapter supplies a supposedly parsed value. Tool calls must name a declared tool, have unique IDs, satisfy requested tool choice and match that tool's parameter schema. Invalid JSON, fields/types/bounds or tool arguments fail the turn. There is no automatic repair request or unbudgeted retry.

## Bind a durable planned model reservation

When a host has already reserved positive integer planning units for the complete invocation, declare a conservative `plannedAttemptUnits` on each eligible trusted `ModelRoute` and pass the reserved `plannedModelUnits` to `runRoutedTurn` or `planRoute`. The router verifies the sum over the exact ordered candidate list, including every allowed fallback, before creating a routing checkpoint or calling an adapter. Missing or invalid selected route units and an insufficient ceiling fail closed. The declared units and estimated dollar policy are independent constraints. A budget shortfall does not silently remove fallback candidates or change the selected route.

The optional plan `modelReservation` binds `reservedUnits` and `totalAttemptUnits`. The candidate route snapshots retain their per-attempt units. On replay, the router checks the supplied reservation against the stored pinned plan and never invokes a provider for an already completed turn. Unbudgeted routes and checkpoints retain the existing contract. Pass the ceiling from the host's durable reservation, never from caller text or model output. A budget failure after the host committed its reservation does not refund units.

Use a conservative host-defined unit contract that accounts for all permitted work per attempt, including input/output bounds and any provider behavior. The router verifies this declared plan and adapter call count. It does not establish provider tokenization, actual charges or invoice reconciliation. The host qualifies its provider limits and independent billing evidence separately.

## Outcomes, replay and failure

Existing event discriminants and checkpoint schema version remain unchanged. Normal v1 text turns retain their exact input fingerprints and `completed` payload. Advanced completion adds one of:

```ts
{ type: 'completed', result: { kind: 'structured', value: validatedObject } }
{ type: 'completed', result: { kind: 'tool-calls', calls: [{ id, name, arguments: jsonString }] } }
{ type: 'completed', result: { kind: 'refusal', reason: refusalText } }
```

These are terminal generation outcomes. A refusal is not a successful schema answer; tool proposals are not completed effects. `completed.result` must reach the manager and durable host result before any follow-on action. Text deltas are provisional until the terminal validation succeeds. Schemas, tools, choice, selected route, delegation and complete multimodal content bind the fingerprint. Changed requests cannot reuse a turn ID. Terminal results replay from the journal without an adapter or new inference call.

Responses requires `response.completed`, handles separate refusal events/final refusal items and rejects incomplete/failed/error events, hosted-tool output and silent EOF. Chat buffers fragmented tool arguments, requires one choice and a known finish reason, rejects length exhaustion/unknown reasons/silent EOF, and represents content filtering as refusal. Usage is optional and never invented; absence does not mean zero cost. Partial output, schema errors, refusal and limits do not trigger fallback. Only the existing explicit, safe pre-stream rejection boundary can switch a model; unknown connection/timeouts remain uncertain failures. Both adapters disable transport retries and pass cancellation/timeout options.

## Specialists and handoffs

`Specialist` supplies narrow instructions, allowed routes/data/tool names, output ceiling, result schema and handoff permission. `specialistInput` constructs a separate child turn using only explicit manager-selected user context plus the narrow task. It does not inherit full session history, parent tools or credentials. Context cannot inject system/assistant messages. The manager must establish actual authorization; prompt instructions and metadata are not a security sandbox.

`runSpecialist({...runOptions,managerId,request,specialist})` executes through the same policy, adapters and journal. Stable child IDs derive from manager/parent/delegation/specialist IDs. Its structured delivery remains owned by the authenticated manager: `result`, `tool-proposal`, `refused`, `failed` or `handoff-proposal`. It does not stream the child's text directly to the end user or execute a tool. Nested delegation is not exposed (depth is fixed to 1). The host must reserve/enforce aggregate parent/child budgets and tool permissions; the router's estimate is per child turn.

A handoff request yields only a proposal. `acceptHandoff(delivery, managerId)` makes a pure manager decision record; it does not transfer a session, persist acceptance, change permissions or start another workflow. Only a matching manager can accept a handoff proposal. The host owns authenticated acceptance, review, idempotency, persistence and actual session transfer. Use the child turn ID to find pinned route/model/result provenance.

## Qualification

Synthetic transports test routing contracts. Qualify each actual provider, model, deployment, limits and data handling independently before use.
