import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const runPath = /^\/v1\/runs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A local read-only page host. request is an isolated-test seam, never CLI configuration. */
export function createInspectorHost({ dist, request = globalThis.fetch }) {
  const root = resolve(dist);
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => send(res, 502, { error: 'run_service_unavailable' }));
  });
  server.requestTimeout = 12000;
  server.headersTimeout = 12000;
  function send(res, status, value) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    });
    res.end(JSON.stringify(value));
  }
  async function handle(req, res) {
    const port = server.address()?.port,
      host = req.headers.host;
    if (
      ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
      (req.headers.origin && req.headers.origin !== `http://${host}`) ||
      (req.url?.startsWith('/v1/') &&
        req.headers['sec-fetch-site'] &&
        !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
    )
      return send(res, 403, { error: 'loopback_origin_required' });
    if (req.method !== 'GET') return send(res, 405, { error: 'read_only' });
    const path = req.url ?? '';
    if (runPath.test(path)) {
      const upstream = await request('http://127.0.0.1:8095' + path, {
        method: 'GET',
        headers: { 'x-fixture-identity': 'runner-a' },
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      });
      if (!upstream.ok)
        return send(res, [400, 403, 404, 409].includes(upstream.status) ? upstream.status : 502, {
          error: upstream.status === 404 ? 'run_not_found' : 'run_read_failed'
        });
      // Bound the body while reading, including when Content-Length is absent.
      const reader = upstream.body?.getReader();
      if (!reader) throw new Error('missing_body');
      let size = 0;
      const chunks = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 262144) throw new Error('snapshot_limit');
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel();
      }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_snapshot');
      return send(res, 200, value);
    }
    const file =
      path === '/' || path === '/shared-run.html'
        ? 'shared-run.html'
        : /^\/assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(path)
          ? path.slice(1)
          : undefined;
    if (!file) return send(res, 404, { error: 'not_found' });
    let bytes;
    try {
      const actual = await realpath(resolve(root, file));
      if (!actual.startsWith((await realpath(root)) + sep)) return send(res, 404, { error: 'not_found' });
      bytes = await readFile(actual);
    } catch {
      return send(res, 404, { error: 'not_found' });
    }
    res.writeHead(200, {
      'content-type': file.endsWith('.js')
        ? 'text/javascript'
        : file.endsWith('.css')
          ? 'text/css'
          : 'text/html',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'referrer-policy': 'no-referrer'
    });
    res.end(bytes);
  }
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--dist')
    throw new Error('Usage: node inspector-host.mjs --dist /absolute/built-web-directory');
  const server = createInspectorHost({ dist: args[1] });
  server.listen(8098, '127.0.0.1', () =>
    console.log('Read-only shared-run inspector: http://127.0.0.1:8098/shared-run.html')
  );
}
