import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';

test('the built map and local API start with the shared framework and disposable PostgreSQL', async (t) => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['--import', 'tsx', 'host/local.ts'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      POOL_SHARK_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGINT'), 60000);
  t.after(async () => {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null && !child.signalCode) child.kill('SIGINT');
    assert.deepEqual(
      await exit,
      [0, null],
      'local host must clean up its database and exit successfully',
    );
  });
  for await (const line of lines) {
    if (!line.startsWith('Pool Shark: ' + origin + '/ ')) continue;
    const page = await fetch(origin, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Pool Shark/);
    // Reject an invalid search ID locally, without a lookup or provider request.
    const response = await fetch(origin + '/api/discovery/invalid', {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Search not found.' });
    return;
  }
  assert.fail('Pool Shark exited before serving the built map');
});
