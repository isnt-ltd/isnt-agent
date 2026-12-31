import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { runnerTelemetry } from '../src/telemetry';
import { exporterConfig } from '../src/telemetry-config';
test('disabled telemetry preserves values and errors without loading an exporter', async () => {
  const telemetry = runnerTelemetry(false);
  let calls = 0;
  assert.equal(
    await telemetry.measure('fixture_read', async () => {
      calls++;
      return 7;
    }),
    7,
  );
  const error = new Error('business failure');
  await assert.rejects(
    telemetry.measure('fixture_write', async () => {
      calls++;
      throw error;
    }),
    (e) => e === error,
  );
  assert.equal(calls, 2);
  telemetry.stop();
});

test('scoped telemetry uses a private configurable loopback sink and refuses unsafe settings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    RUN_SERVICE_MODE: 'scoped',
    RUNTIME_TELEMETRY_ENDPOINT: 'http://127.0.0.1:12345',
    RUNTIME_TELEMETRY_DIAGNOSTICS_DIR: dir,
  };
  const first = exporterConfig(env),
    second = exporterConfig(env);
  assert.notEqual(first.diagnosticsPath, second.diagnosticsPath);
  assert(first.diagnosticsPath.startsWith((await realpath(dir)) + '/'));
  for (const endpoint of [
    '',
    'http://ingress:4318',
    'http://127.0.0.1:0',
    'http://127.0.0.1:12345/other',
    'https://127.0.0.1:12345',
    'http://user@127.0.0.1:12345',
  ]) {
    assert.throws(
      () => exporterConfig({ ...env, RUNTIME_TELEMETRY_ENDPOINT: endpoint }),
      /invalid_runtime_telemetry_endpoint/,
    );
  }
  assert.throws(
    () => exporterConfig({ ...env, RUNTIME_TELEMETRY_DIAGNOSTICS_DIR: 'relative' }),
    /private_telemetry_directory_required/,
  );
  assert.equal(exporterConfig({}).endpoint, 'http://ingress:4318');
});

test(
  'actual exporter thread reports exact drop/failure counts, recovers, and flushes before shutdown',
  { timeout: 15_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'telemetry-export-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    let unavailable = true;
    const received: { path: string; body: string }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      received.push({ path: request.url!, body: Buffer.concat(chunks).toString('utf8') });
      response.writeHead(unavailable ? 503 : 200);
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    });
    const address = server.address();
    assert(address && typeof address !== 'string');
    const telemetry = runnerTelemetry(true, undefined, {
      RUN_SERVICE_MODE: 'scoped',
      RUNTIME_TELEMETRY_ENDPOINT: 'http://127.0.0.1:' + address.port,
      RUNTIME_TELEMETRY_DIAGNOSTICS_DIR: directory,
    });
    t.after(() => telemetry.stop());
    type Status = { exported: number; dropped: number; failedExports: number; ready: boolean };
    async function status(): Promise<Status | undefined> {
      const files = (await readdir(directory)).filter((file) => file.endsWith('.json'));
      if (files.length === 0) return;
      assert.equal(files.length, 1);
      const path = join(directory, files[0]!);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      return JSON.parse(await readFile(path, 'utf8')) as Status;
    }
    async function waitFor(predicate: (current: Status) => boolean) {
      const until = performance.now() + 5000;
      while (performance.now() < until) {
        const current = await status();
        if (current && predicate(current)) return current;
        await pause(25);
      }
      assert.fail('exporter status did not reach expected state');
    }
    assert.equal(
      await telemetry.measure(
        'fixture_write',
        async () => 7,
        undefined,
        '12345678123456781234567812345678',
      ),
      7,
    );
    const failed = await waitFor((current) => current.failedExports === 1);
    assert.equal(failed.dropped, 1);
    assert.equal(failed.exported, 0);
    await pause(1100);
    assert.equal((await status())?.failedExports, 1);
    assert.equal((await status())?.dropped, 1);
    unavailable = false;
    const traceId = '12345678123456781234567812345679';
    assert.equal(await telemetry.measure('fixture_read', async () => 8, undefined, traceId), 8);
    await waitFor((current) => current.exported === 1);
    const canary = 'business-result-private-canary';
    assert.equal(
      await telemetry.measure('fixture_read', async () => canary, undefined, traceId),
      canary,
    );
    const closing = telemetry.stop();
    assert.equal(telemetry.stop(), closing);
    await closing;
    const stopped = await status();
    assert.deepEqual(
      stopped && {
        exported: stopped.exported,
        dropped: stopped.dropped,
        failedExports: stopped.failedExports,
        ready: stopped.ready,
      },
      { exported: 2, dropped: 1, failedExports: 1, ready: false },
    );
    assert.equal(received.filter((record) => record.path === '/v1/traces').length, 3);
    assert.equal(received.filter((record) => record.path === '/v1/metrics').length, 2);
    assert(received.some((record) => record.body.includes(traceId)));
    assert(!JSON.stringify(received).includes(canary));
  },
);

test(
  'diagnostics write and rename outages are reported once, recover, and do not change activity or shutdown behavior',
  { timeout: 20_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'telemetry-diagnostics-fault-'));
    const directory = join(root, 'diagnostics');
    const moved = join(root, 'diagnostics-moved');
    await mkdir(directory, { mode: 0o700 });
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        /* drain synthetic OTLP bodies */
      }
      response.writeHead(200).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const events: string[] = [];
    t.mock.method(console, 'error', (line: string) => events.push(line));
    const telemetry = runnerTelemetry(true, undefined, {
      RUN_SERVICE_MODE: 'scoped',
      RUNTIME_TELEMETRY_ENDPOINT: 'http://127.0.0.1:' + address.port,
      RUNTIME_TELEMETRY_DIAGNOSTICS_DIR: directory,
    });
    async function until<T>(read: () => Promise<T | undefined>) {
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        const value = await read();
        if (value !== undefined) return value;
        await pause(25);
      }
      assert.fail('diagnostics observation did not reach expected state');
    }
    const failed = '{"event":"runtime_telemetry_diagnostics_unavailable"}';
    const recovered = '{"event":"runtime_telemetry_diagnostics_recovered"}';
    const business = 'private-business-result-canary';
    try {
      const file = await until(async () =>
        (await readdir(directory)).find((name) => name.endsWith('.json')),
      );
      const path = join(directory, file);
      // Removing the worker's own diagnostics directory from its original path
      // produces real write failures without affecting any other filesystem state.
      await rename(directory, moved);
      assert.equal(await telemetry.measure('fixture_read', async () => business), business);
      await until(async () => (events.length >= 1 ? true : undefined));
      await pause(1100);
      assert.deepEqual(events, [failed]);
      await rename(moved, directory);
      await until(async () => (events.length >= 2 ? true : undefined));
      assert.deepEqual(events, [failed, recovered]);
      const status = JSON.parse(await readFile(path, 'utf8'));
      assert.equal(status.ready, true);
      assert.equal(status.failedExports, 0);
      assert.equal(status.dropped, 0);
      // Block the final atomic rename with an owned directory at the target.
      // The previous snapshot is retained separately for inspection.
      await until(async () => {
        try {
          await mkdir(path, { mode: 0o700 });
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          // An intervening periodic snapshot may recreate the owned file.
          // Move that snapshot aside and retry within the existing deadline.
          await rename(path, join(root, 'previous.json'));
          return undefined;
        }
      });
      const businessError = new Error(business);
      await assert.rejects(
        telemetry.measure('fixture_write', async () => {
          throw businessError;
        }),
        (error) => error === businessError,
      );
      await until(async () => (events.length >= 3 ? true : undefined));
      await pause(1100);
      const closing = telemetry.stop();
      assert.equal(telemetry.stop(), closing);
      await closing;
      assert.deepEqual(events, [failed, recovered, failed]);
      assert.deepEqual(await readdir(directory), [file]);
      assert.equal(JSON.parse(await readFile(join(root, 'previous.json'), 'utf8')).ready, true);
      assert(!JSON.stringify(events).includes(business));
    } finally {
      await telemetry.stop();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
