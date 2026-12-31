import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { digest, identity, type EffectOutcome, type WorkflowInput } from '../src/contracts';
import { Store } from '../src/store';

// Explicit opt-in, real Postgres, disposable schema. Never dispatches an outbox.
test('effect completion authority in an isolated real Postgres schema', async t => {
  const connection = process.env.RUNTIME_TEST_DATABASE_URL;
  assert(connection, 'RUNTIME_TEST_DATABASE_URL is required; this suite must not silently skip');
  const admin = new Pool({connectionString:connection, max:1});
  const schema = 'effect_boundary_' + randomUUID().replaceAll('-', '');
  const scoped = new URL(connection);
  scoped.searchParams.set('options', '-csearch_path=' + schema);
  const store = new Store(scoped.toString());
  await admin.query(`CREATE SCHEMA ${schema}`);
  try {
    assert.equal((await store.pool.query('SELECT current_schema() AS schema')).rows[0].schema, schema);
    await store.init();
    const fixture = async () => {
      const {input} = await store.admit(identity('runner-a'), {
        version:1, type:'run.synthetic-update', requestId:randomUUID(), recordId:'record-001',
        value:'SYNTHETIC authority regression', safety:'idempotent', scenario:'normal',
      });
      // Isolate completion semantics; this is not an approval-path qualification.
      await store.pool.query("UPDATE runtime_runs SET status='approved' WHERE id=$1", [input.runId]);
      return input;
    };
    const success = (input:WorkflowInput, receiptId=1):EffectOutcome => ({status:'succeeded', receipt:{
      operationId:input.operationId, tenantId:input.tenantId, recordId:input.command.recordId,
      value:input.command.value, receiptId,
    }});
    const ledger = async (input:WorkflowInput) => ({
      effect:(await store.pool.query('SELECT run_id,tenant_id,status,epoch,result FROM runtime_effects WHERE operation_id=$1', [input.operationId])).rows[0],
      events:(await store.pool.query("SELECT type FROM runtime_events WHERE run_id=$1 AND source_key='effect/result'", [input.runId])).rows,
      audit:(await store.pool.query("SELECT action FROM runtime_audit WHERE run_id=$1 AND source_key='effect/result'", [input.runId])).rows,
    });

    await t.test('older claimant cannot return success while a newer claimant has no result', async () => {
      const input = await fixture();
      const old = await store.claimEffect(input), current = await store.claimEffect(input);
      assert.equal(current.epoch, old.epoch + 1);
      const before = await ledger(input);
      await assert.rejects(store.finishEffect(input, old.epoch, success(input)), {message:'stale_effect_completion'});
      assert.deepEqual(await ledger(input), before);
      assert.equal(before.effect.result, null);
      assert.equal(before.effect.status, 'dispatching');
      assert.deepEqual(before.events, []);
      assert.deepEqual(before.audit, []);
    });

    await t.test('authoritative unknown survives stale success; exact replay works; conflicting replay fails', async () => {
      const input = await fixture();
      const old = await store.claimEffect(input), current = await store.claimEffect(input);
      const unknown:EffectOutcome = {status:'unknown_external_result'};
      assert.deepEqual(await store.finishEffect(input, current.epoch, unknown), unknown);
      const before = await ledger(input);
      await assert.rejects(store.finishEffect(input, old.epoch, success(input)), {message:'stale_effect_completion'});
      assert.deepEqual(await store.finishEffect(input, current.epoch, unknown), before.effect.result);
      await assert.rejects(store.finishEffect(input, current.epoch, success(input)), {message:'effect_result_conflict'});
      assert.deepEqual(await ledger(input), before);
      assert.deepEqual(before.events, [{type:'unknown_external_result'}]);
      assert.deepEqual(before.audit, [{action:'unknown_external_result'}]);
    });

    await t.test('same-epoch success replay returns persisted receipt; a different receipt cannot replace it', async () => {
      const input = await fixture(), claim = await store.claimEffect(input);
      const outcome = success(input);
      assert.deepEqual(await store.finishEffect(input, claim.epoch, outcome, true), outcome);
      const before = await ledger(input);
      assert.deepEqual(await store.finishEffect(input, claim.epoch, structuredClone(outcome)), before.effect.result);
      await assert.rejects(store.finishEffect(input, claim.epoch, success(input, 2)), {message:'effect_result_conflict'});
      assert.deepEqual(await ledger(input), before);
      assert.deepEqual(before.events, [{type:'effect_reconciled'}]);
      assert.deepEqual(before.audit, [{action:'succeeded'}]);
    });

    await t.test('concurrent conflicting completions publish one persisted result and one audit/event', async () => {
      const input = await fixture(), claim = await store.claimEffect(input);
      const results = await Promise.allSettled([
        store.finishEffect(input, claim.epoch, success(input, 11)),
        store.finishEffect(input, claim.epoch, success(input, 12)),
      ]);
      const accepted = results.filter(r => r.status === 'fulfilled');
      const denied = results.filter(r => r.status === 'rejected');
      assert.equal(accepted.length, 1);
      assert.equal(denied.length, 1);
      assert.equal(denied[0]!.reason.message, 'effect_result_conflict');
      const persisted = await ledger(input);
      assert.deepEqual(persisted.effect.result, accepted[0]!.value);
      assert.deepEqual(persisted.events, [{type:'succeeded'}]);
      assert.deepEqual(persisted.audit, [{action:'succeeded'}]);
    });

    await t.test('run, tenant, operation and full input binding reject forged completions without writes', async () => {
      const input = await fixture(), other = await fixture(), claim = await store.claimEffect(input);
      const changedEffect = {...input.effect, value:'SYNTHETIC unauthorized value'};
      const forged:WorkflowInput[] = [
        {...input, runId:other.runId}, {...input, tenantId:'tenant-b'},
        {...input, operationId:other.operationId}, {...input, proposalDigest:'0'.repeat(64)},
        {...input, expiresAt:input.expiresAt + 1},
        {...input, command:{...input.command, value:'SYNTHETIC different input'}},
        {...input, effect:changedEffect, command:{...input.command, value:changedEffect.value}, proposalDigest:digest(changedEffect)},
      ];
      const before = await ledger(input), otherBefore = await ledger(other);
      for (const attempt of forged) {
        await assert.rejects(store.finishEffect(attempt, claim.epoch, success(input)), {message:'input_mismatch'});
        assert.deepEqual(await ledger(input), before);
        assert.deepEqual(await ledger(other), otherBefore);
      }
      await store.finishEffect(input, claim.epoch, success(input));
    });

    await t.test('persisted operation scope is checked by both claim and completion', async () => {
      for (const field of ['run_id', 'tenant_id'] as const) {
        const input = await fixture(), other = await fixture(), claim = await store.claimEffect(input);
        const replacement = field === 'run_id' ? other.runId : 'tenant-b';
        await store.pool.query(`UPDATE runtime_effects SET ${field}=$2 WHERE operation_id=$1`, [input.operationId, replacement]);
        const before = await ledger(input);
        await assert.rejects(store.claimEffect(input), {message:'input_mismatch'});
        await assert.rejects(store.finishEffect(input, claim.epoch, success(input)), {message:'input_mismatch'});
        assert.deepEqual(await ledger(input), before);
      }
    });

    await t.test('bad receipt scope/schema cannot become an authoritative completion', async () => {
      const input = await fixture(), claim = await store.claimEffect(input);
      const good = success(input);
      assert.equal(good.status, 'succeeded');
      if (good.status !== 'succeeded') throw new Error('test_fixture');
      const attempts:unknown[] = [
        {...good, receipt:{...good.receipt, operationId:randomUUID()}},
        {...good, receipt:{...good.receipt, tenantId:'tenant-b'}},
        {...good, receipt:{...good.receipt, value:'SYNTHETIC wrong receipt'}},
        {...good, receipt:{...good.receipt, recordId:'record-other'}},
        {status:'succeeded', receipt:{operationId:input.operationId}},
        {status:'not-a-result'},
      ];
      const before = await ledger(input);
      for (const attempt of attempts) {
        await assert.rejects(store.finishEffect(input, claim.epoch, attempt as EffectOutcome));
        assert.deepEqual(await ledger(input), before);
      }
      await store.finishEffect(input, claim.epoch, good);
    });

    await t.test('unclaimed epoch zero and invalid epochs cannot complete an effect', async () => {
      const input = await fixture(), before = await ledger(input);
      for (const epoch of [0, -1, NaN, 1.5]) await assert.rejects(store.finishEffect(input, epoch, success(input)));
      assert.deepEqual(await ledger(input), before);
    });
  } finally {
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    assert.equal((await admin.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount, 0);
    await admin.end();
  }
});
