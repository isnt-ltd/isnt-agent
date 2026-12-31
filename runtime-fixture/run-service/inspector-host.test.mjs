import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createInspectorHost } from './inspector-host.mjs';
const id = 'cab58966-2318-44e8-b926-025631f94d80';
test('loopback host serves allowlisted files and only fixed-identity run snapshot GETs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'isnt-inspector-')),
    calls = [];
  await writeFile(join(dir, 'shared-run.html'), '<html>Inspector</html>');
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'assets', 'shared-run-hash.js'), 'export {};');
  const server = createInspectorHost({
    dist: dir,
    request: async (url, options) => {
      calls.push({ url, options });
      return Response.json({ id });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    assert.equal((await fetch(base + '/shared-run.html')).status, 200);
    assert.equal(
      (await fetch(base + '/assets/shared-run-hash.js')).headers.get('content-type'),
      'text/javascript'
    );
    assert.deepEqual(
      await (
        await fetch(base + '/v1/runs/' + id, {
          headers: { 'x-fixture-identity': 'reviewer-a', authorization: 'untrusted', origin: base }
        })
      ).json(),
      { id }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:8095/v1/runs/' + id);
    assert.deepEqual(calls[0].options.headers, { 'x-fixture-identity': 'runner-a' });
    assert.equal(calls[0].options.redirect, 'error');
    for (const path of [
      '/v1/runs',
      '/v1/runs/' + id + '/commands',
      '/v1/runs/' + id + '/events',
      '/v1/runs/' + id + '?x=1',
      '/src/main.tsx',
      '/index.html'
    ])
      assert.equal((await fetch(base + path)).status, 404);
    const rawStatus = await new Promise((resolve, reject) => {
      const req = httpRequest(base, { path: '/assets/../shared-run.html' }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawStatus, 404);
    assert.equal((await fetch(base + '/v1/runs/' + id, { method: 'POST' })).status, 405);
    for (const headers of [
      { origin: 'https://foreign.example' },
      { host: 'foreign.example' },
      { 'sec-fetch-site': 'cross-site' }
    ]) {
      const status = await new Promise((resolve, reject) => {
        const req = httpRequest(base, { path: '/v1/runs/' + id, headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 403);
    }
    assert.equal(calls.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});
test('upstream failures and oversized snapshots fail without leaking upstream content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'isnt-inspector-'));
  let response = () => new Response('private upstream detail', { status: 500 });
  const server = createInspectorHost({ dist: dir, request: async () => response() });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/runs/' + id;
  try {
    let result = await fetch(url);
    assert.equal(result.status, 502);
    assert.equal((await result.text()).includes('private'), false);
    response = () => new Response('x'.repeat(262145));
    result = await fetch(url);
    assert.equal(result.status, 502);
    assert.deepEqual(await result.json(), { error: 'run_service_unavailable' });
    response = () => new Response('not JSON');
    assert.equal((await fetch(url)).status, 502);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});
