# @isnt/telemetry

A small typed trace boundary for Isn't Agent. Default is a no-op. Opt into a private local JSONL file for metadata-only traces; no vendor SDK, credential, background exporter, provider call, automatic instrumentation, or network transport is included.

## Recommendation and tool comparison

Start with the local trace contract and deterministic eval harness. Persist every accepted start/end without sampling, keep data on the local Docker volume, and make storage failures visible. Add an OpenTelemetry adapter only when a backend is needed; evaluate Langfuse and LangSmith as observability/eval destinations independently of the runtime choice.

| Choice        | Role                                                                                                        | Fit for this starter                                                                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LangChain     | Model/tool abstractions and agent loops; its agents use LangGraph.                                          | Optional runtime dependency when integrations save enough work. It is not the counterpart to Langfuse.                                                                          |
| LangGraph     | Stateful orchestration: durable execution, streaming, checkpoints, interrupts and human review.             | Consider when branching/resume needs outgrow the explicit small server loop. It does not require LangChain.                                                                     |
| Langfuse      | LLM observability and evaluation: traces, scores, datasets and experiments. Can run on your infrastructure. | A candidate for a later local trace/eval UI. Docker self-hosting also brings Postgres, Redis/Valkey, ClickHouse and blob storage; too much to require for the first local boot. |
| LangSmith     | Framework-independent observability/evaluation, with runtime integrations.                                  | The direct observability comparison to Langfuse. Assess operating/licensing requirements before choosing a self-hosted setup.                                                   |
| OpenTelemetry | Vendor-neutral instrumentation and export APIs, traces and metrics.                                         | A future interop boundary, not an eval UI or workflow runtime. Keep the application independent of a particular SDK/exporter.                                                   |

The runtime roles and separation from LangSmith follow the [LangGraph overview](https://docs.langchain.com/oss/javascript/langgraph/overview). LangSmith describes framework-independent tracing and evaluation in its [observability documentation](https://docs.langchain.com/langsmith/observability). Langfuse documents its [self-hosted architecture](https://langfuse.com/self-hosting) and [experiment evaluation](https://langfuse.com/docs/evaluation/get-started/evaluate-experiments). OpenTelemetry explains its [JavaScript instrumentation boundary](https://opentelemetry.io/docs/languages/js/instrumentation/). These are current primary documentation references reviewed during implementation; no vendor was installed or connected.

## Use

See [INTEGRATION.md](./INTEGRATION.md) for integration and the complete field list. A no-op requires no setup:

```ts
import { createTelemetry } from '@isnt/telemetry';

const telemetry = createTelemetry();
const span = telemetry.startTrace().startSpan({ kind: 'agent' });
span.end({ status: 'escalated', errorCode: 'missing_evidence' });
```

Opt into local recording explicitly:

```ts
import { createTelemetry } from '@isnt/telemetry';
import { createLocalJsonlSink } from '@isnt/telemetry/node';

const sink = createLocalJsonlSink({ path: './data/telemetry.jsonl' });
const telemetry = createTelemetry({
  sink,
  labels: { route: ['local'], model: ['synthetic-model'] },
});
const trace = telemetry.startTrace();
const agent = trace.startSpan({ kind: 'agent', labels: { route: 'local' } });
const model = trace.startSpan({
  kind: 'model',
  parentSpanId: agent.spanId,
  labels: { model: 'synthetic-model' },
});
model.end({ status: 'ok', usage: { inputTokens: 10, outputTokens: 5 } });
agent.end({ status: 'ok' });
telemetry.flush();
sink.close();
```

The Node subpath stays out of browser bundles. The package exports TypeScript for the local Node >=22.18/tsx toolchain. Workspace dependencies provide the compiler and Node types; the package has no independent install step.

## Data boundary

There is no capture API for prompts, response text, documents, images, credentials, tool arguments/results, arbitrary metadata, identity, exception messages or stacks. Runtime inputs are projected onto a fixed schema again before file writes/export; unknown fields are discarded. Invalid enums, IDs and numeric values produce fixed error codes without echoing the input. This implementation uses small explicit validators to avoid adding a runtime validation dependency.

Session/run correlation accepts random UUIDs only. Trace/span/record IDs are generated UUIDs. Labels are bounded static aliases (`route`, `model`, `tool`, `evaluator`) declared by application configuration, then snapshotted. **The application must never populate the alias catalog from request/client data or secrets.** Syntax validation cannot determine whether an apparently valid alias is private. This metadata is still local operational data: UUIDs and timing can correlate activity. Do not treat it as anonymous data or put it in source control.

The OpenTelemetry GenAI specification defaults content capture off and gates prompts, messages, tool arguments/results and retrieval/memory content behind opt-in ([GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/README.md)). This starter has a stricter content boundary: no content opt-in exists. Langfuse likewise recommends [masking before export](https://langfuse.com/docs/observability/features/masking). Do not add automatic framework instrumentation around this boundary without checking what it captures.

## Meaningful metrics

Emit one agent root per turn. Child spans identify model attempts, tools, retrieval, review waits, storage and streaming. Emit each retry as a separate attempt. Status distinguishes success, error, cancellation, refusal and escalation. Use fixed error codes such as `missing_evidence`, never the original exception text.

Measure monotonic elapsed time; wall time only locates the event. Optional metrics include first-token time, queue/review wait, retries, stream event count, evidence/missing-evidence counts and a normalized eval score. Start records without end records reveal interruption; they are not automatically counted as failures or successes. Persist repeatable eval cases/results and idempotent review decisions in their proper stores; telemetry is not workflow persistence.

Provider usage is optional: input/cached/output tokens and supplied USD cost. Unknown is omitted; measured zero remains zero. Cached tokens are a subset of input, so do not add them twice. Never estimate costs without an explicit versioned price source. Refusals are not necessarily provider errors. Keep quality/refusal/escalation rates separate from availability; keep review wait separate from model latency.

`summarizeSpans(records, kind)` reports exact nearest-rank p50/p95 duration, completion/status counts, measured usage totals and the number of spans reporting each usage field. It deduplicates completed spans by trace/span ID. Summarize separately by kind; adding agent and model costs can double-count values if callers attach the same usage to both. For large datasets use a bounded local aggregation/query tool rather than loading the whole file.

## Durability and operation

The JSONL sink uses one writer per file, append-only synchronous writes and `fsync` before returning. Files are 0600; new directories are 0700. Final symlinks, permissive existing files and incomplete final JSONL lines are rejected without truncation. Preserve/reconcile an incomplete file and select a fresh path before resuming. There is no sampling, silent buffer drop or background queue. Each accepted event is written, with storage errors surfaced as `TelemetryError`. This deliberately favors inspectability and explicit failure over throughput. The embedding server must choose whether a telemetry failure prevents a new run or marks telemetry degraded; do not hide failures and call the result lossless.

End calls are idempotent after successful persistence. A failed end write retains the original immutable record/ID for retry. An I/O failure can occur after bytes were appended, so a retry may duplicate a record; deduplicate by record ID or trace/span ID. Do not repeat a tool/business action in response to a telemetry write error. There is no cross-process lock, transactional coupling to Postgres, crash recovery of workflow state, automatic rotation/retention, tamper-proof audit log, or hardware-level durability guarantee. File-system/hardware behavior still applies to sudden power loss. Keep a persistent local volume, one writer, and an explicit disk-space/rotation policy before using long-running workloads.

The redacted export adapter is a separate `exportRedacted(records, { enabled: true, send })` call. It reconstructs approved fields, removes local session/run IDs and all labels, and passes an immutable batch to an injected adapter. Disabled export does nothing. There is no endpoint or transport. Generated trace/span IDs and timing remain to relate spans; redaction is not anonymization. An eventual OpenTelemetry adapter must deliberately map IDs to W3C trace/span widths, maintain parent relationships and pin the evolving GenAI conventions; these records are not claimed to be OTLP.

## Verification

```sh
npm test -w @isnt/telemetry
npm run typecheck -w @isnt/telemetry
```

Tests import the public package and Node subpath. They exercise a synthetic trace tree, private file creation/readback, append/reopen, refused/escalated outcomes, no-op behavior, idempotent ending, missing usage, exact summaries, invalid numbers/IDs, injected content stripping, file/symlink protections, synchronous failure propagation, and explicit redacted export. No real client data or provider calls are used. Docker/full-server integration and a live vendor export are outside this package's standalone verification.
