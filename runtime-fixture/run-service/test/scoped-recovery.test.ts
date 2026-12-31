import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { createServer, type Server } from 'node:http';
import { Store } from '../../src/store';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import type { Principal } from '../../src/contracts';
import { RunService } from '../src/service';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';

const database = process.env.SCOPED_RECOVERY_TEST_DATABASE_URL;
const owner: Principal = { tenantId: 'tenant-a', actorId: 'recovery-owner', role: 'runner' };
const reviewer: Principal = { tenantId: 'tenant-a', actorId: 'recovery-reviewer', role: 'reviewer' };

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
const submit = () => ({ version: 1 as const, requestId: randomUUID(), workflow: 'synthetic-update' as const,
  input: { value: 'synthetic recovery', scenario: 'normal' as const } });

test('expired scoped effects reconcile only a previously claimed attempt and never send another write',
  { skip: !database, timeout: 20_000 }, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = new Store(database!, 'scoped');
  t.after(() => store.close());
  const service = new RunService(store);
  await service.init();
  const directory = await mkdtemp(join(tmpdir(), 'scoped-recovery-'));
  const target = destination(join(directory, 'destination.sqlite'));
  const url = await listen(target.server);
  t.after(async () => {
    target.close();
    await close(target.server);
    await rm(directory, { recursive: true, force: true });
  });
  const temporal = '127.0.0.1:7233';
  await store.bindExecutor(temporal, 'scoped-recovery', url);
  await store.bindExecutor(temporal, 'scoped-recovery');
  await store.bindExecutor(temporal, 'scoped-recovery', url);
  await assert.rejects(store.bindExecutor('127.0.0.1:7234', 'scoped-recovery', url), /runtime_executor_binding_mismatch/);
  await assert.rejects(store.bindExecutor(temporal, 'different-namespace', url), /runtime_executor_binding_mismatch/);
  await assert.rejects(store.bindExecutor(temporal, 'scoped-recovery', `${url}/drift`), /runtime_executor_binding_mismatch/);
  await store.bindExecutor(temporal, 'scoped-recovery', url);

  const base = activities(store, url);
  const approved = async () => {
    const { receipt } = await service.submit(owner, submit());
    const { input } = await store.get(receipt.id);
    await base.prepare(input);
    const decision = await service.command(input.runId, reviewer, {
      version: 1, type: 'review.decide', requestId: randomUUID(), proposalDigest: input.proposalDigest, decision: 'approve'
    });
    assert.equal(await base.decide(input, decision.receipt.commandId), 'approve');
    return { input, decisionId: decision.receipt.commandId };
  };
  const committed = await approved();
  const missing = await approved();
  const unclaimed = await approved();
  const unavailable = await approved();
  const mismatched = await approved();
  // Simulate the first worker crashing after claim. Only the committed case
  // reaches the real durable destination. Neither receives a Store completion.
  const first = await store.claimEffect(committed.input);
  assert.equal(first.prior, 'pending');
  const sent = await fetch(`${url}/effects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(committed.input.effect)
  });
  assert.equal(sent.status, 200);
  const receipt = await sent.json();
  assert.equal((await store.claimEffect(missing.input)).prior, 'pending');

  // Exercise ambiguous scoped claims even before the deadline. Deliberately
  // corrupt or withhold their lookup results, and count every attempted method.
  assert.equal((await store.claimEffect(unavailable.input)).prior, 'pending');
  assert.equal((await store.claimEffect(mismatched.input)).prior, 'pending');
  const observed: string[] = [];
  const lookupServer = createServer((request, response) => {
    observed.push(`${request.method} ${request.url}`);
    if (request.url === `/effects/tenant-a/${mismatched.input.operationId}`) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(receipt)); // valid receipt for the wrong operation
    } else {
      response.writeHead(503).end();
    }
  });
  const lookupUrl = await listen(lookupServer);
  t.after(() => close(lookupServer));
  const recovery = activities(store, lookupUrl);
  assert.deepEqual(await recovery.write(unavailable.input), { status: 'unknown_external_result' });
  assert.deepEqual(await recovery.write(mismatched.input), { status: 'unknown_external_result' });
  assert.deepEqual(await recovery.write(unavailable.input), { status: 'unknown_external_result' });
  assert.deepEqual(await recovery.write(mismatched.input), { status: 'unknown_external_result' });
  assert.deepEqual(observed, [
    `GET /effects/tenant-a/${unavailable.input.operationId}`,
    `GET /effects/tenant-a/${mismatched.input.operationId}`
  ]);
  const stats = async (id: string) => {
    const response = await fetch(`${url}/stats/tenant-a/${id}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await stats(committed.input.operationId), { effects: 1, dispatches: 1 });
  assert.deepEqual(await stats(missing.input.operationId), { effects: 0, dispatches: 0 });
  assert.deepEqual(await stats(unclaimed.input.operationId), { effects: 0, dispatches: 0 });

  // The public terminal projection must agree with the current effect ledger,
  // including when the scheduler loses the completion returned by an activity.
  const projected = await approved();
  const projectedReceipt = {operationId:projected.input.operationId,tenantId:owner.tenantId,
    recordId:projected.input.command.recordId,value:projected.input.command.value,receiptId:100};
  await assert.rejects(base.transition(projected.input,'succeeded',{status:'succeeded',receipt:projectedReceipt}),
    /terminal_effect_missing/);
  const known = await base.write(projected.input);
  await assert.rejects(base.transition(projected.input,'succeeded',{status:'succeeded',receipt:projectedReceipt}),
    /terminal_effect_mismatch/);
  await base.transition(projected.input,'failed');
  assert.deepEqual((await store.snapshot(projected.input.runId,owner)).result,known);
  const uncertain = await approved();
  await store.claimEffect(uncertain.input);
  await base.transition(uncertain.input,'failed');
  assert.deepEqual((await store.snapshot(uncertain.input.runId,owner)).result,{status:'unknown_external_result'});
  assert.deepEqual(await base.write(uncertain.input),{status:'unknown_external_result'});
  assert.deepEqual(await stats(uncertain.input.operationId),{effects:0,dispatches:0});

  now = Math.max(committed.input.expiresAt, missing.input.expiresAt, unclaimed.input.expiresAt) + 1;
  assert.deepEqual(await base.write(committed.input), { status: 'succeeded', receipt });
  assert.deepEqual(await base.write(committed.input), { status: 'succeeded', receipt });
  assert.deepEqual(await base.write(missing.input), { status: 'unknown_external_result' });
  assert.deepEqual(await base.write(missing.input), { status: 'unknown_external_result' });
  assert.equal(await base.decide(unclaimed.input,unclaimed.decisionId),'approve');
  await assert.rejects(base.write(unclaimed.input), /effect_not_authorized/);
  assert.deepEqual(await stats(committed.input.operationId), { effects: 1, dispatches: 1 });
  assert.deepEqual(await stats(missing.input.operationId), { effects: 0, dispatches: 0 });
  assert.deepEqual(await stats(unclaimed.input.operationId), { effects: 0, dispatches: 0 });
  const pending = await store.snapshot(unclaimed.input.runId, owner);
  assert.equal(pending.effect.status, 'pending');
  assert.equal(pending.effect.epoch, 0);

  const betweenClaimAndDispatch = await approved();
  const claim = store.claimEffect.bind(store);
  const delayed = t.mock.method(store,'claimEffect',async (input:typeof betweenClaimAndDispatch.input) => {
    const claimed = await claim(input);
    now = input.expiresAt;
    return claimed;
  });
  assert.deepEqual(await base.write(betweenClaimAndDispatch.input), {status:'unknown_external_result'});
  delayed.mock.restore();
  assert.deepEqual(await stats(betweenClaimAndDispatch.input.operationId), {effects:0,dispatches:0});

  const peer: Principal = { ...owner, actorId: 'recovery-peer' };
  const outside: Principal = { ...owner, tenantId: 'tenant-b', actorId: 'recovery-outside' };
  for (const principal of [peer, outside]) {
    const own = await service.submit(principal, submit());
    await assert.rejects(service.commandResult(own.receipt.id, committed.decisionId, principal), { status: 404, code: 'command_not_found' });
    await assert.rejects(service.commandResult(committed.input.runId, committed.decisionId, principal), { status: 404, code: 'run_not_found' });
  }
});

test('a scoped admission waiting on the real advisory lock cannot commit after credential expiry',
  { skip: !database, timeout: 15_000 }, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = new Store(database!, 'scoped');
  t.after(() => store.close());
  const service = new RunService(store);
  await service.init();
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + 60_000;
  const auth = createBearerAuth(JSON.stringify([{ ...owner, expiresAt,
    tokenSha256: createHash('sha256').update(token).digest('hex') }]));
  const server = createRunApi(service, { auth });
  const url = await listen(server);
  t.after(() => close(server));
  const command = submit();
  const counts = async () => (await store.pool.query(`SELECT
    (SELECT count(*)::integer FROM runtime_runs) AS runs,
    (SELECT count(*)::integer FROM shared_runs) AS shared,
    (SELECT count(*)::integer FROM runtime_effects) AS effects,
    (SELECT count(*)::integer FROM runtime_outbox) AS outbox,
    (SELECT count(*)::integer FROM runtime_events) AS events,
    (SELECT count(*)::integer FROM runtime_audit) AS audit`)).rows[0];
  const before = await counts();
  const blocker = await store.pool.connect();
  let response: Promise<Response> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner.tenantId + command.requestId]);
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    response = fetch(`${url}/v1/runs`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(command), signal: AbortSignal.timeout(6000)
    });
    // Observe PostgreSQL actually blocking the request, rather than sleeping and
    // assuming admission passed its initial request authentication check.
    let waiting = false;
    for (let poll = 0; poll < 100 && !waiting; poll++) {
      const result = await store.pool.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting', [pid]);
      waiting = result.rows[0].waiting;
      if (!waiting) await pause(10);
    }
    assert(waiting, 'the HTTP admission never reached the held PostgreSQL advisory lock');
    now = expiresAt + 1;
    await blocker.query('COMMIT');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  assert(response);
  const denied = await response;
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: 'authentication_required' });
  assert.deepEqual(await counts(), before, 'expired queued admission changed durable state');
  assert.equal((await store.pool.query('SELECT 1 FROM runtime_runs WHERE request_id=$1', [command.requestId])).rowCount, 0);
});
