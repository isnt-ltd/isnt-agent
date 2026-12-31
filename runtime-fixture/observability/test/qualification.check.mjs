import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { createFixtureTelemetry } from '../hook.mjs';
import { OPERATIONS, OUTCOMES } from '../projection.mjs';

const reportPath = process.env.ISNT_TELEMETRY_QUALIFICATION_REPORT;

test(
  'runtime telemetry HTTP projection preserves bounded labels and recovers from a sixty-second receiver outage',
  {
    timeout: 120_000,
  },
  async (t) => {
    assert(
      reportPath && isAbsolute(reportPath),
      'set ISNT_TELEMETRY_QUALIFICATION_REPORT to a new absolute path',
    );
    const keys = new Set(),
      traceIds = new Set();
    let traces = 0,
      metricRequests = 0,
      traceRequests = 0,
      unavailable = false;
    let finalCount = 0;
    let receiverFailure;
    const server = createServer((request, response) => {
      void (async () => {
        assert.equal(request.method, 'POST');
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString('utf8');
        const value = JSON.parse(body);
        if (request.url === '/v1/traces') {
          traceRequests++;
          for (const span of value.resourceSpans[0].scopeSpans[0].spans) {
            if (!unavailable) {
              traces++;
              traceIds.add(span.traceId);
            }
            assert.deepEqual(
              span.attributes.map((entry) => entry.key),
              ['isnt.operation', 'isnt.outcome'],
            );
          }
        } else if (request.url === '/v1/metrics') {
          metricRequests++;
          for (const metric of value.resourceMetrics[0].scopeMetrics[0].metrics) {
            const catalog = metric.sum ?? metric.histogram;
            for (const point of catalog.dataPoints) {
              assert.deepEqual(
                point.attributes.map((entry) => entry.key),
                ['isnt.operation', 'isnt.outcome'],
              );
              keys.add(JSON.stringify([metric.name, point.attributes]));
            }
            if (metric.sum)
              finalCount = catalog.dataPoints.reduce((sum, point) => sum + point.asDouble, 0);
          }
        } else assert.fail('unexpected receiver path');
        response.writeHead(unavailable ? 503 : 200);
        response.end();
      })().catch((error) => {
        receiverFailure = error;
        response.writeHead(500);
        response.end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    });
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const telemetry = createFixtureTelemetry({ enabled: true, endpoint });
    let state;
    const observe = (index) => {
      const operation = OPERATIONS[index % OPERATIONS.length];
      const outcome = OUTCOMES[Math.floor(index / OPERATIONS.length) % OUTCOMES.length];
      const traceId = (index + 1).toString(16).padStart(32, '0');
      assert.equal(telemetry.start({ operation, traceId }).end({ outcome }), true);
    };
    const combinations = OPERATIONS.length * OUTCOMES.length;
    for (let i = 0; i < combinations; i++) observe(i);
    state = await telemetry.flush();
    assert.equal(state.exported, combinations);
    assert.equal(keys.size, combinations * 2);
    const baselineKeys = [...keys].sort();
    const sessions = 10_000;
    for (let i = combinations; i < sessions + combinations; i++) {
      observe(i);
      if ((i - combinations + 1) % 64 === 0) {
        state = await telemetry.flush();
        assert.equal(state.exported, 64);
      }
    }
    state = await telemetry.flush();
    assert.equal(state.exported, sessions % 64);
    assert.equal(state.failedExports, 0);
    assert.equal(state.dropped, 0);
    assert.deepEqual([...keys].sort(), baselineKeys);
    assert.equal(traceIds.size, sessions + combinations);
    assert.equal(traces, sessions + combinations);
    assert.equal(finalCount, sessions + combinations);
    const cardinality = {
      uniqueAdditionalTraceIds: sessions,
      seriesKeysBefore: baselineKeys.length,
      seriesKeysAfter: keys.size,
      tracesReceived: traces,
      cumulativeEventCount: finalCount,
      metricRequests,
      traceRequests,
    };

    // A separate exporter isolates the outage counters and bounded saturation.
    const out = createFixtureTelemetry({ enabled: true, endpoint });
    unavailable = true;
    const started = performance.now();
    let observations = 0;
    for (let batch = 0; batch < 10; batch++) {
      for (let index = 0; index < 10; index++) {
        out.start({ operation: 'fixture_write' }).end({ outcome: 'succeeded' });
        observations++;
      }
      const failed = await out.flush();
      assert.equal(failed.exported, 0);
      assert.equal(failed.dropped, observations);
      assert.equal(failed.failedExports, batch + 1);
      await pause(6000);
    }
    const outageMs = performance.now() - started;
    assert(outageMs >= 60_000);
    unavailable = false;
    const recoveryStart = performance.now();
    out.start({ operation: 'fixture_read' }).end({ outcome: 'succeeded' });
    const recovered = await out.flush();
    assert.deepEqual(recovered, { exported: 1, dropped: 100, failedExports: 10 });
    assert.equal(observations, 100);
    const recoveryMs = performance.now() - recoveryStart;
    assert(recoveryMs <= 120_000);
    const saturated = createFixtureTelemetry({ enabled: true, endpoint });
    let accepted = 0;
    for (let i = 0; i < 100; i++) {
      if (saturated.start({ operation: 'fixture_read' }).end()) accepted++;
    }
    assert.equal(accepted, 64);
    assert.deepEqual(await saturated.flush(), { exported: 64, dropped: 36, failedExports: 0 });
    assert.equal(receiverFailure, undefined);
    await writeFile(
      reportPath,
      JSON.stringify(
        {
          version: 1,
          scope: 'runtime-otlp-http-controlled-receiver',
          passed: true,
          cardinality,
          outage: {
            observationsDuringOutage: observations,
            outageMs,
            failedExports: recovered.failedExports,
            dropped: recovered.dropped,
            recoveryMs,
          },
          saturation: { accepted, dropped: 36 },
          backendQueryVerified: false,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
  },
);
