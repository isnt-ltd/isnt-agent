import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Store, scopedRunLimits } from '../../src/store';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import type { Principal } from '../../src/contracts';
import { RunService } from '../src/service';

const database = process.env.SCOPED_ADMISSION_LIMITS_TEST_DATABASE_URL;
const submit = () => ({
  version: 1 as const,
  requestId: randomUUID(),
  workflow: 'synthetic-update' as const,
  input: { value: 'controlled only', scenario: 'normal' as const },
});
const report = () => ({
  version: 1 as const,
  requestId: randomUUID(),
  workflow: 'document-report' as const,
  input: { sourceId: 'control-report', text: 'Record: record-001\nObserved value: v' },
});
const cancel = (expectedDigest: string) => ({
  version: 1 as const,
  type: 'run.cancel' as const,
  requestId: randomUUID(),
  expectedDigest,
});
const approve = (proposalDigest: string) => ({
  version: 1 as const,
  type: 'review.decide' as const,
  requestId: randomUUID(),
  proposalDigest,
  decision: 'approve' as const,
});

test(
  'immutable deployment admission limits govern protected pools and independent tenant capacities',
  { skip: !database, timeout: 30_000 },
  async (t) => {
    // This test owns a distinct disposable database with no existing binding.
    const owner = new Store(database!, 'scoped');
    t.after(() => owner.close());
    await new RunService(owner).init();
    const limits = { outstanding: 2, hourly: 4 };
    for (const invalid of [
      { outstanding: 0, hourly: 4 },
      { outstanding: 2, hourly: 0 },
      { outstanding: 1.5, hourly: 4 },
      { outstanding: 2, hourly: Infinity },
      { outstanding: scopedRunLimits.outstanding + 1, hourly: 4 },
      { outstanding: 2, hourly: scopedRunLimits.hourly + 1 },
      { outstanding: 2, hourly: 4, other: 1 },
    ])
      await assert.rejects(owner.bindAdmissionLimits(invalid), /runtime_admission_limits_invalid/);
    assert.equal(
      (
        await owner.pool.query(
          "SELECT 1 FROM public.isnt_runtime_bindings WHERE name='admission-limits-v1'",
        )
      ).rowCount,
      0,
    );
    await owner.bindAdmissionLimits(limits);
    await owner.bindAdmissionLimits({ hourly: 4, outstanding: 2 });
    await assert.rejects(
      owner.bindAdmissionLimits({ outstanding: 1, hourly: 4 }),
      /runtime_admission_limits_binding_mismatch/,
    );
    const canonical = JSON.stringify(limits);
    const bindingName = 'admission-limits-v1';
    assert.equal(
      (
        await owner.pool.query('SELECT value FROM public.isnt_runtime_bindings WHERE name=$1', [
          bindingName,
        ])
      ).rows[0]?.value,
      canonical,
    );
    const binding = {
      address: '127.0.0.1:7233',
      namespace: 'controlled-admission-limits',
      destination: 'http://127.0.0.1:1',
    };
    await owner.bindExecutor(binding.address, binding.namespace, binding.destination);
    const urls: Record<string, string> = {};
    for (const role of [
      'limits_tenant_a',
      'limits_tenant_b',
      'limits_executor',
      'limits_authority',
    ]) {
      const url = new URL(database!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      urls[role] = url.href;
    }
    const first: Principal = { tenantId: 'limits-a', actorId: 'limit-runner', role: 'runner' };
    const approver: Principal = { ...first, actorId: 'limit-reviewer', role: 'reviewer' };
    const second: Principal = { ...first, tenantId: 'limits-b' };
    await installScopedDatabaseBoundary(owner, {
      tenants: [
        { tenantId: first.tenantId, role: 'limits_tenant_a' },
        { tenantId: second.tenantId, role: 'limits_tenant_b' },
      ],
      executorRole: 'limits_executor',
      authorityRole: 'limits_authority',
    });
    const leftStore = await openScopedDatabase(urls.limits_tenant_a!, {
      kind: 'tenant',
      tenantId: first.tenantId,
    });
    t.after(() => leftStore.close());
    const rightStore = await openScopedDatabase(urls.limits_tenant_a!, {
      kind: 'tenant',
      tenantId: first.tenantId,
    });
    t.after(() => rightStore.close());
    const secondStore = await openScopedDatabase(urls.limits_tenant_b!, {
      kind: 'tenant',
      tenantId: second.tenantId,
    });
    t.after(() => secondStore.close());
    const executor = await openScopedExecutor(urls.limits_executor!, binding);
    t.after(() => executor.close());
    const authority = await openScopedDatabase(urls.limits_authority!, { kind: 'authority' });
    t.after(() => authority.close());
    for (const restricted of [leftStore, rightStore, secondStore, executor, authority]) {
      await assert.rejects(
        restricted.bindAdmissionLimits(limits),
        /runtime_admission_limits_owner_required/,
      );
      const privilege = (
        await restricted.pool.query(
          "SELECT has_table_privilege(current_user,'public.isnt_runtime_bindings','INSERT,UPDATE,DELETE') AS writable",
        )
      ).rows[0];
      assert.equal(privilege.writable, false);
    }
    // Omitting the access marker cannot promote the dedicated LOGIN into a
    // provisioning owner. PostgreSQL still enforces the actual table grants.
    const restrictedLogin = new Store(urls.limits_tenant_a!, 'scoped');
    t.after(() => restrictedLogin.close());
    await assert.rejects(restrictedLogin.bindAdmissionLimits(limits), { code: '42501' });
    const fixture = new Store(database!, 'fixture');
    t.after(() => fixture.close());
    await assert.rejects(
      fixture.bindAdmissionLimits(limits),
      /runtime_admission_limits_owner_required/,
    );
    const left = new RunService(leftStore),
      right = new RunService(rightStore),
      other = new RunService(secondStore);
    const exact = submit();
    const initial = (await left.submit(first, exact)).receipt;
    const others = [report(), submit(), report(), submit()];
    const attempts = await Promise.allSettled(
      others.map((command, i) => (i % 2 ? left : right).submit(first, command)),
    );
    const admitted = attempts.filter((result) => result.status === 'fulfilled');
    assert.equal(admitted.length, 1);
    for (const result of attempts)
      if (result.status === 'rejected') assert.equal(result.reason.status, 429);
    const pending = admitted[0]!.value.receipt;
    assert.deepEqual((await right.submit(first, exact)).receipt, initial);
    await assert.rejects(
      right.submit(first, { ...exact, input: { ...exact.input, value: 'changed' } }),
      { status: 409 },
    );
    const independent = report();
    const independentReceipt = (await other.submit(second, independent)).receipt;
    // Accepted but expired approval still consumes capacity until the executor
    // conclusively records that no pending effect can execute.
    const input = (await executor.get(initial.id)).input;
    await executor.transition(initial.id, 'awaiting_review', 'prepared');
    const approved = await right.command(initial.id, approver, approve(input.proposalDigest));
    await executor.applyDecision(input, approved.receipt.commandId);
    const expired = { ...input, expiresAt: Date.now() - 1 };
    await owner.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [initial.id, expired]);
    await owner.pool.query('UPDATE runtime_proposals SET input=$3 WHERE run_id=$1 AND digest=$2', [
      initial.id,
      input.proposalDigest,
      expired,
    ]);
    await assert.rejects(left.submit(first, report()), { status: 429 });
    // Cancelling a queued job frees outstanding, but not the rolling hourly bound.
    await left.command(
      pending.id,
      first,
      cancel((await leftStore.getExecution(pending.id)).current_digest),
    );
    for (let index = 0; index < 2; index++) {
      const accepted = (await right.submit(first, index === 0 ? report() : submit())).receipt;
      await left.command(
        accepted.id,
        first,
        cancel((await leftStore.getExecution(accepted.id)).current_digest),
      );
    }
    assert.equal((await executor.resolveReviewDeadline(expired)).decision, 'expired');
    const finalCounts = (
      await owner.pool.query(
        "SELECT count(*)::int AS hourly,count(*) FILTER(WHERE status IN ('admitted','awaiting_review','processing','approved'))::int AS outstanding FROM runtime_runs WHERE tenant_id=$1",
        [first.tenantId],
      )
    ).rows[0];
    assert.deepEqual(finalCounts, { hourly: 4, outstanding: 0 });
    await assert.rejects(right.submit(first, report()), { status: 429 });
    assert.deepEqual((await left.submit(first, exact)).receipt, initial);
    // Fault injection only in this disposable migration-owner database. Every
    // existing process reads the authoritative row per new admission; none can
    // silently fall back to a stale or malformed setting.
    for (const malformed of [
      'invalid json',
      '{}',
      '{"outstanding":0,"hourly":4}',
      '{"outstanding":2,"hourly":4,"extra":1}',
      '{"hourly":4,"outstanding":2}',
    ]) {
      await owner.pool.query('UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1', [
        bindingName,
        malformed,
      ]);
      await assert.rejects(secondStore.checkReady(), /runtime_admission_limits_invalid/);
      await assert.rejects(other.submit(second, report()), /runtime_admission_limits_invalid/);
      assert.deepEqual((await other.submit(second, independent)).receipt, independentReceipt);
      await assert.rejects(
        other.submit(second, { ...independent, input: { ...independent.input, text: 'changed' } }),
        { status: 409 },
      );
      assert.equal(
        (await owner.pool.query('SELECT 1 FROM runtime_runs WHERE tenant_id=$1', [second.tenantId]))
          .rowCount,
        1,
      );
    }
    await owner.pool.query('UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1', [
      bindingName,
      canonical,
    ]);
    await secondStore.checkReady();
    assert.equal((await other.submit(second, report())).created, true);
    await assert.rejects(other.submit(second, submit()), { status: 429 });
  },
);
