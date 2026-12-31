import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runScopedCommand } from './scoped-command.mjs';
import { verifyBrowserJourney } from './scoped-browser-journey.mjs';
import { openOwnedBrowser, createFixtureCleanupStack } from './scoped-browser-cleanup.mjs';

const require = createRequire(import.meta.url);

test('pre-abort and executable lookup failure have no process group to stop', async () => {
  const aborted = AbortSignal.abort();
  const missing = '/nonexistent-isnt-scoped-build-command';
  await assert.rejects(
    runScopedCommand(missing, [], tmpdir(), aborted),
    (error) => error === aborted.reason,
  );
  await assert.rejects(runScopedCommand(missing, [], tmpdir(), new AbortController().signal), {
    code: 'ENOENT',
  });
});

test('abort between the spawn request and its asynchronous spawn notification', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'isnt-child-cancel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const control = new AbortController();
  const script = "setTimeout(() => require('node:fs').writeFileSync('finished','1'), 1000)";
  const building = runScopedCommand(process.execPath, ['-e', script], dir, control.signal);
  control.abort();
  await assert.rejects(building, (error) => error === control.signal.reason);
  assert.deepEqual(await readdir(dir), []);
});

for (const phase of ['launch', 'connect', 'newContext']) {
  test(
    'interrupted browser ' + phase + ' closes the acquired browser once',
    { timeout: 5000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'isnt-browser-cancel-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const module = join(dir, 'playwright.cjs');
      await writeFile(module, 'module.exports = {chromium:{}}');
      const previous = process.env.PLAYWRIGHT_MODULE;
      process.env.PLAYWRIGHT_MODULE = module;
      t.after(() => {
        if (previous === undefined) delete process.env.PLAYWRIGHT_MODULE;
        else process.env.PLAYWRIGHT_MODULE = previous;
      });

      const control = new AbortController();
      const reached = Promise.withResolvers();
      const launched = Promise.withResolvers();
      const opening = Promise.withResolvers();
      let closes = 0,
        clientCloses = 0,
        connected = true;
      const browser = {
        isConnected: () => connected,
        async close() {
          clientCloses++;
          connected = false;
          opening.reject(new Error('fixture browser closed'));
        },
        newContext() {
          assert.equal(phase, 'newContext');
          reached.resolve();
          return opening.promise;
        },
      };
      const child = { pid: 101, exitCode: null, signalCode: null };
      const server = {
        process: () => child,
        wsEndpoint: () => 'ws://127.0.0.1:1/fixture',
        async close() {
          closes++;
          child.exitCode = 0;
          if (phase !== 'launch') opening.reject(new Error('fixture browser closed'));
        },
        kill() {
          assert.fail('successful close must not kill');
        },
      };
      require(module).chromium.launchServer = (options) => {
        assert.equal(options.handleSIGINT, false);
        assert.equal(options.handleSIGTERM, false);
        assert.equal(options.host, '127.0.0.1');
        assert.equal(options.port, 0);
        if (phase !== 'launch') return server;
        reached.resolve();
        return launched.promise;
      };
      require(module).chromium.connect = (endpoint) => {
        assert.equal(endpoint, 'ws://127.0.0.1:1/fixture');
        if (phase === 'connect') {
          reached.resolve();
          return opening.promise;
        }
        assert.equal(phase, 'newContext');
        return browser;
      };
      const origin = 'http://127.0.0.1';
      const journey = verifyBrowserJourney({
        origin,
        targetUrl: origin,
        evidenceDir: dir,
        tokens: {},
        signal: control.signal,
      });
      await reached.promise;
      control.abort();
      if (phase === 'launch') launched.resolve(server);
      await assert.rejects(journey, phase === 'newContext' ? /fixture browser closed/ : /abort/i);
      assert.equal(closes, 1);
      assert.equal(clientCloses, phase === 'newContext' ? 1 : 0);
    },
  );
}

function browserFixture({ close, kill, clientClose, endpoint = 'ws://127.0.0.1:1/fixture' } = {}) {
  const child = { pid: 101, exitCode: null, signalCode: null };
  const counts = { close: 0, kill: 0, connect: 0 };
  const client = {
    closes: 0,
    connected: true,
    isConnected() {
      return this.connected;
    },
    close() {
      this.closes++;
      return clientClose
        ? clientClose(this)
        : Promise.resolve().then(() => {
            this.connected = false;
          });
    },
  };
  const server = {
    process: () => child,
    wsEndpoint: () => endpoint,
    close() {
      counts.close++;
      return close
        ? close(child)
        : Promise.resolve().then(() => {
            child.exitCode = 0;
          });
    },
    kill() {
      counts.kill++;
      return kill
        ? kill(child)
        : Promise.resolve().then(() => {
            child.signalCode = 'SIGKILL';
          });
    },
  };
  return {
    counts,
    child,
    client,
    chromium: {
      async launchServer(options) {
        assert.equal(options.host, '127.0.0.1');
        assert.equal(options.port, 0);
        return server;
      },
      async connect() {
        counts.connect++;
        return client;
      },
    },
  };
}
test('held graceful cleanup fails qualification after exactly one owned server kill', async () => {
  const never = Promise.withResolvers();
  const fixture = browserFixture({ close: () => never.promise });
  const control = new AbortController();
  const browser = await openOwnedBrowser(fixture.chromium, {
    signal: control.signal,
    graceMs: 20,
    killMs: 50,
    log: () => {},
  });
  const first = browser.close();
  control.abort();
  const second = browser.close();
  await assert.rejects(
    first,
    (error) => error.message === 'browser_graceful_close_timed_out' && !error.unconfirmed,
  );
  await assert.rejects(
    second,
    (error) => error.message === 'browser_graceful_close_timed_out' && !error.unconfirmed,
  );
  assert.deepEqual(fixture.counts, { close: 1, kill: 1, connect: 1 });
  assert.equal(fixture.child.signalCode, 'SIGKILL');
});
test('held owned server kill fails as unconfirmed rather than success', async () => {
  const never = Promise.withResolvers();
  const fixture = browserFixture({ close: () => never.promise, kill: () => never.promise });
  const browser = await openOwnedBrowser(fixture.chromium, {
    graceMs: 15,
    killMs: 15,
    log: () => {},
  });
  await assert.rejects(
    browser.close(),
    (error) => error.message === 'browser_forced_close_unconfirmed' && error.unconfirmed,
  );
  assert.deepEqual(fixture.counts, { close: 1, kill: 1, connect: 1 });
});
test('generic graceful error is unconfirmed and never blindly kills', async () => {
  const fixture = browserFixture({
    close: async () => {
      throw Error('private detail');
    },
  });
  const browser = await openOwnedBrowser(fixture.chromium, {
    graceMs: 15,
    killMs: 15,
    log: () => {},
  });
  await assert.rejects(
    browser.close(),
    (error) => error.message === 'browser_graceful_close_unconfirmed' && error.unconfirmed,
  );
  assert.deepEqual(fixture.counts, { close: 1, kill: 0, connect: 1 });
});
test('refuse nonloopback endpoint without connecting, close only acquired server', async () => {
  const fixture = browserFixture({ endpoint: 'ws://192.0.2.1:1/no-connect' });
  await assert.rejects(
    openOwnedBrowser(fixture.chromium, { graceMs: 15, killMs: 15, log: () => {} }),
    /browser_endpoint_not_private_loopback/,
  );
  assert.deepEqual(fixture.counts, { close: 1, kill: 0, connect: 0 });
});
test('stalled acquired resource fails bounded stack disposal while later cleanup still runs', async () => {
  const events = [];
  const stack = createFixtureCleanupStack(() => events.push('failure'), {
    timeoutMs: 20,
    log: (message) => events.push(message),
  });
  stack.defer(() => events.push('directory retained'), 'directory');
  stack.defer(() => new Promise(() => {}), 'held store');
  stack.defer(() => events.push('listener closed'), 'listener');
  await assert.rejects(stack.disposeAsync(), /fixture_cleanup_unconfirmed/);
  assert.deepEqual(events, [
    'Launcher cleanup: listener started',
    'listener closed',
    'Launcher cleanup: listener finished',
    'Launcher cleanup: held store started',
    'failure',
    'Launcher cleanup: held store failed',
    'Launcher cleanup: directory started',
    'directory retained',
    'Launcher cleanup: directory finished',
  ]);
});

test('remote client disconnect and owned server close are confirmed once across abort and explicit close', async () => {
  const fixture = browserFixture();
  const control = new AbortController();
  const browser = await openOwnedBrowser(fixture.chromium, {
    signal: control.signal,
    log: () => {},
  });
  control.abort();
  await Promise.all([browser.close(), browser.close()]);
  assert.equal(fixture.client.closes, 1);
  assert.equal(fixture.client.connected, false);
  assert.deepEqual(fixture.counts, { close: 1, kill: 0, connect: 1 });
});
test('held remote client disconnect times out but still closes the owned server', async () => {
  const fixture = browserFixture({ clientClose: () => new Promise(() => {}) });
  const browser = await openOwnedBrowser(fixture.chromium, {
    clientMs: 20,
    graceMs: 50,
    log: () => {},
  });
  await assert.rejects(
    browser.close(),
    (error) => error.message === 'browser_client_disconnect_unconfirmed' && error.unconfirmed,
  );
  assert.equal(fixture.client.closes, 1);
  assert.deepEqual(fixture.counts, { close: 1, kill: 0, connect: 1 });
  assert.equal(fixture.child.exitCode, 0);
});
test('combined remote and graceful close timeout retains remote uncertainty after confirmed server kill', async () => {
  const fixture = browserFixture({
    clientClose: () => new Promise(() => {}),
    close: () => new Promise(() => {}),
  });
  const browser = await openOwnedBrowser(fixture.chromium, {
    clientMs: 15,
    graceMs: 15,
    killMs: 50,
    log: () => {},
  });
  await assert.rejects(
    browser.close(),
    (error) =>
      error.message === 'browser_client_disconnect_unconfirmed' && error.unconfirmed === true,
  );
  assert.equal(fixture.client.closes, 1);
  assert.deepEqual(fixture.counts, { close: 1, kill: 1, connect: 1 });
  assert.equal(fixture.child.signalCode, 'SIGKILL');
});
test('combined unconfirmed remote and server failures report the unconfirmed server first', async () => {
  const fixture = browserFixture({
    clientClose: () => new Promise(() => {}),
    close: () => new Promise(() => {}),
    kill: () => new Promise(() => {}),
  });
  const browser = await openOwnedBrowser(fixture.chromium, {
    clientMs: 15,
    graceMs: 15,
    killMs: 15,
    log: () => {},
  });
  await assert.rejects(
    browser.close(),
    (error) => error.message === 'browser_forced_close_unconfirmed' && error.unconfirmed === true,
  );
  assert.equal(fixture.client.closes, 1);
  assert.deepEqual(fixture.counts, { close: 1, kill: 1, connect: 1 });
});
test('remote client close failure is sanitized and cannot skip server cleanup', async () => {
  const fixture = browserFixture({
    clientClose: async () => {
      throw Error('private connection detail');
    },
  });
  const browser = await openOwnedBrowser(fixture.chromium, {
    clientMs: 20,
    graceMs: 50,
    log: () => {},
  });
  await assert.rejects(
    browser.close(),
    (error) => error.message === 'browser_client_disconnect_unconfirmed' && error.unconfirmed,
  );
  assert.deepEqual(fixture.counts, { close: 1, kill: 0, connect: 1 });
});
test('client acquired after aborted connection still disconnects and server closes once', async () => {
  const fixture = browserFixture();
  const connect = Promise.withResolvers();
  const reached = Promise.withResolvers();
  fixture.chromium.connect = () => {
    reached.resolve();
    return connect.promise;
  };
  const control = new AbortController();
  const result = openOwnedBrowser(fixture.chromium, { signal: control.signal, log: () => {} });
  await reached.promise;
  control.abort();
  connect.resolve(fixture.client);
  await assert.rejects(result, (error) => error === control.signal.reason);
  assert.equal(fixture.client.closes, 1);
  assert.equal(fixture.client.connected, false);
  assert.equal(fixture.counts.close, 1);
});

const cleanupModule = new URL('./scoped-browser-cleanup.mjs', import.meta.url).href;
function watchdogChild(code) {
  const program =
    'import { armPostCleanupWatchdog } from ' + JSON.stringify(cleanupModule) + '; ' + code;
  return spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    encoding: 'utf8',
    timeout: 3000,
  });
}
test('unref post-stack watchdog allows natural successful exit', () => {
  const result = watchdogChild('armPostCleanupWatchdog({timeoutMs:1000})');
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
});
test('post-stack watchdog fails own process with dangling handle and only resource type counts', () => {
  const result = watchdogChild('setInterval(()=>{},1000); armPostCleanupWatchdog({timeoutMs:30})');
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  const match = /^Launcher cleanup: post-stack liveness timed out (\{[^\n]+\})\n$/.exec(
    result.stderr,
  );
  assert(match);
  const counts = JSON.parse(match[1]);
  assert(counts.Timeout >= 1);
  assert(Object.values(counts).every((count) => Number.isInteger(count) && count > 0));
});
test('post-stack watchdog preserves an existing failure exit code', () => {
  const result = watchdogChild(
    'process.exitCode=7; setInterval(()=>{},1000); armPostCleanupWatchdog({timeoutMs:30})',
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 7);
  assert.match(result.stderr, /^Launcher cleanup: post-stack liveness timed out /);
});
