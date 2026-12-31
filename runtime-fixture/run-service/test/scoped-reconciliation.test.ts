import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import type { Client } from '@temporalio/client';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import { Store, scopedReconciliationLimits, scopedRunLimits } from '../../src/store';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { BoundaryError, workflowId, type Principal, type WorkflowInput } from '../../src/contracts';
import { dispatcher } from '../src/dispatch';
import { RunService } from '../src/service';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';

const database = process.env.SCOPED_RECONCILIATION_TEST_DATABASE_URL;
const { runClient }: typeof import('../client.mjs') = createRequire(resolve('package.json'))(
  '@isnt/contracts/shared-run',
);
const submit = () => ({
  version: 1 as const,
  requestId: randomUUID(),
  workflow: 'synthetic-update' as const,
  input: { value: 'controlled receipt', scenario: 'normal' as const },
});
async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}
function person(tenantId: Principal['tenantId'], actorId: string, role: Principal['role']) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    entry: {
      tenantId,
      actorId,
      role,
      expiresAt: Date.now() + 120000,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
    },
  };
}

test(
  'scoped discovery and late receipt reconciliation preserve exactly one dispatch and the original unknown',
  { skip: !database, timeout: 30000 },
  async (t) => {
    const store = new Store(database!, 'scoped');
    t.after(() => store.close());
    const service = new RunService(store);
    await service.init();
    const people = {
      owner: person('tenant-a', 'receipt-owner', 'runner'),
      reviewer: person('tenant-a', 'receipt-reviewer', 'reviewer'),
      peer: person('tenant-a', 'receipt-peer', 'runner'),
      self: person('tenant-a', 'receipt-owner', 'reviewer'),
      outside: person('tenant-b', 'receipt-outside', 'reviewer'),
      outsideRunner: person('tenant-b', 'other-owner', 'runner'),
    };
    const auth = createBearerAuth(JSON.stringify(Object.values(people).map((p) => p.entry)));
    const api = createRunApi(service, { auth });
    const origin = await listen(api);
    t.after(() => close(api));
    const client = (p: typeof people.owner) => runClient(origin, { bearerToken: p.token });
    const owner = client(people.owner),
      reviewer = client(people.reviewer),
      peer = client(people.peer),
      self = client(people.self),
      outside = client(people.outside),
      outsideRunner = client(people.outsideRunner);
    const directory = await mkdtemp(join(tmpdir(), 'isnt-late-receipt-'));
    const target = destination(join(directory, 'destination.sqlite'), [
      'tenant-a',
      'tenant-b',
      'quota-a',
      'quota-b',
    ]);
    const targetUrl = await listen(target.server);
    t.after(async () => {
      target.close();
      await close(target.server);
      await rm(directory, { recursive: true, force: true });
    });
    let receiptMode: 'unavailable' | 'missing' | 'invalid' | 'reachable' = 'unavailable';
    let receiptReads = 0,
      dispatches = 0;
    const gate = createServer((req, res) => {
      void (async () => {
        const path = req.url!;
        if (req.method === 'POST') {
          dispatches++;
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const response = await fetch(targetUrl + path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: Buffer.concat(chunks),
          });
          assert.equal(response.status, 200);
          await response.text();
          // The controlled destination committed, but the worker receives no acknowledgment.
          res.writeHead(503).end();
          return;
        }
        assert.equal(req.method, 'GET');
        if (path.startsWith('/effects/')) {
          receiptReads++;
          if (receiptMode === 'unavailable') {
            res.writeHead(503).end();
            return;
          }
          if (receiptMode === 'missing') {
            res.writeHead(404).end();
            return;
          }
        }
        const response = await fetch(targetUrl + path);
        const body = await response.json();
        if (path.startsWith('/effects/') && receiptMode === 'invalid')
          body.operationId = randomUUID();
        res
          .writeHead(response.status, { 'content-type': 'application/json' })
          .end(JSON.stringify(body));
      })().catch((error) => res.destroy(error));
    });
    const gateUrl = await listen(gate);
    t.after(() => close(gate));
    await store.bindExecutor('127.0.0.1:7233', 'scoped-receipts', gateUrl);
    const base = activities(store, gateUrl);
    let input: WorkflowInput | undefined;
    let reconcileStarts = 0;
    let holdLookup = false;
    const controlled = {
      withDeadline: (_deadline: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_signal: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { workflowId: string; args: [WorkflowInput | string] }) {
          if (name === 'reviewedUpdate') {
            input = options.args[0] as WorkflowInput;
            assert.equal(options.workflowId, workflowId(input));
            await base.prepare(input);
            return;
          }
          assert.equal(name, 'reconcileEffect');
          const id = options.args[0] as string;
          assert.equal(options.workflowId, 'isnt-reconcile/' + id);
          reconcileStarts++;
          if (holdLookup) return; // Scheduler accepts the start, but no worker is available.
          await base.reconcileReceipt(id);
          throw new Error('controlled loss of start acknowledgment after committed lookup');
        },
        getHandle(id: string) {
          assert(input);
          assert.equal(id, workflowId(input));
          return {
            async executeUpdate(name: string, options: { args: [string]; updateId: string }) {
              assert(input);
              assert.equal(name, 'reviewDecision');
              assert.equal(options.updateId, options.args[0]);
              return base.decide(input, options.args[0]);
            },
          };
        },
      },
    } as unknown as Client;
    const dispatch = dispatcher(service, controlled);
    const run = await owner.submit(submit());
    await dispatch();
    assert(input);
    const review = (await reviewer.get(run.id)).review!;
    await reviewer.command(run.id, {
      version: 1,
      type: 'review.decide',
      requestId: randomUUID(),
      proposalDigest: review.proposalDigest,
      decision: 'approve',
    });
    await dispatch();
    assert.deepEqual(await base.write(input), { status: 'unknown_external_result' });
    await base.transition(input, 'unknown_external_result', { status: 'unknown_external_result' });
    const unknown = await owner.get(run.id);
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.reconciliation?.operationId, run.operationId);
    assert.equal(receiptReads, 1);
    assert.equal(dispatches, 1);
    const command = () => ({
      version: 1 as const,
      type: 'effect.reconcile' as const,
      requestId: randomUUID(),
      proposalDigest: review.proposalDigest,
      operationId: run.operationId,
    });
    for (const [denied, status] of [
      [owner, 403],
      [self, 403],
      [peer, 404],
      [outside, 404],
    ] as const)
      await assert.rejects(denied.command(run.id, command()), { status });
    await assert.rejects(reviewer.command(run.id, { ...command(), operationId: randomUUID() }), {
      status: 409,
    });
    await assert.rejects(
      reviewer.command(run.id, { ...command(), proposalDigest: 'a'.repeat(64) }),
      { status: 409 },
    );
    const first = command();
    const admitted = await reviewer.command(run.id, first);
    assert.deepEqual(await reviewer.command(run.id, first), admitted);
    await assert.rejects(reviewer.command(run.id, { ...first, operationId: randomUUID() }), {
      status: 409,
    });
    await assert.rejects(reviewer.command(run.id, command()), { status: 409 });
    assert.equal((await reviewer.commandResult(run.id, admitted.commandId)).result, null);
    await dispatch();
    const unavailable = await reviewer.commandResult(run.id, admitted.commandId);
    assert.deepEqual(unavailable.reconciliation, { status: 'lookup_unavailable' });
    assert.equal(unavailable.delivery?.status, 'applied');
    assert.deepEqual((await owner.get(run.id)).reconciliation?.attempt?.result, {
      status: 'lookup_unavailable',
    });
    for (const [mode, status] of [
      ['missing', 'receipt_missing'],
      ['invalid', 'receipt_invalid'],
    ] as const) {
      receiptMode = mode;
      const next = await reviewer.command(run.id, command());
      await dispatch();
      assert.deepEqual((await reviewer.commandResult(run.id, next.commandId)).reconciliation, {
        status,
      });
    }
    const expired = await reviewer.command(run.id, command());
    holdLookup = true;
    await dispatch();
    assert.equal(
      (await reviewer.commandResult(run.id, expired.commandId)).delivery?.status,
      'retrying',
    );
    await store.pool.query(
      "UPDATE runtime_reconciliations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [expired.commandId],
    );
    await store.pool.query(
      'UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE reference_id=$1',
      [expired.commandId],
    );
    await dispatch();
    assert.deepEqual((await reviewer.commandResult(run.id, expired.commandId)).reconciliation, {
      status: 'lookup_expired',
    });
    assert.equal(receiptReads, 4);
    assert.equal(reconcileStarts, 4);
    holdLookup = false;
    receiptMode = 'reachable';
    const last = command();
    const received = await reviewer.command(run.id, last);
    await dispatch();
    const result = await reviewer.commandResult(run.id, received.commandId);
    assert.equal(result.reconciliation?.status, 'receipt_found');
    if (result.reconciliation?.status !== 'receipt_found')
      assert.fail('missing separately reconciled receipt');
    assert.equal(result.reconciliation.receipt.operationId, run.operationId);
    assert('value' in result.reconciliation.receipt);
    assert.equal(result.reconciliation.receipt.value, 'controlled receipt');
    await base.reconcileReceipt(received.commandId);
    assert.equal(receiptReads, 5);
    assert.equal(reconcileStarts, 5);
    assert.deepEqual(await reviewer.command(run.id, last), received);
    await assert.rejects(reviewer.command(run.id, command()), { status: 409 });
    const reopened = new Store(database!, 'scoped');
    t.after(() => reopened.close());
    const reopenedService = new RunService(reopened);
    await reopenedService.init();
    const reopenedApi = createRunApi(reopenedService, { auth });
    const reopenedUrl = await listen(reopenedApi);
    t.after(() => close(reopenedApi));
    const after = await runClient(reopenedUrl, { bearerToken: people.owner.token }).get(run.id);
    assert.equal(after.status, 'unknown');
    assert.equal(after.terminal, true);
    assert.deepEqual(after.outcome, { kind: 'unknown' });
    assert.deepEqual(after.reconciliation?.attempt?.result, result.reconciliation);
    assert.deepEqual((await store.snapshot(run.id, people.owner.entry)).result, {
      status: 'unknown_external_result',
    });
    assert.deepEqual(await (await fetch(targetUrl + '/stats/tenant-a/' + run.operationId)).json(), {
      effects: 1,
      dispatches: 1,
    });
    assert.equal(dispatches, 1);
    const eventText = await (await owner.events(run.id)).text();
    assert.equal((eventText.match(/receipt_reconciled/g) ?? []).length, 1);
    assert.match(eventText, /unknown_external_result/);
    const records = (
      await store.pool.query(
        "SELECT action FROM runtime_audit WHERE run_id=$1 AND source_key LIKE 'reconciliation%' ORDER BY id",
        [run.id],
      )
    ).rows.map((r) => r.action);
    assert.deepEqual(records, [
      'reconcile_receipt',
      'lookup_unavailable',
      'reconcile_receipt',
      'receipt_missing',
      'reconcile_receipt',
      'receipt_invalid',
      'reconcile_receipt',
      'lookup_expired',
      'reconcile_receipt',
      'receipt_found',
    ]);

    // Real keyset pagination is bounded and never lists another runner's or tenant's jobs.
    const ownIds = [run.id];
    for (let i = 0; i < 26; i++) ownIds.push((await owner.submit(submit())).id);
    const peerId = (await peer.submit(submit())).id;
    const outsideId = (await outsideRunner.submit(submit())).id;
    const listAll = async (active: typeof owner) => {
      const first = await active.list();
      assert(first.runs.length <= 25);
      const second = first.nextCursor
        ? await active.list({ after: first.nextCursor })
        : { runs: [], nextCursor: undefined };
      assert.equal(second.nextCursor, undefined);
      return [...first.runs, ...second.runs].map((row) => row.id);
    };
    assert.deepEqual(await listAll(owner), ownIds.sort());
    assert.deepEqual(await listAll(reviewer), [...ownIds, peerId].sort());
    assert.deepEqual(await listAll(peer), [peerId]);
    assert.deepEqual(await listAll(self), [peerId]);
    assert.deepEqual(await listAll(outside), [outsideId]);
    assert.equal((await fetch(origin + '/v1/runs')).status, 401);
    assert.equal(
      (
        await fetch(origin + '/v1/runs?after=bogus', {
          headers: { authorization: 'Bearer ' + people.owner.token },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(origin + '/v1/runs?tenant=tenant-b', {
          headers: { authorization: 'Bearer ' + people.owner.token },
        })
      ).status,
      400,
    );

    await t.test(
      'manual reconciliation quota serializes distinct protected API pools and allows rolling receipt recovery',
      async (st) => {
        const limit = { hourly: 2 };
        assert.equal(scopedReconciliationLimits.hourly, scopedRunLimits.hourly);
        for (const invalid of [
          { hourly: 0 },
          { hourly: 1.5 },
          { hourly: Infinity },
          { hourly: scopedReconciliationLimits.hourly + 1 },
          { hourly: 2, other: 1 },
        ]) {
          await assert.rejects(
            store.bindReconciliationLimits(invalid),
            /runtime_reconciliation_limits_invalid/,
          );
        }
        assert.equal(
          (
            await store.pool.query(
              "SELECT 1 FROM public.isnt_runtime_bindings WHERE name='reconciliation-limits-v1'",
            )
          ).rowCount,
          0,
        );
        await store.bindReconciliationLimits(limit);
        await store.bindReconciliationLimits(limit);
        await assert.rejects(
          store.bindReconciliationLimits({ hourly: 1 }),
          /runtime_reconciliation_limits_binding_mismatch/,
        );
        const binding = {
          address: '127.0.0.1:7233',
          namespace: 'scoped-receipts',
          destination: gateUrl,
        };
        const urls = new Map<string, string>();
        for (const role of ['quota_left', 'quota_other', 'quota_executor', 'quota_authority']) {
          const login = new URL(database!);
          login.username = role;
          login.password = randomBytes(32).toString('hex');
          await store.pool.query(
            'CREATE ROLE ' + role + " LOGIN PASSWORD '" + login.password + "'",
          );
          urls.set(role, login.href);
        }
        await installScopedDatabaseBoundary(store, {
          tenants: [
            { tenantId: 'quota-a', role: 'quota_left' },
            { tenantId: 'quota-b', role: 'quota_other' },
          ],
          executorRole: 'quota_executor',
          authorityRole: 'quota_authority',
        });
        const left = await openScopedDatabase(urls.get('quota_left')!, {
          kind: 'tenant',
          tenantId: 'quota-a',
        });
        const right = await openScopedDatabase(urls.get('quota_left')!, {
          kind: 'tenant',
          tenantId: 'quota-a',
        });
        const second = await openScopedDatabase(urls.get('quota_other')!, {
          kind: 'tenant',
          tenantId: 'quota-b',
        });
        const executor = await openScopedExecutor(urls.get('quota_executor')!, binding);
        const authority = await openScopedDatabase(urls.get('quota_authority')!, {
          kind: 'authority',
        });
        for (const role of [left, right, second, executor, authority])
          await assert.rejects(
            role.bindReconciliationLimits(limit),
            /runtime_reconciliation_limits_owner_required/,
          );
        const restricted = new Store(urls.get('quota_left')!, 'scoped'),
          fixture = new Store(database!, 'fixture');
        st.after(async () => {
          await Promise.all([restricted.close(), fixture.close()]);
        });
        await assert.rejects(restricted.bindReconciliationLimits(limit), { code: '42501' });
        await assert.rejects(
          fixture.bindReconciliationLimits(limit),
          /runtime_reconciliation_limits_owner_required/,
        );
        st.after(async () => {
          await Promise.all([
            left.close(),
            right.close(),
            second.close(),
            executor.close(),
            authority.close(),
          ]);
        });
        const actors = {
          a: person('quota-a', 'quota-runner', 'runner'),
          ar: person('quota-a', 'quota-reviewer', 'reviewer'),
          ap: person('quota-a', 'quota-peer', 'reviewer'),
          b: person('quota-b', 'quota-runner', 'runner'),
          br: person('quota-b', 'quota-reviewer', 'reviewer'),
        };
        const auth = createBearerAuth(JSON.stringify(Object.values(actors).map((p) => p.entry)));
        const leftApi = createRunApi(
          new Map([
            ['quota-a', new RunService(left)],
            ['quota-b', new RunService(second)],
          ]),
          { auth },
        );
        const rightApi = createRunApi(new Map([['quota-a', new RunService(right)]]), { auth });
        const leftOrigin = await listen(leftApi),
          rightOrigin = await listen(rightApi);
        st.after(async () => {
          await Promise.all([close(leftApi), close(rightApi)]);
        });
        const a = runClient(leftOrigin, { bearerToken: actors.a.token }),
          ar = runClient(leftOrigin, { bearerToken: actors.ar.token }),
          rightReviewer = runClient(rightOrigin, { bearerToken: actors.ar.token }),
          peerReviewer = runClient(leftOrigin, { bearerToken: actors.ap.token }),
          b = runClient(leftOrigin, { bearerToken: actors.b.token }),
          br = runClient(leftOrigin, { bearerToken: actors.br.token });
        const worker = activities(executor, gateUrl),
          beforeWrites = dispatches;
        receiptMode = 'unavailable';
        const makeUnknown = async (runner: typeof a, reviewer: typeof ar) => {
          const run = await runner.submit(submit()),
            persisted = await executor.get(run.id);
          await worker.prepare(persisted.input);
          const approval = await reviewer.command(run.id, {
            version: 1,
            type: 'review.decide',
            requestId: randomUUID(),
            proposalDigest: persisted.input.proposalDigest,
            decision: 'approve',
          });
          await worker.decide(persisted.input, approval.commandId);
          const result = await worker.write(persisted.input);
          assert.deepEqual(result, { status: 'unknown_external_result' });
          await worker.transition(persisted.input, result.status, result);
          await executor.dispatched('start/' + run.id);
          await executor.dispatched('review/' + approval.commandId);
          return { run, source: persisted.input };
        };
        const first = await makeUnknown(a, ar),
          next1 = await makeUnknown(a, ar),
          next2 = await makeUnknown(a, ar),
          different = await makeUnknown(b, br);
        const all = [first, next1, next2, different];
        const newRequest = (item: typeof first) => ({
          version: 1 as const,
          type: 'effect.reconcile' as const,
          requestId: randomUUID(),
          proposalDigest: item.source.proposalDigest,
          operationId: item.source.operationId,
        });
        // A credential expiring while the shared tenant lock is queued must
        // abort before allocation. Wait for actual PostgreSQL advisory lock
        // contention, rather than using a wall-clock expiry race.
        const unadmitted = newRequest(first);
        const lock = await store.pool.connect();
        let expired = false;
        try {
          await lock.query('BEGIN');
          await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
            JSON.stringify(['scoped-reconciliation-admission', 'quota-a']),
          ]);
          const principal: Principal = {
            tenantId: 'quota-a',
            actorId: 'quota-reviewer',
            role: 'reviewer',
          };
          const waiting = new RunService(left).command(first.run.id, principal, unadmitted, () => {
            if (expired) throw new BoundaryError(401, 'authentication_required');
          });
          const denied = assert.rejects(waiting, { status: 401 });
          let observed = false;
          try {
            for (let attempt = 0; attempt < 200; attempt++) {
              const row = await store.pool.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename='quota_left' AND wait_event_type='Lock' AND wait_event='advisory'",
              );
              if (row.rowCount) {
                observed = true;
                break;
              }
              await new Promise((done) => setTimeout(done, 10));
            }
            expired = true;
          } finally {
            await lock.query('ROLLBACK');
          }
          assert(observed, 'observed waiting at reconciliation tenant advisory lock');
          await denied;
        } finally {
          lock.release();
        }
        assert.equal(
          (
            await store.pool.query('SELECT 1 FROM runtime_reconciliations WHERE request_id=$1', [
              unadmitted.requestId,
            ])
          ).rowCount,
          0,
        );
        const firstRequest = newRequest(first),
          firstReceipt = await ar.command(first.run.id, firstRequest);
        // A malformed protected binding fails readiness and fresh admission;
        // existing exact receipt identity does not depend on the policy.
        await store.pool.query(
          "UPDATE public.isnt_runtime_bindings SET value='{}' WHERE name='reconciliation-limits-v1'",
        );
        try {
          await assert.rejects(left.checkReady(), /runtime_reconciliation_limits_invalid/);
          assert.equal((await fetch(leftOrigin + '/health')).status, 503);
          await assert.rejects(rightReviewer.command(next1.run.id, newRequest(next1)), {
            status: 503,
          });
          assert.deepEqual(await rightReviewer.command(first.run.id, firstRequest), firstReceipt);
        } finally {
          await store.pool.query(
            "UPDATE public.isnt_runtime_bindings SET value=$1 WHERE name='reconciliation-limits-v1'",
            [JSON.stringify(limit)],
          );
        }
        await right.checkReady();
        const race = [
          { run: next1, client: ar, command: newRequest(next1) },
          { run: next2, client: rightReviewer, command: newRequest(next2) },
        ];
        const competing = await Promise.allSettled(
          race.map((x) => x.client.command(x.run.run.id, x.command)),
        );
        assert.equal(
          competing.filter((x) => x.status === 'fulfilled').length,
          1,
          'exactly one remaining tenant slot',
        );
        const acceptedIndex = competing.findIndex((x) => x.status === 'fulfilled'),
          deniedIndex = 1 - acceptedIndex;
        const winner = race[acceptedIndex]!,
          loser = race[deniedIndex]!;
        const rejected = competing[deniedIndex];
        assert(rejected?.status === 'rejected');
        assert.equal(rejected.reason.status, 429);
        assert.equal(rejected.reason.message, 'reconciliation_admission_limit');
        const accepted = competing[acceptedIndex];
        assert(accepted?.status === 'fulfilled');
        const winnerReceipt = accepted.value;
        const persisted = async () => {
          const ids = all.map((x) => x.run.id);
          const outboxRefs = await store.pool.query(
            "SELECT id,reference_id,dispatched,delivery_status FROM runtime_outbox WHERE kind='reconcile' AND reference_id IN (SELECT id FROM runtime_reconciliations WHERE run_id=ANY($1::uuid[])) ORDER BY id",
            [ids],
          );
          return {
            attempts: (
              await store.pool.query(
                'SELECT * FROM runtime_reconciliations WHERE run_id=ANY($1::uuid[]) ORDER BY id',
                [ids],
              )
            ).rows,
            outbox: outboxRefs.rows,
            events: (
              await store.pool.query(
                'SELECT * FROM runtime_events WHERE run_id=ANY($1::uuid[]) ORDER BY runtime_events.id',
                [ids],
              )
            ).rows,
            audit: (
              await store.pool.query(
                'SELECT * FROM runtime_audit WHERE run_id=ANY($1::uuid[]) ORDER BY id',
                [ids],
              )
            ).rows,
            effects: (
              await store.pool.query(
                'SELECT * FROM runtime_effects WHERE run_id=ANY($1::uuid[]) ORDER BY operation_id',
                [ids],
              )
            ).rows,
          };
        };
        const atCap = await persisted();
        assert.equal(atCap.attempts.length, 2);
        assert.equal(atCap.outbox.length, 2);
        const readCount = receiptReads;
        assert.deepEqual(await rightReviewer.command(first.run.id, firstRequest), firstReceipt);
        await assert.rejects(
          ar.command(first.run.id, { ...firstRequest, operationId: randomUUID() }),
          { status: 409 },
        );
        await assert.rejects(peerReviewer.command(first.run.id, firstRequest), { status: 409 });
        await assert.rejects(ar.command(loser.run.run.id, loser.command), {
          status: 429,
          message: 'reconciliation_admission_limit',
        });
        assert.deepEqual(await persisted(), atCap);
        assert.equal(receiptReads, readCount);
        await worker.reconcileReceipt(firstReceipt.commandId);
        await executor.dispatched('reconcile/' + firstReceipt.commandId);
        assert.deepEqual(
          (await ar.commandResult(first.run.id, firstReceipt.commandId)).reconciliation,
          { status: 'lookup_unavailable' },
        );
        assert.equal(receiptReads, readCount + 1);
        // A newly approved unrelated operation can recover its lost write ACK
        // through automatic receipt lookup even while manual admission is capped.
        receiptMode = 'reachable';
        const autoRun = await a.submit(submit()),
          auto = (await executor.get(autoRun.id)).input;
        await worker.prepare(auto);
        const autoApproval = await ar.command(autoRun.id, {
          version: 1,
          type: 'review.decide',
          requestId: randomUUID(),
          proposalDigest: auto.proposalDigest,
          decision: 'approve',
        });
        await worker.decide(auto, autoApproval.commandId);
        const autoOutcome = await worker.write(auto);
        assert.equal(autoOutcome.status, 'succeeded');
        await worker.transition(auto, autoOutcome.status, autoOutcome);
        await executor.dispatched('start/' + autoRun.id);
        await executor.dispatched('review/' + autoApproval.commandId);
        assert.equal(
          (
            await store.pool.query('SELECT 1 FROM runtime_reconciliations WHERE run_id=$1', [
              autoRun.id,
            ])
          ).rowCount,
          0,
        );
        assert.deepEqual(
          await (
            await fetch(targetUrl + '/stats/' + auto.tenantId + '/' + auto.operationId)
          ).json(),
          { effects: 1, dispatches: 1 },
        );
        receiptMode = 'unavailable';
        await assert.rejects(ar.command(first.run.id, newRequest(first)), {
          status: 429,
          message: 'reconciliation_admission_limit',
        });
        await store.pool.query(
          "UPDATE runtime_reconciliations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
          [winnerReceipt.commandId],
        );
        const beforeExpiredDenial = await persisted();
        await assert.rejects(winner.client.command(winner.run.run.id, newRequest(winner.run)), {
          status: 429,
          message: 'reconciliation_admission_limit',
        });
        assert.deepEqual(await persisted(), beforeExpiredDenial);
        const expiredItem = {
          id: 'reconcile/' + winnerReceipt.commandId,
          kind: 'reconcile' as const,
          reference_id: winnerReceipt.commandId,
          attempts: 0,
        };
        const evidence = await executor.outboxEvidence(expiredItem);
        assert.deepEqual(evidence, { status: 'rejected', reason: 'expired' });
        await executor.finishOutbox(expiredItem, evidence!);
        assert.equal(
          (await executor.reconciliation(winnerReceipt.commandId)).result?.status,
          'lookup_expired',
        );
        const otherReceipt = await br.command(different.run.id, newRequest(different));
        receiptMode = 'reachable';
        await worker.reconcileReceipt(otherReceipt.commandId);
        assert.equal(
          (await br.commandResult(different.run.id, otherReceipt.commandId)).reconciliation?.status,
          'receipt_found',
        );
        await store.pool.query(
          "UPDATE runtime_reconciliations SET created_at=clock_timestamp()-interval '1 hour 1 second' WHERE id=$1",
          [firstReceipt.commandId],
        );
        const later = await loser.client.command(loser.run.run.id, loser.command);
        await worker.reconcileReceipt(later.commandId);
        await executor.dispatched('reconcile/' + later.commandId);
        const recovered = await loser.client.commandResult(loser.run.run.id, later.commandId);
        assert.equal(recovered.reconciliation?.status, 'receipt_found');
        assert.deepEqual(await loser.client.command(loser.run.run.id, loser.command), later);
        for (const item of all) {
          const snapshot = await (item === different ? br : ar).get(item.run.id);
          assert.equal(snapshot.status, 'unknown');
          assert.deepEqual(snapshot.outcome, { kind: 'unknown' });
          assert.deepEqual(
            await (
              await fetch(
                targetUrl + '/stats/' + item.source.tenantId + '/' + item.source.operationId,
              )
            ).json(),
            { effects: 1, dispatches: 1 },
          );
        }
        assert.equal(dispatches, beforeWrites + all.length + 1);
        assert.equal(receiptReads, readCount + 4);
      },
    );
  },
);
