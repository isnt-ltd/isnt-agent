import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  Store,
  checkedScopedProductionPolicy,
  retirementJournalScope,
  scopedProductionPolicyName,
  scopedReportRetentionMaxMs,
  type ScopedProductionPolicy,
} from '../../src/store';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import {
  bindProductionPolicy,
  bindRetirementJournal,
  retireReport,
  retireReportBatch,
  retirementAnchor,
  type RetirementAnchor,
  type RetirementJournal,
  type RetirementRecord,
  type RetirementSnapshot,
} from '../../src/report-retirement';
import { buildReport } from '../../src/document-report';
import { digest, type Principal } from '../../src/contracts';
import { RunService } from '../src/service';

const database = process.env.SCOPED_PRODUCTION_POLICY_TEST_DATABASE_URL;
const expected = {
  address: '127.0.0.1:7233',
  namespace: 'production-policy-fixture',
  destination: 'http://127.0.0.1:1',
};
function setupPolicy() {
  const journalId = randomUUID();
  return {
    version: 1 as const,
    admission: { outstanding: 4, hourly: 20 },
    reconciliation: { hourly: 8 },
    model: { hourlyUnits: 100 },
    retention: {
      journalId,
      scope: retirementJournalScope(journalId, [
        { name: 'destination', value: expected.destination },
        { name: 'temporal', value: JSON.stringify([expected.address, expected.namespace]) },
      ]),
      retentionMs: 3600000,
    },
  };
}

test('production policy validation snapshots exact bounded host configuration', () => {
  const mutable = setupPolicy();
  const checked = checkedScopedProductionPolicy(mutable);
  assert.deepEqual(checked, mutable);
  for (const part of [
    checked,
    checked.admission,
    checked.reconciliation,
    checked.model,
    checked.retention,
  ])
    assert(Object.isFrozen(part));
  mutable.admission.hourly = 1;
  mutable.retention.retentionMs = 1;
  assert.equal(checked.admission.hourly, 20);
  assert.equal(checked.retention.retentionMs, 3600000);
  assert.equal(
    JSON.stringify(checked),
    JSON.stringify({
      version: 1,
      admission: { outstanding: 4, hourly: 20 },
      reconciliation: { hourly: 8 },
      model: { hourlyUnits: 100 },
      retention: checked.retention,
    }),
  );
  for (const invalid of [
    null,
    undefined,
    {},
    { ...checked, version: 2 },
    { ...checked, extra: true },
    { ...checked, admission: { outstanding: 0, hourly: 20 } },
    { ...checked, admission: { outstanding: 65, hourly: 20 } },
    { ...checked, reconciliation: { hourly: 121 } },
    { ...checked, model: {} },
    { ...checked, model: { hourlyUnits: Infinity } },
    { ...checked, retention: { ...checked.retention, journalId: 'wrong' } },
    { ...checked, retention: { ...checked.retention, scope: 'a'.repeat(64) + '\n' } },
    { ...checked, retention: { ...checked.retention, retentionMs: 0 } },
    {
      ...checked,
      retention: { ...checked.retention, retentionMs: scopedReportRetentionMaxMs + 1 },
    },
    { ...checked, retention: { ...checked.retention, retentionMs: 0.5 } },
    { ...checked, retention: { ...checked.retention, extra: true } },
    Object.create(checked),
    Object.defineProperty({ ...checked }, 'hidden', { value: true }),
    Object.defineProperty({ ...checked }, 'admission', {
      get: () => checked.admission,
      enumerable: true,
    }),
  ])
    assert.throws(
      () => checkedScopedProductionPolicy(invalid),
      /runtime_production_policy_invalid/,
    );
});

// Controlled journal adapter only: this test qualifies the runtime's TTL
// enforcement against an authoritative test snapshot, not journal durability.
class ControlledJournal implements RetirementJournal {
  snapshot: RetirementSnapshot;
  failAck = false;
  constructor(binding: { journalId: string; scope: string }) {
    this.snapshot = { ...binding, records: [] };
  }
  async readLatest() {
    return structuredClone(this.snapshot);
  }
  async append(expected: RetirementAnchor, intent: RetirementRecord) {
    assert.deepEqual(expected, retirementAnchor(this.snapshot));
    this.snapshot.records.push(structuredClone(intent));
    if (this.failAck) {
      this.failAck = false;
      throw new Error('controlled_intent_ack_loss');
    }
  }
}

test(
  'production policy binds exact protected admission, model, reconciliation and retention authority',
  {
    skip: !database,
    timeout: 30_000,
  },
  async (t) => {
    assert.equal(new URL(database!).pathname, '/scoped_production_policy_test');
    const owner = new Store(database!, 'scoped');
    const fixture = new Store(database!, 'fixture');
    t.after(async () => {
      await Promise.all([owner.close(), fixture.close()]);
    });
    await owner.assertNoProductionPolicy();
    await new RunService(owner).init();
    await owner.bindExecutor(expected.address, expected.namespace, expected.destination);
    const runner: Principal = {
      tenantId: 'production-policy-tenant',
      actorId: 'policy-runner',
      role: 'runner',
    };
    const roles = ['policy_tenant', 'policy_executor', 'policy_authority'];
    const urls = new Map<string, string>();
    for (const login of roles) {
      const url = new URL(database!);
      url.username = login;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${url.password}'`);
      urls.set(login, url.href);
    }
    await installScopedDatabaseBoundary(owner, {
      tenants: [{ tenantId: runner.tenantId, role: roles[0]! }],
      executorRole: roles[1]!,
      authorityRole: roles[2]!,
    });
    const policy = checkedScopedProductionPolicy(setupPolicy());
    const marker = async () =>
      (
        await owner.pool.query<{ value: string }>(
          'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
          [scopedProductionPolicyName],
        )
      ).rows[0]?.value;
    const mismatch = /runtime_production_policy_binding_mismatch/;
    // Every binding is required explicitly, even when the legacy defaults would
    // be sufficient. Provisioning cannot create a policy marker on partial data.
    await assert.rejects(bindProductionPolicy(owner, policy), mismatch);
    await owner.bindAdmissionLimits(policy.admission);
    await assert.rejects(bindProductionPolicy(owner, policy), mismatch);
    await owner.bindReconciliationLimits(policy.reconciliation);
    await assert.rejects(bindProductionPolicy(owner, policy), mismatch);
    await owner.bindModelReservationBudget(policy.model);
    await assert.rejects(bindProductionPolicy(owner, policy), mismatch);
    assert.equal(await marker(), undefined);
    const journalBinding = await bindRetirementJournal(owner, policy.retention.journalId);
    assert.deepEqual(journalBinding, {
      journalId: policy.retention.journalId,
      scope: policy.retention.scope,
    });
    await assert.rejects(
      bindProductionPolicy(owner, {
        ...policy,
        retention: { ...policy.retention, scope: digest('other deployment') },
      }),
      mismatch,
    );
    assert.equal(await marker(), undefined);
    await owner.assertNoProductionPolicy();
    await owner.checkReady(expected, {});
    await assert.rejects(owner.checkReady(expected, { policy }), mismatch);
    // Legacy low-level opening remains available before explicit provisioning.
    const tenant = await openScopedDatabase(urls.get(roles[0]!)!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    t.after(() => tenant.close());
    const executor = await openScopedExecutor(urls.get(roles[1]!)!, expected);
    t.after(() => executor.close());
    const unverified = new Store(urls.get(roles[0]!)!, 'scoped');
    t.after(() => unverified.close());
    for (const denied of [tenant, executor, unverified, fixture])
      await assert.rejects(bindProductionPolicy(denied, policy), /retirement_owner_required/);
    assert.equal(await marker(), undefined);

    const service = new RunService(tenant);
    const makeReport = async () => {
      const request = {
        version: 1 as const,
        requestId: randomUUID(),
        workflow: 'document-report' as const,
        input: {
          sourceId: 'controlled-policy',
          text: 'Controlled synthetic content without a record locator',
        },
      };
      const accepted = await service.submit(runner, request);
      assert(accepted.created);
      const runId = accepted.receipt.id;
      const row = await executor.getReport(runId);
      const claim = await executor.claimReport(runId, row.input.sourceDigest);
      assert(!claim.terminal);
      await executor.finishReport(claim.input, claim.epoch, buildReport(claim.input));
      await executor.dispatched('start/' + runId);
      return { runId, request, receipt: accepted.receipt };
    };
    const sqlNow = async () =>
      (
        await owner.pool.query<{ at: number }>(
          'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS at',
        )
      ).rows[0]!.at;
    const raw = async (runId: string) =>
      (await owner.pool.query('SELECT input,result FROM public.runtime_runs WHERE id=$1', [runId]))
        .rows[0];
    const journal = new ControlledJournal(journalBinding);
    const pending = await makeReport();
    journal.failAck = true;
    await assert.rejects(
      retireReport(owner, journal, {
        tenantId: runner.tenantId,
        runId: pending.runId,
        terminalBefore: await sqlNow(),
      }),
      /controlled_intent_ack_loss/,
    );
    assert.equal((await journal.readLatest()).records.length, 1);
    assert((await raw(pending.runId)).result);

    // Immutable marker binds the exact preconfigured policy and cannot change
    // the previously durable intent's authorization.
    await bindProductionPolicy(owner, policy);
    await bindProductionPolicy(owner, structuredClone(policy));
    assert.equal(await marker(), JSON.stringify(policy));
    await assert.rejects(
      bindProductionPolicy(owner, {
        ...policy,
        retention: { ...policy.retention, retentionMs: 2 * policy.retention.retentionMs },
      }),
      mismatch,
    );
    await assert.rejects(owner.assertNoProductionPolicy(), /runtime_production_policy_required/);
    await owner.checkReady(expected); // low-level maintenance compatibility
    for (const store of [owner, tenant, executor]) {
      await store.checkReady(expected, { policy });
      await assert.rejects(store.checkReady(expected, {}), /runtime_production_policy_required/);
      await assert.rejects(
        store.checkReady(expected, { policy: { ...policy, model: { hourlyUnits: 99 } } }),
        mismatch,
      );
    }
    await assert.rejects(
      fixture.checkReady(undefined, { policy }),
      /runtime_production_policy_requires_scoped/,
    );
    await assert.rejects(fixture.checkReady(undefined, {}), /runtime_production_policy_required/);
    const names = [
      'admission-limits-v1',
      'reconciliation-limits-v1',
      'model-reservation-budget-v1',
      'report-retirement-journal-v1',
      'temporal',
      'destination',
    ];
    for (const name of names) {
      const previous = (
        await owner.pool.query<{ value: string }>(
          'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
          [name],
        )
      ).rows[0]!.value;
      await owner.pool.query('DELETE FROM public.isnt_runtime_bindings WHERE name=$1', [name]);
      try {
        await assert.rejects(tenant.checkReady(expected, { policy }), mismatch);
        await assert.rejects(bindProductionPolicy(owner, policy), mismatch);
      } finally {
        await owner.pool.query(
          'INSERT INTO public.isnt_runtime_bindings(name,value) VALUES($1,$2)',
          [name, previous],
        );
      }
    }
    await owner.pool.query(
      "UPDATE public.isnt_runtime_bindings SET value='http://127.0.0.1:2' WHERE name='destination'",
    );
    try {
      await assert.rejects(tenant.checkReady(expected, { policy }), mismatch);
    } finally {
      await owner.pool.query(
        "UPDATE public.isnt_runtime_bindings SET value=$1 WHERE name='destination'",
        [expected.destination],
      );
    }
    await owner.pool.query('UPDATE public.isnt_runtime_bindings SET value=$1 WHERE name=$2', [
      '{"version":1}',
      scopedProductionPolicyName,
    ]);
    try {
      await assert.rejects(
        tenant.checkReady(expected, { policy }),
        /runtime_production_policy_invalid/,
      );
      await assert.rejects(tenant.checkReady(expected, {}), /runtime_production_policy_required/);
    } finally {
      await owner.pool.query('UPDATE public.isnt_runtime_bindings SET value=$1 WHERE name=$2', [
        JSON.stringify(policy),
        scopedProductionPolicyName,
      ]);
    }
    await owner.pool.query(
      'ALTER TABLE public.runtime_events ALTER COLUMN planned_model_units SET DEFAULT 0',
    );
    try {
      await assert.rejects(
        tenant.checkReady(expected, { policy }),
        /runtime_model_budget_schema_required/,
      );
    } finally {
      await owner.pool.query(
        'ALTER TABLE public.runtime_events ALTER COLUMN planned_model_units DROP DEFAULT',
      );
    }
    await tenant.checkReady(expected, { policy });

    const batch = {
      tenantId: runner.tenantId,
      retentionMs: policy.retention.retentionMs,
      limit: 2,
    };
    await assert.rejects(
      retireReportBatch(owner, journal, { ...batch, retentionMs: batch.retentionMs - 1 }),
      /retirement_batch_policy_mismatch/,
    );
    await assert.rejects(
      retireReportBatch(owner, journal, { ...batch, retentionMs: batch.retentionMs + 1 }),
      /retirement_batch_policy_mismatch/,
    );
    const recovery = await retireReportBatch(owner, journal, batch);
    assert.deepEqual(recovery.outcomes, [{ runId: pending.runId, outcome: 'retired' }]);
    assert.equal((await raw(pending.runId)).result, null);
    assert.equal((await journal.readLatest()).records.length, 1);
    assert.equal(
      (
        await retireReport(owner, journal, {
          tenantId: runner.tenantId,
          runId: pending.runId,
          terminalBefore: await sqlNow(),
        })
      ).applied,
      false,
    );
    // Fresh content cannot retire ahead of the policy cutoff even when the
    // owner supplies a broader terminalBefore or a shorter batch duration.
    const recent = await makeReport(),
      old = await makeReport(),
      batchOld = await makeReport();
    const recentOriginal = await raw(recent.runId);
    const oldOriginal = await raw(old.runId);
    for (const entry of [recent, old])
      await assert.rejects(
        retireReport(owner, journal, {
          tenantId: runner.tenantId,
          runId: entry.runId,
          terminalBefore: await sqlNow(),
        }),
        /retirement_not_eligible/,
      );
    await assert.rejects(
      retireReport(owner, journal, {
        tenantId: runner.tenantId,
        runId: recent.runId,
        terminalBefore: (await sqlNow()) - batch.retentionMs,
      }),
      /retirement_not_eligible/,
    );
    assert.deepEqual(await raw(recent.runId), recentOriginal);
    assert.deepEqual(await raw(old.runId), oldOriginal);
    assert.equal((await journal.readLatest()).records.length, 1);
    await owner.pool.query(
      "UPDATE public.runtime_events SET occurred_at=clock_timestamp()-interval '2 hours' WHERE run_id=ANY($1::uuid[]) AND source_key='terminal'",
      [[old.runId, batchOld.runId]],
    );
    assert.equal(
      (
        await retireReport(owner, journal, {
          tenantId: runner.tenantId,
          runId: old.runId,
          terminalBefore: (await sqlNow()) - batch.retentionMs,
        })
      ).applied,
      true,
    );
    assert.equal((await raw(old.runId)).result, null);
    const page = await retireReportBatch(owner, journal, batch);
    assert.deepEqual(page.outcomes, [{ runId: batchOld.runId, outcome: 'retired' }]);
    assert.equal((await raw(batchOld.runId)).result, null);
    assert.deepEqual(await raw(recent.runId), recentOriginal);
    assert.equal((await journal.readLatest()).records.length, 3);
    for (const entry of [pending, old, batchOld]) {
      assert.deepEqual(await service.submit(runner, entry.request), {
        created: false,
        receipt: entry.receipt,
      });
    }
  },
);
