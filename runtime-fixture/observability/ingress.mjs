import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { projectTraces, projectMetrics } from './projection.mjs';

function metricText(counts) {
  return [
    '# HELP isnt_projection_requests_total OTLP projection requests by bounded result.',
    '# TYPE isnt_projection_requests_total counter',
    'isnt_projection_requests_total{result="accepted"} ' + counts.accepted,
    'isnt_projection_requests_total{result="rejected"} ' + counts.rejected,
    'isnt_projection_requests_total{result="upstream_failed"} ' + counts.upstreamFailed,
    '',
  ].join('\n');
}

/** The forward seam is used only by trusted test code. The executable ingress
 * always forwards to the existing private Collector endpoint. */
export function createProjectionIngress({
  forward = (path, init) => fetch('http://collector:4318' + path, init),
} = {}) {
  const counts = { accepted: 0, rejected: 0, upstreamFailed: 0 };
  const server = http.createServer({ maxHeaderSize: 4096 }, async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health')
      return reply(200, { mode: 'synthetic', ...counts });
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, {
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'cache-control': 'no-store',
      });
      return res.end(metricText(counts));
    }
    if (req.method !== 'POST' || !['/v1/traces', '/v1/metrics'].includes(req.url))
      return reply(404, { error: 'unsupported_route' });
    if (req.headers['content-type'] !== 'application/json' || req.headers['content-encoding']) {
      counts.rejected++;
      return reply(415, { error: 'unsupported_encoding' });
    }
    let payload;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) throw new Error('limit');
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      payload = req.url === '/v1/traces' ? projectTraces(input) : projectMetrics(input);
    } catch {
      counts.rejected++;
      return reply(400, { error: 'invalid_fixture_telemetry' });
    }
    try {
      const response = await forward(req.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000),
        redirect: 'error',
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error('upstream');
      }
      const result = await response.json();
      if (
        result.partialSuccess &&
        Object.values(result.partialSuccess).some((v) => v !== '0' && v !== 0 && v !== '')
      )
        throw new Error('partial');
      counts.accepted++;
      reply(200, {});
    } catch {
      counts.upstreamFailed++;
      reply(503, { error: 'telemetry_unavailable' });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxConnections = 32;
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createProjectionIngress();
  server.listen(4318, '0.0.0.0');
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => server.close(() => process.exit(0)));
}
