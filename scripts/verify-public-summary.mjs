// Runs a real server and PostgreSQL in a new temporary cluster. The model is a loopback protocol fixture.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  statSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

import { startDisposablePostgres } from './disposable-postgres.mjs';

const dir = mkdtempSync(join(tmpdir(), 'isnt-summary-check-'));
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function freePort() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const calls = [];
const model = 'wire-fixture-v1';
const summary = 'The library opens at 10 a.m.';
const provider = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push({ path: req.url, body: JSON.parse(body), authorization: req.headers.authorization });
  if (calls.at(-1).body.messages?.at(-1)?.content === 'hold fixture request') return;
  const frame = {
    model,
    choices: [{ index: 0, delta: { content: JSON.stringify({ summary }) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 24, completion_tokens: 12 }
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n');
});
const token = randomBytes(48).toString('base64url');
let child,
  exit,
  cluster,
  serverLog = '';
async function stopApp() {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  if (exit) await exit;
  child = undefined;
}

try {
  const modelPort = await listen(provider);
  cluster = startDisposablePostgres(dir, await freePort());
  const connectionString = cluster.url;
  const tests = readdirSync('apps/server/test')
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => join('apps/server/test', name));
  execFileSync(process.execPath, ['--import', 'tsx', '--test', ...tests], {
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TEST_DATABASE_URL: connectionString,
      ISNT_TEST_TESSERACT: process.env.ISNT_TEST_TESSERACT ?? '0'
    }
  });
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const request = (path, data, auth = true) =>
    fetch(base + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        ...(auth ? { Authorization: 'Bearer ' + token } : {}),
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(5000)
    });
  async function startApp(deployment = 'wire-v1') {
    child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        HOST: '127.0.0.1',
        PORT: String(port),
        TELEMETRY_ENABLED: 'true',
        TRACE_PATH: join(dir, 'traces.jsonl'),
        DATABASE_URL: connectionString,
        ISNT_RUNTIME_MODE: 'public-local-model',
        LOCAL_MODEL_ID: model,
        LOCAL_MODEL_DEPLOYMENT: deployment,
        LOCAL_MODEL_BEARER_TOKEN: token,
        LOCAL_MODEL_ENDPOINT: 'http://127.0.0.1:' + modelPort + '/v1/chat/completions'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    exit = once(child, 'exit');
    child.stdout.on('data', (chunk) => {
      serverLog += chunk;
    });
    child.stderr.on('data', (chunk) => {
      serverLog += chunk;
    });
    for (let n = 0; n < 200; n++) {
      if (child.exitCode !== null) return false;
      try {
        if ((await request('/api/health')).ok) return true;
      } catch {
        /* starting */
      }
      await pause(25);
    }
    throw new Error('Timed out starting disposable server.');
  }
  assert.ok(await startApp(), 'server startup failed');
  assert.equal((await request('/api/config', undefined, false)).status, 401);
  const config = await (await request('/api/config')).json();
  assert.equal(config.mode, 'public-local-model');
  assert.equal(config.toolsEnabled, false);
  const session = await (await request('/api/sessions', {})).json();
  const path = '/api/sessions/' + session.id + '/turns';
  const submission = {
    message: '/tool demo_lookup\nPublic notice: library opens at 10 a.m.',
    requestId: 'summary-check',
    dataClass: 'public'
  };
  assert.equal((await request(path, { ...submission, dataClass: 'internal' })).status, 400);
  const admitted = await request(path, submission);
  assert.equal(admitted.status, 202);
  const { id } = await admitted.json();
  const eventPath = '/api/turns/' + id + '/events';
  assert.equal((await request(eventPath, undefined, false)).status, 401);
  const stream = await (await request(eventPath)).text();
  assert.match(stream, /event: completed/);
  assert.doesNotMatch(stream, /event: tool_/);
  const turn = (await (await request('/api/sessions/' + session.id)).json()).turns[0];
  assert.deepEqual(turn.result, { kind: 'structured', value: { summary } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1/chat/completions');
  assert.equal(calls[0].authorization, undefined);
  assert.equal(calls[0].body.model, model);
  assert.equal(calls[0].body.response_format.type, 'json_schema');
  assert.equal(calls[0].body.messages.at(-1).content, submission.message);
  await stopApp();
  assert.ok(await startApp());
  assert.equal((await request(path, submission)).status, 200);
  assert.equal((await request(path, { ...submission, message: 'Changed public text' })).status, 409);
  assert.deepEqual((await (await request('/api/sessions/' + session.id)).json()).turns[0], turn);
  assert.equal(await (await request(eventPath)).text(), stream);
  assert.equal(calls.length, 1);
  const traceFile = join(dir, 'traces.jsonl');
  const traces = readFileSync(traceFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(traces.some((trace) => trace.usage?.outputTokens === 12));
  assert.equal(statSync(traceFile).mode & 0o777, 0o600);
  const held = { message: 'hold fixture request', requestId: 'interrupted-check', dataClass: 'public' };
  const interrupted = await (await request(path, held)).json();
  for (let n = 0; n < 100 && calls.length < 2; n++) await pause(20);
  assert.equal(calls.length, 2);
  child.kill('SIGKILL');
  await exit;
  assert.ok(await startApp());
  assert.equal((await request(path, held)).status, 200);
  const restored = (await (await request('/api/sessions/' + session.id)).json()).turns;
  assert.equal(restored.find((item) => item.id === interrupted.id)?.status, 'failed');
  assert.match(await (await request('/api/turns/' + interrupted.id + '/events')).text(), /interrupted/);
  assert.equal(calls.length, 2, 'interrupted inference must never redispatch automatically');
  await stopApp();
  assert.equal(await startApp('changed-version'), false, 'profile drift must prevent startup');
  assert.equal(calls.length, 2);
  assert.ok(!serverLog.includes(token) && !serverLog.includes(submission.message));
  console.log(
    'PASS: authenticated public admission, local HTTP provider protocol, structured result, persisted SSE, process reopen/replay, JSONL usage, profile drift and interrupted inference without redispatch.'
  );
} finally {
  await stopApp();
  if (provider.listening) await new Promise((resolve) => provider.close(resolve));
  cluster?.stop();
  rmSync(dir, { recursive: true, force: true });
}
