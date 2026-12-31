# Telemetry integration

`@isnt/telemetry` has no runtime dependencies. Install the repository dependencies to run its TypeScript checks.

```ts
import { createTelemetry } from '@isnt/telemetry';
import { createLocalJsonlSink } from '@isnt/telemetry/node';

const sink = createLocalJsonlSink({ path: './data/telemetry.jsonl' });
const telemetry = createTelemetry({
  sink,
  labels: { route: ['local'], model: ['synthetic-model'] },
});
const trace = telemetry.startTrace({ sessionId, runId: turnId }); // random UUIDs only
const root = trace.startSpan({ kind: 'agent', labels: { route: 'local' } });
const model = trace.startSpan({
  kind: 'model',
  parentSpanId: root.spanId,
  labels: { model: 'synthetic-model' },
});
model.end({ status: 'ok', metrics: { firstTokenMs: 4 }, usage: { outputTokens: 10 } });
root.end({ status: 'ok' });
telemetry.flush();
sink.close(); // at process shutdown
```

A fully offline no-op is `createTelemetry()` (no env activation, SDKs, or network code). Local sink is opt-in and requires a private regular file (0600); creates private directories (0700), refuses final symlinks and incomplete final JSONL lines without truncating data. Please ignore `data/` at root and mount persistent local storage in Docker if selecting this sink. One writer per file. Each start/end uses synchronous fsync, deliberately trading throughput for acknowledged local durability; filesystem failures throw fixed `TelemetryError` codes. Choose how the server handles an unavailable sink explicitly.

`kind`: `agent | model | tool | retrieval | review | evaluation | storage | stream`.

`status`: `ok | error | cancelled | refused | escalated`.

`errorCode`: `timeout | rate_limit | invalid_output | missing_evidence | policy_refusal | cancelled | internal | storage_failure`.

`usage`: optional numeric `inputTokens`, `cachedInputTokens`, `outputTokens`, `costUsd`. Omit unknown; do not invent zeros or pricing. Cached tokens are a subset of input.

`metrics`: optional `firstTokenMs`, `queueMs`, `reviewWaitMs`, `retryCount`, `eventCount`, `evidenceCount`, `missingEvidenceCount`, `evaluationScore` (0..1). Measure waits and stream durations in their own spans. Record each retry as a separate model/tool span; end one agent root per turn. No metric count is inferred from prompt text.

`labels`: optional `route`, `model`, `tool`, `evaluator` values must be static aliases declared in `createTelemetry({labels})`. Never derive them from request text, client names, errors, URLs, document IDs or tool arguments. Session/turn IDs are local UUID correlation only.

Each span starts synchronously with `span.started`, ends with `span.ended`, and `end` is idempotent after successful persistence. Failed end writes retain the same immutable record/ID for retry; failed fsync may have already appended, so deduplicate by recordId/spanId when replaying. Do not retry the underlying business action based on telemetry errors. Persist review idempotency and run outcomes in Postgres; this module is telemetry, not a workflow checkpoint.

No capture API for content, prompts, output text, images, documents, tool args/results, arbitrary metadata, user identity, exception text/stacks or secrets. Reconstructs the allowed schema again at the file/export boundary. `exportRedacted(records,{enabled:true,send})` is a separate explicit opt-in adapter entry point; removes session/run IDs and all aliases, with no vendor transport installed.

Verification: `npm test -w @isnt/telemetry` tests the public package and Node subpath, writing/reading private synthetic JSONL, append/restart, idempotency, privacy projection, disabled export, numeric validation and summaries. `npm run typecheck -w @isnt/telemetry` after root installation. See README for comparison and limits.
