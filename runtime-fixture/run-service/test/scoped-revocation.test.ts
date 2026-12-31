import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { activities } from '../../src/activities';
import type { Principal, WorkflowInput } from '../../src/contracts';
import type { PoolClient } from 'pg';
import { Store } from '../../src/store';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';
import { RunService } from '../src/service';

const database = process.env.SCOPED_REVOCATION_TEST_DATABASE_URL;
const runner: Principal = { tenantId: 'tenant-a', actorId: 'current-owner', role: 'runner' };
const reviewer: Principal = { ...runner, actorId: 'current-reviewer', role: 'reviewer' };
const submit = () => ({
  version: 1 as const,
  workflow: 'synthetic-update' as const,
  requestId: randomUUID(),
  input: { value: 'reviewed', scenario: 'normal' as const },
});
const denied = { status: 403, code: 'role_revoked' };

test(
  'role revocation orders against blocked first claims and permits receipt-only recovery',
  { skip: !database, timeout: 15_000 },
  async (t) => {
    const apiStore = new Store(database!, 'scoped');
    const workerStore = new Store(database!, 'scoped');
    t.after(async () => {
      await Promise.all([apiStore.close(), workerStore.close()]);
    });
    const service = new RunService(apiStore);
    await service.init();
    await workerStore.init();
    async function approve(owner: Principal, person: Principal) {
      const { receipt } = await service.submit(owner, submit());
      const { input } = await apiStore.get(receipt.id);
      await apiStore.transition(input.runId, 'awaiting_review', 'prepared');
      const decision = await apiStore.decide(input.runId, person, {
        type: 'review.decide',
        version: 1,
        proposalDigest: input.proposalDigest,
        requestId: randomUUID(),
        decision: 'approve',
      });
      await apiStore.applyDecision(input, decision.id);
      return input;
    }
    const { receipt: beforePrepare } = await service.submit(runner, submit());
    const unprepared = (await apiStore.get(beforePrepare.id)).input;
    const blocked = await approve(runner, reviewer);
    const otherReviewer = { ...reviewer, actorId: 'another-reviewer' };
    const ownerCase = await approve(runner, otherReviewer);
    const legacy = await approve(runner, reviewer);
    await apiStore.transition(legacy.runId, 'failed', 'terminal');
    const unrelated = await approve(runner, reviewer);
    const unknown = await approve(runner, reviewer);
    await workerStore.claimEffect(unknown);
    const dispatched = await approve(runner, reviewer);
    await workerStore.claimEffect(dispatched);
    const calls: string[] = [];
    const destination = createServer((req, res) => {
      calls.push(req.method + ' ' + req.url);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          operationId: dispatched.operationId,
          tenantId: runner.tenantId,
          recordId: dispatched.command.recordId,
          value: dispatched.command.value,
          receiptId: 1,
        }),
      );
    });
    destination.listen(0, '127.0.0.1');
    await once(destination, 'listening');
    t.after(() => {
      destination.closeAllConnections();
      destination.close();
    });
    const address = destination.address();
    assert(address && typeof address !== 'string');
    const worker = activities(workerStore, 'http://127.0.0.1:' + address.port);
    const token = randomBytes(32).toString('base64url');
    const activeToken = randomBytes(32).toString('base64url');
    const outsideToken = randomBytes(32).toString('base64url');
    function credential(principal: Principal, value: string) {
      return {
        ...principal,
        expiresAt: Date.now() + 60_000,
        tokenSha256: createHash('sha256').update(value).digest('hex'),
      };
    }
    const auth = createBearerAuth(
      JSON.stringify([
        credential(reviewer, token),
        credential(otherReviewer, activeToken),
        credential({ ...otherReviewer, tenantId: 'tenant-b' }, outsideToken),
      ]),
    );
    const api = createRunApi(service, { auth });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    t.after(() => {
      api.closeAllConnections();
      api.close();
    });
    const apiAddress = api.address();
    assert(apiAddress && typeof apiAddress !== 'string');
    const get = (path: string, bearer = token) =>
      fetch('http://127.0.0.1:' + apiAddress.port + path, {
        headers: { authorization: 'Bearer ' + bearer },
        signal: AbortSignal.timeout(3000),
      });
    assert.equal((await get('/v1/session')).status, 200);
    const streamPath = '/v1/runs/' + blocked.runId + '/events';
    const response = await get(streamPath);
    assert.equal(response.status, 200);
    const stream = response.body!.getReader();
    // Read the current approved page before revocation. A later page must never
    // expose a change committed after the withdrawal, including on reconnect.
    let observed = '';
    const decoder = new TextDecoder();
    while (!observed.includes('"type":"approved"')) {
      const chunk = await stream.read();
      assert(!chunk.done);
      observed += decoder.decode(chunk.value, { stream: true });
    }
    const blocker = await apiStore.pool.connect();
    try {
      await blocker.query('BEGIN');
      const {
        rows: [lock],
      } = await blocker.query(
        'SELECT pg_backend_pid() AS pid FROM runtime_runs WHERE id=$1 FOR UPDATE',
        [blocked.runId],
      );
      const waiting = assert.rejects(worker.write(blocked), denied);
      const deadline = Date.now() + 3000;
      for (;;) {
        const result = await apiStore.pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [lock.pid],
        );
        if (result.rowCount) break;
        assert(Date.now() < deadline, 'worker did not wait for the locked run');
        await pause(10);
      }
      assert.equal(await apiStore.revokeRole(reviewer), true);
      assert.equal(await apiStore.revokeRole(reviewer), false);
      await blocker.query('COMMIT');
      await waiting;
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    await apiStore.pool.query(
      `INSERT INTO runtime_events(run_id,source_key,type)
      VALUES($1,'revocation/test','after_revocation')`,
      [blocked.runId],
    );
    try {
      for (;;) {
        const next = await stream.read();
        if (next.done) break;
        observed += decoder.decode(next.value, { stream: true });
      }
    } catch (error) {
      // The server destroys a stream after its authenticated session is lost.
      // A client-side timeout would mask an open stream and must fail the test.
      assert(error instanceof TypeError && error.message === 'terminated');
    }
    assert(!observed.includes('after_revocation'));
    for (const path of [
      '/v1/session',
      '/v1/runs',
      '/v1/runs/' + blocked.runId,
      '/v1/runs/' + blocked.runId + '/events',
    ]) {
      const result = await get(path);
      assert.equal(result.status, 403);
      assert.deepEqual(await result.json(), { error: 'role_revoked' });
    }
    await workerStore.requireActiveRole({ ...reviewer, tenantId: 'tenant-b' });
    await workerStore.requireActiveRole({ ...reviewer, role: 'runner' });
    await workerStore.requireActiveRole(otherReviewer);
    // A later withdrawal is not evidence of why a different operation failed.
    assert.equal((await service.snapshot(legacy.runId, runner)).outcome, undefined);
    await apiStore.pool.query(
      "INSERT INTO runtime_events(run_id,source_key,type) VALUES($1,$2,'effect_role_revoked')",
      [unrelated.runId, 'effect/role-revoked/' + blocked.operationId],
    );
    await apiStore.transition(unrelated.runId, 'failed', 'terminal');
    assert.equal((await service.snapshot(unrelated.runId, runner)).outcome, undefined);

    async function denialCount(input: WorkflowInput, expected: number) {
      const key = 'effect/role-revoked/' + input.operationId;
      const { rows } = await apiStore.pool.query(
        `SELECT
          (SELECT count(*)::int FROM runtime_events WHERE run_id=$1 AND source_key=$2 AND type='effect_role_revoked') AS events,
          (SELECT count(*)::int FROM runtime_audit WHERE run_id=$1 AND source_key=$2 AND action='effect_role_revoked' AND principal=$3::jsonb) AS audit`,
        [input.runId, key, runner],
      );
      assert.deepEqual(rows, [{ events: expected, audit: expected }]);
    }
    const reopened = new Store(database!, 'scoped');
    t.after(() => reopened.close());
    const reload = new RunService(reopened);
    async function projectedDenial(input: WorkflowInput, reader: Principal) {
      await Promise.all(
        [worker.write(input), worker.write(input)].map((call) => assert.rejects(call, denied)),
      );
      await denialCount(input, 1);
      const pending = await service.snapshot(input.runId, reader);
      assert.equal(pending.status, 'running');
      assert.equal(pending.outcome, undefined);
      await worker.transition(input, 'failed');
      await worker.transition(input, 'failed');
      const view = await service.snapshot(input.runId, reader);
      assert.equal(view.status, 'failed');
      assert.equal(view.terminal, true);
      assert.deepEqual(view.outcome, { kind: 'refusal', reason: 'role_revoked' });
      assert.deepEqual(await reload.snapshot(input.runId, reader), view);
      const path = '/v1/runs/' + input.runId;
      const response = await get(path, activeToken);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), view);
      assert.equal((await get(path)).status, 403);
      assert.equal((await get(path, outsideToken)).status, 404);

      await assert.rejects(reload.snapshot(input.runId, { ...reader, tenantId: 'tenant-b' }), {
        status: 404,
      });
      await assert.rejects(reload.snapshot(input.runId, { ...runner, actorId: 'unrelated' }), {
        status: 404,
      });
      const snapshot = await reopened.snapshot(input.runId, reader);
      assert.equal(snapshot.events.filter((e) => e.type === 'effect_role_revoked').length, 1);
      assert.equal(snapshot.events.filter((e) => e.type === 'failed').length, 1);
      assert(snapshot.events.every((e) => !('source_key' in e)));
      assert(!JSON.stringify(view).includes('effect/role-revoked/'));
      await denialCount(input, 1);
    }
    await projectedDenial(blocked, runner);
    await apiStore.revokeRole(runner);
    await assert.rejects(service.submit(runner, submit()), denied);
    await assert.rejects(worker.prepare(unprepared), denied);
    // A failed commit must not leave half a denial or authorize an effect.
    class RollbackStore extends Store {
      override async tx<T>(
        work: (c: PoolClient) => Promise<T>,
        lockTimeoutMs?: number,
      ): Promise<T> {
        return super.tx(async (c) => {
          await work(c);
          throw new Error('injected_before_commit');
        }, lockTimeoutMs);
      }
    }
    const interrupted = new RollbackStore(database!, 'scoped');
    try {
      await assert.rejects(interrupted.claimEffect(ownerCase), /injected_before_commit/);
    } finally {
      await interrupted.close();
    }
    await denialCount(ownerCase, 0);
    // The denial committed, but the activity never received its acknowledgment.
    // An independent connection must see it before the real worker retries.
    class LostAckStore extends Store {
      override async tx<T>(
        work: (c: PoolClient) => Promise<T>,
        lockTimeoutMs?: number,
      ): Promise<T> {
        await super.tx(work, lockTimeoutMs);
        throw new Error('injected_after_commit');
      }
    }
    const lostAck = new LostAckStore(database!, 'scoped');
    try {
      await assert.rejects(lostAck.claimEffect(ownerCase), /injected_after_commit/);
    } finally {
      await lostAck.close();
    }
    await denialCount(ownerCase, 1);
    await unchanged(ownerCase);
    assert.deepEqual(calls, []);
    await projectedDenial(ownerCase, otherReviewer);
    async function unchanged(input: WorkflowInput) {
      const result = await apiStore.pool.query(
        'SELECT status,epoch FROM runtime_effects WHERE operation_id=$1',
        [input.operationId],
      );
      assert.deepEqual(result.rows, [{ status: 'pending', epoch: 0 }]);
    }
    await unchanged(blocked);
    await unchanged(ownerCase);
    assert.deepEqual(calls, []);
    await worker.transition(unknown, 'failed');
    assert.deepEqual((await reload.snapshot(unknown.runId, otherReviewer)).outcome, {
      kind: 'unknown',
    });
    await denialCount(unknown, 0);
    const result = await worker.write(dispatched);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(await worker.write(dispatched), result);
    assert.deepEqual(calls, ['GET /effects/tenant-a/' + dispatched.operationId]);
    await worker.transition(dispatched, 'succeeded', result);
    assert.deepEqual((await reload.snapshot(dispatched.runId, otherReviewer)).outcome, {
      kind: 'effect-receipt',
      receipt: result.receipt,
    });
    await denialCount(dispatched, 0);
  },
);

test(
  'report expiry while waiting for current role authority prevents a new record read',
  { skip: !database, timeout: 15_000 },
  async (t) => {
    const store = new Store(database!, 'scoped');
    t.after(() => store.close());
    const service = new RunService(store);
    await service.init();
    const owner: Principal = {
      tenantId: 'tenant-a',
      actorId: 'report-role-lock-owner',
      role: 'runner',
    };
    const { receipt } = await service.submit(owner, {
      version: 1,
      requestId: randomUUID(),
      workflow: 'document-report',
      input: { sourceId: 'expiry-test', text: 'Record: record-001\nObserved value: value' },
    });
    const {
      rows: [report],
    } = await store.pool.query('SELECT input,current_digest FROM runtime_runs WHERE id=$1', [
      receipt.id,
    ]);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const blocker = await store.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        JSON.stringify(['scoped-role', owner.tenantId, owner.actorId, owner.role]),
      ]);
      const {
        rows: [lock],
      } = await blocker.query('SELECT pg_backend_pid() AS pid');
      const waiting = store.claimReport(receipt.id, report.current_digest);
      const deadline = performance.now() + 3000;
      for (;;) {
        const result = await store.pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [lock.pid],
        );
        if (result.rowCount) break;
        assert(performance.now() < deadline, 'report did not wait for the locked role');
        await pause(10);
      }
      now = report.input.expiresAt + 1;
      await blocker.query('ROLLBACK');
      assert.deepEqual(await waiting, { terminal: true });
      const { rows } = await store.pool.query(
        'SELECT status,report_epoch FROM runtime_runs WHERE id=$1',
        [receipt.id],
      );
      assert.deepEqual(rows, [{ status: 'expired', report_epoch: 0 }]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  },
);
