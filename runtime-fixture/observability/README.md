# Optional local observability slice

Runnable synthetic OTLP telemetry, independent of the teaching app and Temporal runtime. This directory owns its entire configuration and test surface. No shared package manifest, fixture worker, API, runtime Compose file or ADR is changed by this slice.

Topology: Node projection ingress → OpenTelemetry Collector → Prometheus metrics / Tempo traces → Grafana. The producer hook emits OTLP JSON using Node built-ins; it is **not an OTel SDK or auto-instrumentation package**. Collector receives real OTLP, and the smoke test queries actual backend observations. This is a standalone telemetry proof; the current runner is not instrumented by these files.

## Run and inspect

From the repository root, Docker Desktop/Compose running:

```sh
docker compose -f runtime-fixture/observability/compose.yaml --profile observability up -d
node --test runtime-fixture/observability/test/*.test.mjs
node runtime-fixture/observability/verify.mjs
```

All five images are pinned by locally inspected repository digest, including the already-cached Node 22.23.4 and Prometheus 3.16.0 images. Collector 0.167.0, Tempo 3.1.2 and Grafana 13.4.0 were pulled from their public image repositories. After images are cached, `up -d --pull never` uses only those local images. No npm install or provider/SDK account is needed. Unit tests work independently of Docker; the full smoke test requires the existing synthetic demo/runtime to be running so it can check preservation.

| Surface                       | Local address                                     |
| ----------------------------- | ------------------------------------------------- |
| Grafana provisioned dashboard | http://127.0.0.1:24300/d/isnt-fixture             |
| Prometheus                    | http://127.0.0.1:24390                            |
| Tempo query/readiness         | http://127.0.0.1:24320/ready                      |
| Projection ingress health     | http://127.0.0.1:24318/health                     |
| Projection request counters   | http://127.0.0.1:24318/metrics                    |
| Projected OTLP HTTP           | `http://127.0.0.1:24318/v1/traces`, `/v1/metrics` |

The Collector's raw OTLP and metric endpoints are **not** published to the host. Only ingress, dashboards and query endpoints publish ports, all on `127.0.0.1`. Project name `isnt-observability-fixture` owns separate networks; it neither joins nor changes the demo/runtime networks. Services run as non-root with read-only root filesystems, dropped capabilities, memory/CPU/PID limits and bounded container logs. Storage is bounded **tmpfs**, not durable volumes: restarting storage containers loses their observations. Prometheus retains at most 6h/96MB of samples; Tempo's trace-retention setting is 1h, additionally bounded by its 128MiB tmpfs. This is a smoke-test stack, not a durable audit or production telemetry service.

Grafana has anonymous Viewer access and no initial admin account; all examples/data are public synthetic fixtures. Usage reporting, update checks and plugin preinstallation are disabled. No alert receivers, cloud exporter, provider integration or credentials are configured. The internal network carries telemetry, while an additional access bridge supplies host ports; that bridge is **not an enforced outbound allowlist**. Do not use this profile with private data or expose its unauthenticated endpoints outside loopback.

Stop only this stack:

```sh
docker compose -f runtime-fixture/observability/compose.yaml --profile observability down
```

## Projection and rejection controls

The ingress accepts only uncompressed `application/json` on `/v1/traces` and `/v1/metrics`, with a 64KiB body limit, five-second request timeout, 32-connection ceiling and two-second Collector timeout. It reconstructs approved OTLP fields from scratch **before** forwarding, so raw content never enters Collector export queues or storage. It does not log request bodies or rejected values. `/health` exposes only accepted/rejected/upstream-failure counts and synthetic mode. A rejected payload gets a fixed error; Collector outage returns a fixed 503.

The separate `projection_ingress` scrape job exposes exactly three `isnt_projection_requests_total` series, labeled by the fixed result values `accepted`, `rejected`, and `upstream_failed`. These process-local counters reset when ingress restarts. No run or tenant identifiers are included.

The [projection alert rules](projection-alerts.yaml) use those counters and scrape health to report upstream request failures over one minute, scrape failure sustained for two minutes, and absent or incomplete projection metrics sustained for two minutes. The synthetic hosted qualification validates the pinned configuration and rule fixtures, then checks actual Prometheus rule states during an owned Collector interruption and an owned ingress interruption and their recovery. The no-data rule has deterministic Promtool fixtures. Neither the counters nor these warning rules measure authoritative durable run outcomes or establish application SLOs. Alert notification routing and production incident ownership require installation-specific configuration.

Allowed catalog:

- Resource: constant `service.name=isnt-observability-fixture`; scope: constant `isnt.fixture.telemetry`, version `1`.
- Operations: `fixture_read`, `fixture_write`, `review_wait`; outcomes: `succeeded`, `failed`, `refused`. Unknown or duplicate operation/outcome attributes are rejected.
- Metrics: cumulative monotonic `isnt.fixture.events` counter and cumulative `isnt.fixture.duration` histogram in seconds, with fixed explicit buckets. Numeric ranges, timestamps, shape, counts and bucket totals are validated. Up to nine datapoints/metric and 64 spans/request are allowed.
- Trace correlation uses validated native 32/16-hex trace/span IDs and optional parent span ID. IDs are never metric attributes. Span names/status are derived from the fixed operation/outcome; duration is bounded at 120s.

All other resource/scope/datapoint/span properties are dropped, including customer IDs, prompt/tool content, descriptions, input units, arbitrary names, schema URLs, status messages, tracestate, events, links and exemplars. Application code must still pass only approved metadata: a valid-looking trace ID could itself encode private information, and timing/correlation remain operational data. Unknown metric names or dynamic enum values are rejected rather than turned into new labels. There is no content-capture opt-in. Unsupported logs are refused. Malformed JSON is refused before Collector ingestion.

Collector adds a second attribute allowlist, strict filter/transform error propagation, memory limiter and bounded asynchronous export queue/retries. Prometheus limits scrape samples and label sizes/counts. With this fixed catalog, application label combinations are bounded; the smoke test verifies 1,000 unique session attributes do not add series. These protections do not establish production multi-tenant quotas, authentication, durable telemetry delivery, system-wide admission control or security certification. A trusted process on this stack's private network could bypass ingress; no untrusted producer should join it.

## Minimal hook for central integration

```js
import { createFixtureTelemetry } from './observability/hook.mjs';

// Disabled by default. Enable explicitly in a synthetic Activity/API host.
const telemetry = createFixtureTelemetry({ enabled: true });
const span = telemetry.start({ operation: 'fixture_read' });
try {
  await syntheticRead();
  span.end({ outcome: 'succeeded' });
} catch (error) {
  span.end({ outcome: 'failed' });
  throw error;
} finally {
  const result = await telemetry.flush();
  // Report result.dropped / result.failedExports through host operational health.
  // A telemetry failure never retries syntheticRead or changes its business result.
}
```

For the scoped worker, enable export explicitly with `RUNTIME_TELEMETRY_ENABLED=true`, `RUNTIME_TELEMETRY_ENDPOINT=http://127.0.0.1:<port>` and `RUNTIME_TELEMETRY_DIAGNOSTICS_DIR` pointing to an existing, owned 0700 directory. Each exporter instance writes a unique 0600 JSON diagnostic file there. The legacy single-worker Docker fixture retains its ingress endpoint and existing diagnostic filename when the additional settings are absent. Scoped mode requires the private directory and explicit numeric loopback origin. Configuration and transport errors do not repeat or fail the business effect. The exporter uses a bounded activity mailbox and hook buffer, counts cumulative failure and drop totals once, refuses redirects and attempts a bounded final flush when the worker drains. Partial batch export is recorded as a failure. If the diagnostic snapshot cannot be written or atomically replaced, the runtime emits a fixed `runtime_telemetry_diagnostics_unavailable` event once per outage. A successful replacement emits `runtime_telemetry_diagnostics_recovered`. During an outage a previously written file can be stale, including after shutdown; use the warning as the authority for diagnostic availability. Neither event contains paths, exception text or activity content, and neither changes business or network-export outcomes.

The native telemetry regression starts a private loopback HTTP receiver, injects an export failure, confirms that counters remain stable during idle flushes, restores the receiver, checks metadata-only payload and final drain. This exercises the actual exporter thread and OTLP HTTP shape. A second real-thread check removes the owned diagnostic directory from its configured path, restores it, then blocks the atomic rename at the owned target. It checks one warning per outage, recovery notification, unchanged work values and errors, and bounded shutdown while diagnostics remain unavailable. Collector/Prometheus/Tempo query and retention qualification remain separate.

Interface: `start({operation, traceId?, parentSpanId?}) → {traceId, spanId, end({outcome?})}`; `flush() → Promise<{exported,dropped,failedExports}>`. `end` measures elapsed time using a monotonic clock and is idempotent. Trace IDs/parent IDs should come from trusted host trace context. No run ID, tenant, prompt, tool argument/result or customer object belongs in this interface. The shown host endpoint is the fixed loopback address above. A container explicitly attached to this stack's private network can use `endpoint:'http://ingress:4318'`; the runtime fixture is not attached automatically. Central must bundle `hook.mjs` and `projection.mjs` and choose network attachment separately. This slice makes neither change.

Use one emitter per process, not one per event: metric state is cumulative per emitter lifetime. Flush between activity batches or at most every 64 completed spans. Export queue is bounded at 64 spans; overflows and failed export batches are counted locally and dropped, with no action retry. A trace can reach Tempo even if the subsequent metric request fails, so `exported:0` is not proof of zero backend data. This hook has no retry queue, durable spool, multi-process aggregation, backpressure SLO, SDK context manager or process-shutdown lifecycle. It is the smallest verified host integration seam. It must run outside deterministic Temporal workflow code; Activities/API and trusted execution boundaries own timing/randomness/network export. Full runtime instrumentation, workflow-attempt correlation, metrics reconciliation, application-specific SLO thresholds and live GenAI semantics remain central implementation work.

## Authoritative scoped operations snapshot

A trusted host with an already-verified scoped executor Store can call `readScopedOperationalSnapshot(store)` from `shared-dist/src/database-boundary.js`. The dispatcher exposes an optional fourth argument to `runDispatcherProcess(factory, env, deployment, onOperationalSnapshot)` for a synchronous, nonblocking host sink. Sampling begins after dispatcher readiness, repeats at most every 30 seconds with a single outstanding read, and drains that bounded read before closing the Store. No sink is configured by default. Do not use an async sink or perform network waits inside the callback.

The read-only aggregate query uses a single PostgreSQL observation time and MVCC snapshot. Available observations contain active durable run counts by admitted, processing, awaiting review and approved status, approved unconfirmed/due recovery counts, terminal unknown external result counts, effect ledger dispatching/unknown counts, and outbox pending/ready-start/ready-command/delayed counts. Oldest-ready age is milliseconds since the oldest currently eligible `next_attempt_at`, not time since original admission, workflow scheduler latency or an effect retry permission. Counts can overlap across categories: an approved run and its dispatching effect describe different durable records. A dispatching record alone does not prove an ambiguous completion.

Each source examines at most 1,001 matching rows, with a 750ms server query and a 250ms lock budget, in addition to the existing Store connection/transport timeouts. A capped result identifies sources with more than 1,000 qualifying rows and withholds partial aggregates. A database failure or incompatible live executor policy returns `{ status: 'unavailable' }`, never zero counts. Tenant, identity authority, fixture and unverified Stores cannot invoke the snapshot. No IDs, payloads, tenant labels or new grants are involved.

This snapshot is separate from process telemetry and the fixture ingress counters. It is a host-only API, with no new HTTP endpoint or automatic exporter. The installation must choose an authorized sink, scrape, alerts, monitoring availability and data retention. Counts are point-in-time, not a proof of workflow health, alert delivery or a live-Temporal queue drain.

## Verification

Run `node runtime-fixture/observability/verify.mjs` against the disposable local observability stack to check its synthetic telemetry path.
