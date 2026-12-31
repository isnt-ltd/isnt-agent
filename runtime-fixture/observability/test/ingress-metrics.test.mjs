import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createProjectionIngress } from '../ingress.mjs';
import { projectionCanary, canary } from '../projection-canary.mjs';

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    assert.equal(server.listening, false);
    assert.equal(server.address(), null);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}
async function assertCounters(origin, expected) {
  const response = await fetch(origin + '/metrics');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  const text = await response.text();
  assert.deepEqual(text.split('\n'), [
    '# HELP isnt_projection_requests_total OTLP projection requests by bounded result.',
    '# TYPE isnt_projection_requests_total counter',
    'isnt_projection_requests_total{result="accepted"} ' + expected.accepted,
    'isnt_projection_requests_total{result="rejected"} ' + expected.rejected,
    'isnt_projection_requests_total{result="upstream_failed"} ' + expected.upstreamFailed,
    '',
  ]);
  assert(!text.includes(canary));
  assert.deepEqual(await (await fetch(origin + '/health')).json(), {
    mode: 'synthetic',
    ...expected,
  });
}

test('projection ingress exports exactly three fixed request counters, preserving health and redaction', async (t) => {
  let upstreamMode = 'ok';
  let forwarded = 0;
  const received = [];
  const stub = createServer(async (req, res) => {
    forwarded++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    if (upstreamMode === 'failed') {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: canary }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (upstreamMode === 'partial')
      return res.end(
        JSON.stringify({ partialSuccess: { rejectedSpans: '1', errorMessage: canary } }),
      );
    res.end('{}');
  });
  const stubOrigin = await listen(stub, t);
  const ingress = createProjectionIngress({
    forward: (path, init) => {
      assert.equal(init.redirect, 'error');
      return fetch(stubOrigin + path, init);
    },
  });
  assert.equal(ingress.requestTimeout, 5000);
  assert.equal(ingress.headersTimeout, 5000);
  assert.equal(ingress.maxConnections, 32);
  const origin = await listen(ingress, t);
  const fixture = projectionCanary();
  const post = (path, body, headers = { 'content-type': 'application/json' }) =>
    fetch(origin + path, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  await assertCounters(origin, { accepted: 0, rejected: 0, upstreamFailed: 0 });
  // Reads do not increment counters; unsupported routes are not OTLP requests.
  assert.equal((await fetch(origin + '/metrics?dynamic=' + canary)).status, 404);
  assert.equal((await post('/v1/logs', { payload: canary })).status, 404);
  await assertCounters(origin, { accepted: 0, rejected: 0, upstreamFailed: 0 });
  assert.equal(forwarded, 0);
  assert.equal((await post('/v1/traces', fixture.trace)).status, 200);
  assert.equal((await post('/v1/metrics', fixture.metric('private-' + canary, 1))).status, 200);
  await assertCounters(origin, { accepted: 2, rejected: 0, upstreamFailed: 0 });
  assert.equal(forwarded, 2);
  assert(!JSON.stringify(received).includes(canary));
  // Invalid payloads and unsupported encodings must never reach the Collector.
  const invalid = fixture.metric('private-' + canary, 2);
  invalid.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints[0].attributes[0].value.stringValue =
    canary;
  const malformed = await post('/v1/metrics', invalid);
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'invalid_fixture_telemetry' });
  assert.equal((await post('/v1/traces', 'invalid ' + canary)).status, 400);
  assert.equal(
    (
      await post('/v1/traces', fixture.trace, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      })
    ).status,
    415,
  );
  await assertCounters(origin, { accepted: 2, rejected: 3, upstreamFailed: 0 });
  assert.equal(forwarded, 2);
  upstreamMode = 'failed';
  const failed = await post('/v1/traces', fixture.trace);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'telemetry_unavailable' });
  upstreamMode = 'partial';
  const partial = await post('/v1/traces', fixture.trace);
  assert.equal(partial.status, 503);
  assert.deepEqual(await partial.json(), { error: 'telemetry_unavailable' });
  await assertCounters(origin, { accepted: 2, rejected: 3, upstreamFailed: 2 });
  assert.equal(forwarded, 4);
  upstreamMode = 'ok';
  assert.equal((await post('/v1/metrics', fixture.metric('private-' + canary, 3))).status, 200);
  await assertCounters(origin, { accepted: 3, rejected: 3, upstreamFailed: 2 });
  assert.equal(forwarded, 5);
  assert(!JSON.stringify(received).includes(canary));
  const freshIngress = await listen(
    createProjectionIngress({
      forward: () => {
        throw new Error('unexpected upstream');
      },
    }),
    t,
  );
  await assertCounters(freshIngress, { accepted: 0, rejected: 0, upstreamFailed: 0 });
});
