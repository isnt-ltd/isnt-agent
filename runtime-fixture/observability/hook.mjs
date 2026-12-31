import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { attributes, BOUNDS, projectTraces, projectMetrics } from './projection.mjs';
/** Call from Activities/API boundaries, never from deterministic workflow code. */
export function createFixtureTelemetry({
  enabled = false,
  endpoint = 'http://127.0.0.1:24318',
} = {}) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint)?.[1];
  if (!(port && Number(port) <= 65535) && endpoint !== 'http://ingress:4318')
    throw new Error('invalid_telemetry_endpoint');
  const startTime = String(BigInt(Date.now()) * 1000000n),
    spans = [],
    totals = new Map();
  let dropped = 0,
    failedExports = 0;
  return {
    start({ operation, traceId = randomBytes(16).toString('hex'), parentSpanId } = {}) {
      attributes(operation, 'succeeded');
      const monotonic = performance.now(),
        wall = BigInt(Date.now()) * 1000000n,
        spanId = randomBytes(8).toString('hex');
      let ended = false;
      return {
        traceId,
        spanId,
        end({ outcome = 'succeeded' } = {}) {
          attributes(operation, outcome);
          if (ended) return false;
          ended = true;
          if (!enabled) return true;
          const duration = Math.min(120, Math.max(0, (performance.now() - monotonic) / 1000));
          if (spans.length >= 64) {
            dropped++;
            return false;
          }
          spans.push({
            traceId,
            spanId,
            ...(parentSpanId ? { parentSpanId } : {}),
            startTimeUnixNano: String(wall),
            endTimeUnixNano: String(wall + BigInt(Math.round(duration * 1e9))),
            attributes: attributes(operation, outcome),
          });
          const key = `${operation}:${outcome}`,
            t = totals.get(key) ?? {
              operation,
              outcome,
              count: 0,
              sum: 0,
              buckets: BOUNDS.map(() => 0).concat(0),
            };
          t.count++;
          t.sum += duration;
          t.buckets[
            BOUNDS.findIndex((b) => duration <= b) < 0
              ? BOUNDS.length
              : BOUNDS.findIndex((b) => duration <= b)
          ]++;
          totals.set(key, t);
          return true;
        },
      };
    },
    async flush() {
      if (!enabled || !spans.length) return { exported: 0, dropped, failedExports };
      const snapshot = spans.splice(0),
        now = String(BigInt(Date.now()) * 1000000n);
      const point = (t) => ({
        attributes: attributes(t.operation, t.outcome),
        startTimeUnixNano: startTime,
        timeUnixNano: now,
      });
      const traces = projectTraces({ resourceSpans: [{ scopeSpans: [{ spans: snapshot }] }] });
      const metrics = projectMetrics({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'isnt.fixture.events',
                    sum: {
                      aggregationTemporality: 2,
                      isMonotonic: true,
                      dataPoints: [...totals.values()].map((t) => ({
                        ...point(t),
                        asDouble: t.count,
                      })),
                    },
                  },
                  {
                    name: 'isnt.fixture.duration',
                    histogram: {
                      aggregationTemporality: 2,
                      dataPoints: [...totals.values()].map((t) => ({
                        ...point(t),
                        count: t.count,
                        sum: t.sum,
                        explicitBounds: [...BOUNDS],
                        bucketCounts: [...t.buckets],
                      })),
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
      try {
        for (const [signal, body] of [
          ['traces', traces],
          ['metrics', metrics],
        ]) {
          const response = await fetch(`${endpoint}/v1/${signal}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(2500),
            redirect: 'error',
          });
          await response.body?.cancel().catch(() => {});
          if (!response.ok) throw new Error('export');
        }
        return { exported: snapshot.length, dropped, failedExports };
      } catch {
        failedExports++;
        dropped += snapshot.length;
        return { exported: 0, dropped, failedExports };
      }
    },
  };
}
