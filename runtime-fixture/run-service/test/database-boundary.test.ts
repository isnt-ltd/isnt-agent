import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { BoundaryError, type Principal } from '../../src/contracts';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
  readScopedOperationalSnapshot,
  scopedOperationalSnapshotCap,
} from '../../src/database-boundary';
import { Store } from '../../src/store';
import { createRunApi } from '../src/api';
import { runSharedApi } from '../src/main';
import { RunService } from '../src/service';

const database = process.env.SCOPED_RLS_TEST_DATABASE_URL;
const first: Principal = { role: 'runner', tenantId: 'north-division_17', actorId: 'originator' };
const second: Principal = { ...first, tenantId: 'east-region_22' };
const reviewer: Principal = { ...first, role: 'reviewer', actorId: 'independent' };
const submit = () => ({
  version: 1 as const,
  workflow: 'synthetic-update' as const,
  requestId: randomUUID(),
  input: { value: 'bounded change', scenario: 'normal' as const },
});

test(
  'tenant login and local transaction context jointly protect shared rows and replay',
  { skip: !database, timeout: 20_000 },
  async (t) => {
    const owner = new Store(database!, 'scoped');
    t.after(() => owner.close());
    await new RunService(owner).init();
    await owner.bindExecutor('127.0.0.1:7233', 'isolated', 'http://127.0.0.1:8092');
    const urls: Record<string, string> = {};
    for (const role of ['tenant_a_api', 'tenant_b_api', 'execution_worker', 'identity_host']) {
      const url = new URL(database!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      urls[role] = url.href;
    }
    const config = {
      tenants: [
        { tenantId: first.tenantId, role: 'tenant_a_api' },
        { tenantId: second.tenantId, role: 'tenant_b_api' },
      ],
      executorRole: 'execution_worker',
      authorityRole: 'identity_host',
    };
    await assert.rejects(
      installScopedDatabaseBoundary(owner, { ...config, executorRole: 'fixture' }),
      /unsafe_runtime_role/,
    );
    await assert.rejects(
      installScopedDatabaseBoundary(owner, {
        ...config,
        tenants: [{ tenantId: '../other', role: 'tenant_a_api' }],
      }),
      /invalid_database_installation/,
    );
    await owner.pool.query('GRANT UPDATE ON runtime_runs TO tenant_a_api');
    await assert.rejects(
      installScopedDatabaseBoundary(owner, config),
      /runtime_role_already_privileged/,
    );
    await owner.pool.query('REVOKE UPDATE ON runtime_runs FROM tenant_a_api');
    await installScopedDatabaseBoundary(owner, config);
    await assert.rejects(
      openScopedDatabase(urls.tenant_a_api!, { kind: 'tenant', tenantId: second.tenantId }),
      /runtime_role_mismatch/,
    );
    await assert.rejects(
      openScopedDatabase(urls.execution_worker!, { kind: 'tenant', tenantId: first.tenantId }),
      /runtime_role_mismatch/,
    );
    const authority = await openScopedDatabase(urls.identity_host!, { kind: 'authority' });
    t.after(() => authority.close());
    const a = await openScopedDatabase(urls.tenant_a_api!, {
      kind: 'tenant',
      tenantId: first.tenantId,
    });
    t.after(() => a.close());
    const b = await openScopedDatabase(urls.tenant_b_api!, {
      kind: 'tenant',
      tenantId: second.tenantId,
    });
    t.after(() => b.close());
    const bound = {
      address: '127.0.0.1:7233',
      namespace: 'isolated',
      destination: 'http://127.0.0.1:8092',
    };
    await assert.rejects(
      openScopedExecutor(urls.execution_worker!, { ...bound, namespace: 'wrong' }),
      /runtime_executor_binding_mismatch/,
    );
    await assert.rejects(
      openScopedExecutor(urls.execution_worker!, {
        ...bound,
        destination: 'http://127.0.0.1:8093',
      }),
      /runtime_executor_binding_mismatch/,
    );
    await assert.rejects(openScopedExecutor(urls.tenant_a_api!, bound), /runtime_role_mismatch/);
    const executor = await openScopedExecutor(urls.execution_worker!, bound);
    t.after(() => executor.close());
    const serviceA = new RunService(a),
      serviceB = new RunService(b);
    const auth = { resolve: () => ({ principal: first, expiresAt: Date.now() + 30_000 }) };
    assert.throws(
      () => createRunApi(new Map([[first.tenantId, serviceB]]), { auth }),
      /tenant_service_mismatch/,
    );
    assert.throws(
      () => createRunApi(new Map([[first.tenantId, new RunService(executor)]]), { auth }),
      /tenant_service_mismatch/,
    );
    const one = (await serviceA.submit(first, submit())).receipt;
    const two = (await serviceB.submit(second, submit())).receipt;

    await t.test(
      'authoritative executor operational snapshot is bounded, aggregate-only and fails closed',
      async () => {
        await assert.rejects(
          readScopedOperationalSnapshot(a),
          /verified_runtime_executor_required/,
        );
        await assert.rejects(
          readScopedOperationalSnapshot(authority),
          /verified_runtime_executor_required/,
        );
        await assert.rejects(
          readScopedOperationalSnapshot(owner),
          /verified_runtime_executor_required/,
        );
        const initial = await readScopedOperationalSnapshot(executor);
        assert.equal(initial.status, 'available');
        if (initial.status !== 'available') assert.fail('snapshot missing');
        assert.equal(initial.runs.admitted, 2);
        assert.equal(initial.delivery.pending, 2);
        assert.equal(initial.delivery.readyStarts, 2);
        assert.equal(initial.delivery.readyCommands, 0);
        assert.equal(initial.runs.unknownExternalResult, 0);
        assert.equal(initial.effects.dispatching, 0);
        const original = await owner.pool.query('SELECT id,next_attempt_at FROM runtime_outbox');
        try {
          // Controlled crash-boundary persisted states; no real effect or dispatch.
          await owner.pool.query(
            "UPDATE runtime_runs SET status='approved',recovery_state='unconfirmed' WHERE id=$1",
            [one.id],
          );
          await owner.pool.query(
            "UPDATE runtime_runs SET status='unknown_external_result' WHERE id=$1",
            [two.id],
          );
          await owner.pool.query(
            "UPDATE runtime_effects SET status='dispatching' WHERE run_id=$1",
            [one.id],
          );
          await owner.pool.query(
            "UPDATE runtime_effects SET status='unknown_external_result' WHERE run_id=$1",
            [two.id],
          );
          await owner.pool.query(
            "UPDATE runtime_outbox SET next_attempt_at=statement_timestamp()-interval '40 seconds' WHERE reference_id=$1",
            [one.id],
          );
          await owner.pool.query(
            "UPDATE runtime_outbox SET next_attempt_at=statement_timestamp()+interval '1 hour' WHERE reference_id=$1",
            [two.id],
          );
          await owner.pool.query(
            "INSERT INTO runtime_outbox(id,kind,reference_id) VALUES('operations-probe','review',$1)",
            [one.id],
          );
          const snapshot = await readScopedOperationalSnapshot(executor);
          if (snapshot.status !== 'available') assert.fail('snapshot missing');
          assert.deepEqual(snapshot.runs, {
            admitted: 0,
            processing: 0,
            awaitingReview: 0,
            approved: 1,
            approvedUnconfirmed: 1,
            approvedRecoveryDue: 1,
            unknownExternalResult: 1,
          });
          assert.deepEqual(snapshot.effects, { dispatching: 1, unknownExternalResult: 1 });
          assert.equal(snapshot.delivery.pending, 3);
          assert.equal(snapshot.delivery.readyStarts, 1);
          assert.equal(snapshot.delivery.readyCommands, 1);
          assert.equal(snapshot.delivery.delayed, 1);
          assert(snapshot.delivery.oldestReadyAgeMs! >= 40_000);
          assert(!JSON.stringify(snapshot).includes(one.id));
          assert(!JSON.stringify(snapshot).includes(first.tenantId));
          await owner.pool.query(
            "INSERT INTO runtime_outbox(id,kind,reference_id) SELECT 'operations-cap/'||i,'review',$1 FROM generate_series(1,$2) AS i",
            [one.id, scopedOperationalSnapshotCap + 1],
          );
          assert.deepEqual(await readScopedOperationalSnapshot(executor), {
            status: 'capped',
            cap: scopedOperationalSnapshotCap,
            sources: ['delivery'],
          });
        } finally {
          await owner.pool.query(
            "DELETE FROM runtime_outbox WHERE id='operations-probe' OR id LIKE 'operations-cap/%'",
          );
          await owner.pool.query(
            "UPDATE runtime_runs SET status='admitted',recovery_state='pending' WHERE id=ANY($1)",
            [[one.id, two.id]],
          );
          await owner.pool.query(
            "UPDATE runtime_effects SET status='pending' WHERE run_id=ANY($1)",
            [[one.id, two.id]],
          );
          for (const row of original.rows)
            await owner.pool.query('UPDATE runtime_outbox SET next_attempt_at=$2 WHERE id=$1', [
              row.id,
              row.next_attempt_at,
            ]);
        }
        // Actual database lock failure, not a fake zero or cached prior aggregate.
        await owner.tx(async (connection) => {
          await connection.query('LOCK TABLE runtime_runs IN ACCESS EXCLUSIVE MODE');
          assert.deepEqual(await readScopedOperationalSnapshot(executor), {
            status: 'unavailable',
          });
        });
        const recovered = await readScopedOperationalSnapshot(executor);
        assert.equal(recovered.status, 'available');
        if (recovered.status === 'available') assert.equal(recovered.runs.admitted, 2);
      },
    );
    await t.test(
      'explicit HTTPS gateway authority keeps the protected host identity and tenant boundary',
      async (gatewayTest) => {
        const publicOrigin = 'https://agent.example.invalid:8443';
        const publicHost = new URL(publicOrigin).host;
        const tokenA = randomBytes(32).toString('base64url');
        const tokenB = randomBytes(32).toString('base64url');
        let resolutions = 0;
        const gatewayAuth: NonNullable<Parameters<typeof createRunApi>[1]>['auth'] = {
          resolve(req) {
            resolutions++;
            const principal =
              req.headers.authorization === `Bearer ${tokenA}`
                ? first
                : req.headers.authorization === `Bearer ${tokenB}`
                  ? second
                  : undefined;
            if (!principal) throw new BoundaryError(401, 'authentication_required');
            return { principal, expiresAt: Date.now() + 30_000 };
          },
        };
        const services = new Map([
          [first.tenantId, serviceA],
          [second.tenantId, serviceB],
        ]);
        assert.throws(
          () =>
            createRunApi(new RunService(owner), {
              auth: gatewayAuth,
              trustedHttpsOrigin: publicOrigin,
            }),
          /trusted_https_requires_tenant_services/,
        );
        assert.throws(
          () =>
            createRunApi(services, {
              auth: gatewayAuth,
              trustedHttpsOrigin: 'http://agent.example.invalid',
            }),
          /invalid_trusted_https_origin/,
        );
        await assert.rejects(
          runSharedApi(
            { trustedHttpsOrigin: publicOrigin },
            {
              RUN_SERVICE_MODE: 'scoped',
              TEMPORAL_ADDRESS: bound.address,
              TEMPORAL_NAMESPACE: bound.namespace,
              RUNTIME_DATABASE_ACCESS: 'tenant-map',
              RUNTIME_DATABASE_TENANT_URLS: JSON.stringify([
                { tenantId: first.tenantId, url: urls.tenant_a_api },
                { tenantId: second.tenantId, url: urls.tenant_b_api },
              ]),
            },
          ),
          /trusted_https_requires_host_identity_and_tenant_map/,
        );
        const gateway = createRunApi(services, {
          auth: gatewayAuth,
          trustedHttpsOrigin: publicOrigin,
        });
        gateway.listen(0, '127.0.0.1');
        await once(gateway, 'listening');
        gatewayTest.after(async () => {
          gateway.closeAllConnections();
          await new Promise<void>((resolve) => gateway.close(() => resolve()));
        });
        const listening = gateway.address();
        assert(listening && typeof listening !== 'string');
        // Only a disposable local upstream is contacted. Host and Origin model the
        // already-established HTTPS origin a deployment-owned gateway preserves.
        const call = (path: string, headers: Record<string, string>) =>
          new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
            const req = request(
              { hostname: '127.0.0.1', port: listening.port, path, headers, method: 'GET' },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                res.on('end', () => {
                  try {
                    resolve({
                      status: res.statusCode,
                      body: JSON.parse(Buffer.concat(chunks).toString()),
                    });
                  } catch (error) {
                    reject(error);
                  }
                });
              },
            );
            req.on('error', reject);
            req.setTimeout(4000, () => req.destroy(new Error('gateway_fixture_timeout')));
            req.end();
          });
        const scopedHeaders = {
          host: publicHost,
          origin: publicOrigin,
          authorization: `Bearer ${tokenA}`,
        };
        const session = await call('/v1/session', scopedHeaders);
        assert.equal(session.status, 200);
        assert.deepEqual((session.body as { principal: Principal }).principal, first);
        assert.equal((await call('/v1/runs/' + one.id, scopedHeaders)).status, 200);
        assert.equal((await call('/v1/runs/' + two.id, scopedHeaders)).status, 404);
        assert.equal(
          (
            await call('/v1/runs/' + two.id, {
              host: publicHost,
              authorization: `Bearer ${tokenB}`,
            })
          ).status,
          200,
        );
        const beforeDenied = resolutions;
        for (const headers of [
          { ...scopedHeaders, host: 'other.example.invalid' },
          { ...scopedHeaders, origin: 'https://other.example.invalid' },
          { ...scopedHeaders, origin: '' },
          {
            ...scopedHeaders,
            host: '127.0.0.1',
            'x-forwarded-host': publicHost,
            'x-forwarded-proto': 'https',
          },
        ])
          assert.deepEqual(await call('/v1/session', headers), {
            status: 403,
            body: { error: 'trusted_https_origin_required' },
          });
        assert.deepEqual(await call(publicOrigin + '/v1/session', scopedHeaders), {
          status: 403,
          body: { error: 'trusted_https_origin_required' },
        });
        assert.equal(resolutions, beforeDenied);
        assert.equal((await call('/v1/session', { host: publicHost })).status, 401);
        assert.equal(
          (
            await call('/v1/session', {
              ...scopedHeaders,
              'x-fixture-identity': 'fixture-runner-a',
            })
          ).status,
          403,
        );
      },
    );
    for (const table of [
      'runtime_runs',
      'runtime_effects',
      'runtime_outbox',
      'shared_runs',
      'runtime_events',
      'runtime_proposals',
      'runtime_audit',
    ]) {
      assert.equal(
        (await a.pool.query('SELECT * FROM ' + table)).rowCount,
        0,
        table + ' must deny absent context',
      );
      assert.equal(
        (await a.db.query('SELECT * FROM ' + table)).rowCount,
        1,
        table + ' must expose one tenant',
      );
      assert.equal(
        (await executor.db.query('SELECT * FROM ' + table)).rowCount,
        2,
        table + ' executor access',
      );
    }
    const pid = await a.tx(async (c) => {
      await c.query("SELECT set_config('isnt.tenant','east-region_22',true)");
      assert.equal((await c.query('SELECT * FROM runtime_runs')).rowCount, 0);
      return (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    });
    const reused = await a.pool.query(
      "SELECT pg_backend_pid() AS pid,nullif(current_setting('isnt.tenant',true),'') AS tenant",
    );
    assert.deepEqual(reused.rows, [{ pid, tenant: null }]);
    const forbidden = { code: '42501' };
    await assert.rejects(
      a.tx((c) =>
        c.query("INSERT INTO runtime_events(run_id,source_key,type) VALUES($1,'wrong','test')", [
          two.id,
        ]),
      ),
      forbidden,
    );
    assert.equal((await a.pool.query('SELECT * FROM runtime_runs')).rowCount, 0);
    await assert.rejects(a.db.query('UPDATE runtime_outbox SET dispatched=true'), forbidden);
    await assert.rejects(a.db.query("UPDATE runtime_effects SET result='{}'"), forbidden);
    await assert.rejects(a.db.query('SET ROLE execution_worker'), forbidden);
    await assert.rejects(
      a.db.query('CREATE POLICY unexpected ON runtime_runs USING(true)'),
      forbidden,
    );
    await assert.rejects(
      a.db.query('INSERT INTO runtime_effects(operation_id,run_id,tenant_id) VALUES($1,$2,$3)', [
        randomUUID(),
        two.id,
        first.tenantId,
      ]),
      forbidden,
    );
    await assert.rejects(
      a.db.query('ALTER TABLE runtime_runs DISABLE ROW LEVEL SECURITY'),
      forbidden,
    );
    await assert.rejects(
      a.db.query("UPDATE isnt_runtime_roles SET tenant_id='tenant-b'"),
      forbidden,
    );
    assert.equal((await a.db.query('SELECT * FROM isnt_runtime_roles')).rowCount, 1);
    await assert.rejects(a.revokeRole(first), forbidden);
    await assert.rejects(executor.revokeRole(first), forbidden);
    await assert.rejects(
      executor.db.query('UPDATE runtime_runs SET principal=principal'),
      forbidden,
    );
    await assert.rejects(
      executor.db.query('UPDATE runtime_outbox SET reference_id=reference_id'),
      forbidden,
    );
    await assert.rejects(authority.db.query('SELECT * FROM runtime_runs'), forbidden);
    await assert.rejects(a.db.query("UPDATE runtime_runs SET status='approved'"), forbidden);
    await assert.rejects(a.db.query("UPDATE runtime_effects SET status='succeeded'"), forbidden);
    await assert.rejects(
      a.db.query("INSERT INTO runtime_outbox(id,kind,reference_id) VALUES('wrong','start',$1)", [
        two.id,
      ]),
      forbidden,
    );
    await assert.rejects(serviceA.snapshot(two.id, first), { status: 404 });
    await assert.rejects(serviceA.submit(second, submit()), forbidden);
    assert.deepEqual(
      (await serviceA.list(first)).runs.map((item) => item.id),
      [one.id],
    );
    await executor.transition(one.id, 'awaiting_review', 'prepared');
    const before = (await executor.get(one.id)).input;
    const revision = await serviceA.command(one.id, first, {
      version: 1,
      type: 'proposal.revise',
      requestId: randomUUID(),
      expectedDigest: before.proposalDigest,
      nextValue: 'reviewed revision',
    });
    await executor.applyRevision(before, revision.receipt.commandId);
    await executor.dispatched('revise/' + revision.receipt.commandId);
    assert.equal((await b.db.query('SELECT * FROM runtime_revisions')).rowCount, 0);
    const { input } = await executor.revision(revision.receipt.commandId);
    const decision = await serviceA.command(one.id, reviewer, {
      version: 1,
      type: 'review.decide',
      decision: 'approve',
      requestId: randomUUID(),
      proposalDigest: input.proposalDigest,
    });
    assert.equal(await executor.applyDecision(input, decision.receipt.commandId), 'approve');
    const current = await executor.revision(revision.receipt.commandId);
    assert.equal((await executor.claimEffect(current.input)).prior, 'pending');
    assert.equal((await b.db.query('SELECT * FROM runtime_decisions')).rowCount, 0);
    const api = createRunApi(new Map([[first.tenantId, serviceA]]), { auth });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    t.after(() => {
      api.closeAllConnections();
      api.close();
    });
    const address = api.address();
    assert(address && typeof address !== 'string');
    const get = (path: string) => fetch('http://127.0.0.1:' + address.port + path);
    assert.equal((await get('/v1/runs/' + one.id)).status, 200);
    assert.equal((await get('/v1/runs/' + two.id + '/events')).status, 404);
    assert.equal(await authority.revokeRole(first), true);
    assert.equal((await get('/v1/runs')).status, 403);
    auth.resolve = () => ({ principal: second, expiresAt: Date.now() + 30_000 });
    assert.equal((await get('/v1/runs')).status, 403);
    async function rejectedAtOpen(reason: RegExp) {
      await assert.rejects(async () => {
        const unexpected = await openScopedDatabase(urls.tenant_a_api!, {
          kind: 'tenant',
          tenantId: first.tenantId,
        });
        await unexpected.close();
      }, reason);
    }
    await assert.rejects(a.db.query("UPDATE isnt_runtime_roles SET fingerprint='fake'"), forbidden);
    await assert.rejects(
      authority.db.query("UPDATE isnt_runtime_roles SET fingerprint='fake'"),
      forbidden,
    );
    await assert.rejects(
      executor.db.query("UPDATE isnt_runtime_roles SET fingerprint='fake'"),
      forbidden,
    );
    for (const [grant, object] of [
      ['UPDATE(result)', 'TABLE runtime_runs'],
      ['DELETE', 'TABLE runtime_events'],
      ['UPDATE', 'SEQUENCE runtime_events_id_seq'],
    ]) {
      await owner.pool.query(`GRANT ${grant} ON ${object} TO tenant_a_api`);
      await rejectedAtOpen(/runtime_policy_mismatch/);
      await owner.pool.query(`REVOKE ${grant} ON ${object} FROM tenant_a_api`);
    }
    await owner.pool.query('ALTER TABLE public.isnt_runtime_roles NO FORCE ROW LEVEL SECURITY');
    await rejectedAtOpen(/runtime_rls_required/);
    await owner.pool.query('ALTER TABLE public.isnt_runtime_roles FORCE ROW LEVEL SECURITY');
    await owner.pool.query('ALTER POLICY login_binding ON public.isnt_runtime_roles USING(true)');
    await rejectedAtOpen(/runtime_policy_mismatch/);
    await owner.pool.query(
      'ALTER POLICY login_binding ON public.isnt_runtime_roles USING(login=current_user)',
    );
    const clean = await openScopedDatabase(urls.tenant_a_api!, {
      kind: 'tenant',
      tenantId: first.tenantId,
    });
    await clean.close();
    const {
      rows: [policy],
    } = await owner.pool.query(`SELECT qual,with_check FROM pg_policies
      WHERE schemaname='public' AND tablename='runtime_runs' AND policyname='tenant_2'`);
    await owner.pool.query(
      'ALTER POLICY tenant_2 ON public.runtime_runs USING(true) WITH CHECK(true)',
    );
    await rejectedAtOpen(/runtime_policy_mismatch/);
    await owner.pool.query(
      `ALTER POLICY tenant_2 ON public.runtime_runs USING(${policy.qual}) WITH CHECK(${policy.with_check})`,
    );
    const restored = await openScopedDatabase(urls.tenant_a_api!, {
      kind: 'tenant',
      tenantId: first.tenantId,
    });
    await restored.close();
    await owner.pool.query(
      'CREATE POLICY accidental_world_read ON public.runtime_events FOR SELECT USING(true)',
    );
    await assert.rejects(
      openScopedDatabase(urls.tenant_a_api!, { kind: 'tenant', tenantId: first.tenantId }),
      /runtime_policy_mismatch/,
    );
  },
);
