import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFixtureTelemetry } from './hook.mjs';
import { canary, projectionCanary } from './projection-canary.mjs';
const base = fileURLToPath(new URL('.', import.meta.url));
const ingress = 'http://127.0.0.1:24318',
  prom = 'http://127.0.0.1:24390',
  tempo = 'http://127.0.0.1:24320',
  grafana = 'http://127.0.0.1:24300';
const report = {
  schemaVersion: 1,
  mode: 'standalone-synthetic-otlp',
  runnerInstrumentation: false,
  providerCalls: 0,
  createdAt: new Date().toISOString(),
  passed: false,
  checks: [],
};
const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 4000000 });
const compose = ['compose', '-f', `${base}compose.yaml`, '--profile', 'observability'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function read(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
  assert(r.ok, `HTTP ${r.status}: ${new URL(url).pathname}`);
  return r.json();
}
async function eventually(fn) {
  const until = Date.now() + 30000;
  let last;
  while (Date.now() < until) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(400);
    }
  }
  throw last;
}
const query = async (expr) =>
  (await read(`${prom}/api/v1/query?query=${encodeURIComponent(expr)}`)).data.result;
const metric = async (expr) => {
  const r = await query(expr);
  assert.equal(r.length, 1);
  return Number(r[0].value[1]);
};
async function post(signal, body) {
  return fetch(`${ingress}/v1/${signal}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
}
function protectedContainers() {
  const ids = docker(['ps', '-aq', '--filter', 'label=com.docker.compose.project=isnt-agent'])
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .concat(
      docker(['ps', '-aq', '--filter', 'label=com.docker.compose.project=isnt-runtime-fixture'])
        .trim()
        .split(/\s+/)
        .filter(Boolean),
    );
  assert(ids.length >= 8, 'Expected existing demo and runtime containers');
  return JSON.parse(docker(['inspect', ...ids]))
    .map((c) => ({ name: c.Name, id: c.Id, started: c.State.StartedAt, restarts: c.RestartCount }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
function check(name) {
  report.checks.push(name);
}
const preserved = protectedContainers();
try {
  for (const url of [
    ingress + '/health',
    prom + '/-/ready',
    tempo + '/ready',
    grafana + '/api/health',
    'http://127.0.0.1:8088/',
    'http://127.0.0.1:8091/health',
    'http://127.0.0.1:8092/health',
  ])
    await eventually(async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      assert.equal(r.status, 200);
    });
  check('separate-stack-ready-and-existing-apps-reachable');
  const ids = docker([...compose, 'ps', '-q'])
    .trim()
    .split(/\s+/);
  const containers = JSON.parse(docker(['inspect', ...ids]));
  assert.equal(containers.length, 5);
  for (const c of containers) {
    assert(c.Config.Image.includes('@sha256:'));
    for (const bindings of Object.values(c.HostConfig.PortBindings ?? {}))
      for (const b of bindings) assert.equal(b.HostIp, '127.0.0.1');
    assert.equal(c.HostConfig.ReadonlyRootfs, true);
  }
  report.images = containers.map((c) => ({
    service: c.Config.Labels['com.docker.compose.service'],
    image: c.Config.Image,
  }));
  check('all-images-digest-pinned-and-all-published-ports-loopback');
  const noOp = createFixtureTelemetry();
  noOp.start({ operation: 'fixture_read' }).end();
  assert.equal((await noOp.flush()).exported, 0);
  check('default-hook-disabled');
  const t = createFixtureTelemetry({ enabled: true }),
    root = t.start({ operation: 'fixture_read' }),
    child = t.start({
      operation: 'fixture_write',
      traceId: root.traceId,
      parentSpanId: root.spanId,
    });
  await sleep(8);
  child.end();
  root.end();
  assert.equal(root.end(), false);
  assert.deepEqual(await t.flush(), { exported: 2, dropped: 0, failedExports: 0 });
  const trace = await eventually(async () => {
    const r = await read(`${tempo}/api/traces/${root.traceId}`);
    assert(JSON.stringify(r).includes('isnt.fixture.fixture_write'));
    return r;
  });
  const spans = trace.batches.flatMap((b) => b.scopeSpans.flatMap((s) => s.spans));
  assert.equal(spans.length, 2);
  const childSpan = spans.find((s) => s.name.endsWith('fixture_write'));
  assert.equal(Buffer.from(childSpan.parentSpanId, 'base64').toString('hex'), root.spanId);
  assert(spans.every((s) => BigInt(s.endTimeUnixNano) > BigInt(s.startTimeUnixNano)));
  report.trace = {
    traceId: root.traceId,
    spans: spans.length,
    durationsSeconds: spans.map(
      (s) => Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e9,
    ),
  };
  await eventually(async () => assert.equal(await metric('sum(isnt_fixture_events_total)'), 2));
  assert.equal(await metric('sum(isnt_fixture_duration_seconds_count)'), 2);
  report.measuredDurationSeconds = await metric('sum(isnt_fixture_duration_seconds_sum)');
  assert(report.measuredDurationSeconds > 0);
  check('queried-tempo-parent-child-trace-and-prometheus-counter-duration-histogram');
  const beforeSeries = await metric('count(isnt_fixture_events_total)');
  const { traceId, trace: raw, metric: canaryMetric } = projectionCanary('fixture_read');
  assert.equal((await post('traces', raw)).status, 200);
  const projected = await eventually(() => read(`${tempo}/api/traces/${traceId}`));
  assert(!JSON.stringify(projected).includes(canary));
  check('raw-synthetic-content-schema-scope-events-links-status-removed-before-backend');
  const beforeRejected = (await read(ingress + '/health')).rejected;
  const makeMetric = (session) => canaryMetric(session, 1000);
  for (let n = 0; n < 1000; n++)
    assert.equal((await post('metrics', makeMetric(`synthetic-session-${n}`))).status, 200);
  await eventually(async () => assert.equal(await metric('sum(isnt_fixture_events_total)'), 1001));
  const afterSeries = await metric('count(isnt_fixture_events_total)');
  assert.equal(afterSeries, beforeSeries);
  const series = await query('{job="fixture"}');
  assert(!JSON.stringify(series).includes(canary));
  for (const s of series)
    assert(
      !Object.keys(s.metric).some((k) =>
        /session|tenant|trace_id|run_id|prompt|tool_output/.test(k),
      ),
    );
  report.cardinality = {
    uniqueSyntheticSessions: 1000,
    beforeSeries,
    afterSeries,
    allFixtureSeries: series.length,
  };
  assert(series.length < 256);
  check('1000-unique-session-labels-do-not-create-series-or-export-content');
  const invalid = makeMetric('irrelevant');
  invalid.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints[0].attributes[0].value.stringValue =
    canary;
  assert.equal((await post('metrics', invalid)).status, 400);
  const unknown = makeMetric('irrelevant');
  unknown.resourceMetrics[0].scopeMetrics[0].metrics[0].name = 'not.allowed';
  assert.equal((await post('metrics', unknown)).status, 400);
  assert.equal((await fetch(ingress + '/v1/logs', { method: 'POST' })).status, 404);
  assert.equal(
    (
      await fetch(ingress + '/v1/metrics', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
    ).status,
    400,
  );
  assert.equal((await read(ingress + '/health')).rejected, beforeRejected + 3);
  check('dynamic-operation-unknown-metric-malformed-json-and-logs-rejected');
  const dashboard = await read(grafana + '/api/dashboards/uid/isnt-fixture');
  assert.equal(dashboard.dashboard.uid, 'isnt-fixture');
  const sources = await read(grafana + '/api/datasources');
  assert.equal(sources.length, 2);
  check('grafana-dashboard-and-both-datasources-provisioned');
  const logs = docker([...compose, 'logs', '--no-color', '--no-log-prefix']);
  assert(!logs.includes(canary));
  check('synthetic-canary-absent-from-stack-logs');
  assert.deepEqual(protectedContainers(), preserved);
  check('demo-and-runtime-container-ids-start-times-and-restarts-unchanged');
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
}
await mkdir(new URL('./evidence/', import.meta.url), { recursive: true });
await writeFile(
  new URL('./evidence/latest.json', import.meta.url),
  JSON.stringify(report, null, 2) + '\n',
);
console.log(JSON.stringify(report, null, 2));
