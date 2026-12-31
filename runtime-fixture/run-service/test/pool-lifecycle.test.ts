import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Store } from '../../src/store';
import { installScopedDatabaseBoundary, openScopedDatabase } from '../../src/database-boundary';
import { RunService } from '../src/service';

const database = process.env.SCOPED_POOL_TEST_DATABASE_URL;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test(
  'actual protected idle backend loss is observed, recovers on a new connection, and close drains physical removal',
  { skip: !database, timeout: 30_000 },
  async (t) => {
    const owner = new Store(database!, 'scoped');
    t.after(() => owner.close());
    await new RunService(owner).init();
    const urls: Record<string, string> = {};
    for (const role of ['pool_tenant', 'pool_executor', 'pool_authority']) {
      const url = new URL(database!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      urls[role] = url.href;
    }
    const access = { kind: 'tenant' as const, tenantId: 'pool-test' };
    await installScopedDatabaseBoundary(owner, {
      tenants: [{ tenantId: access.tenantId, role: 'pool_tenant' }],
      executorRole: 'pool_executor',
      authorityRole: 'pool_authority',
    });
    const victim = await openScopedDatabase(urls.pool_tenant!, access);
    t.after(() => victim.close());
    await victim.checkReady();
    // No observer may be the thing preventing Node's unhandled error crash.
    assert.equal(victim.pool.listenerCount('error'), 1);
    const pid = (await victim.db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    assert.equal(victim.pool.idleCount, 1);
    const removed = deferred(),
      errored = deferred();
    victim.pool.once('remove', () => removed.resolve());
    let code: unknown;
    victim.pool.once('error', (error) => {
      code = (error as { code?: string }).code;
      errored.resolve();
    });
    const errors: unknown[][] = [];
    const logger = t.mock.method(console, 'error', (...args: unknown[]) => {
      errors.push(args);
    });
    try {
      // Only the exact idle backend obtained from this test-owned protected pool
      // in this private database is eligible for the fault injection.
      const terminated = await owner.pool.query<{ terminated: boolean }>(
        `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
      WHERE pid=$1 AND datname=current_database() AND usename='pool_tenant' AND state='idle'`,
        [pid],
      );
      assert.deepEqual(terminated.rows, [{ terminated: true }]);
      await Promise.all([removed.promise, errored.promise]);
      assert.equal(code, '57P01');
      assert.deepEqual(errors, [[JSON.stringify({ event: 'database_idle_client_error' })]]);
    } finally {
      logger.mock.restore();
    }
    assert.equal(victim.pool.totalCount, 0);
    await victim.checkReady();
    const recovered = (await victim.db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0]!.pid;
    assert.notEqual(recovered, pid);
    await assert.rejects(victim.db.query('SELECT 1/0'), { code: '22012' });
    await victim.checkReady();

    // Gate the public driver callback after the actual client socket end. The
    // logical pool reports totalCount=0 before that callback emits `remove`.
    // close must wait for the callback rather than an estimated sleep period.
    // PoolClient deliberately excludes manual shutdown from its type. This
    // test gates the installed driver end callback without using it in production.
    const client = (await victim.pool.connect()) as PoolClient & {
      end(callback: () => void): void;
    };
    const physical = deferred(),
      releaseRemoval = deferred(),
      removal = deferred();
    const originalEnd = client.end.bind(client);
    victim.pool.once('remove', () => removal.resolve());
    const gate = t.mock.method(client, 'end', (done: () => void) =>
      originalEnd(() => {
        physical.resolve();
        void releaseRemoval.promise.then(done);
      }),
    );
    let closed = false;
    client.release();
    const closing = victim.close();
    void closing.then(
      () => {
        closed = true;
      },
      () => {},
    );
    try {
      assert.equal(victim.close(), closing);
      await physical.promise;
      assert.equal(victim.pool.totalCount, 0);
      assert.equal(closed, false);
    } finally {
      releaseRemoval.resolve();
      await closing;
      gate.mock.restore();
    }
    await removal.promise;
    assert.equal(closed, true);
    await victim.close();
    await assert.rejects(victim.checkReady(), /Cannot use a pool after calling end/);
  },
);

test('unconfirmed physical removal reaches a bounded close failure and cannot be reported as success', async (t) => {
  // Controlled emitter fixture; no connection is opened for this test.
  const store = new Store('postgres://fixture:fixture@127.0.0.1:1/pool_fixture', 'scoped');
  const client = {} as PoolClient;
  store.pool.emit('connect', client);
  t.mock.method(store.pool, 'end', async () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = store.close();
  const rejected = assert.rejects(closing, /runtime_database_close_unconfirmed/);
  t.mock.timers.tick(10_000);
  await rejected;
  assert.equal(store.close(), closing);
  store.pool.emit('remove', client);
  await assert.rejects(store.close(), /runtime_database_close_unconfirmed/);
});
