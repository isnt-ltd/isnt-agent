import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { WorkflowIdReusePolicy } from '@temporalio/common';
import { type Principal, workflowId } from '../../src/contracts';
import { Store } from '../../src/store';
import { dispatcher } from '../src/dispatch';
import { RunService } from '../src/service';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const database = process.env.SCOPED_START_RECOVERY_TEST_DATABASE_URL;
const owner: Principal = { tenantId: 'lease-tenant', actorId: 'lease-owner', role: 'runner' };

// A controlled scheduler accepts one logical start but holds the first RPC reply.
// A replacement dispatcher must reclaim the actual persisted lease without
// editing its timestamps. The original reply remains held through reconciliation.
test(
  'an accepted start with an abandoned acknowledgement is recoverable within 15 seconds',
  { skip: !database, timeout: 25000 },
  async (t) => {
    const store = new Store(database!, 'scoped');
    const replacementStore = new Store(database!, 'scoped');
    t.after(async () => Promise.all([store.close(), replacementStore.close()]));
    const service = new RunService(store);
    await service.init();
    const command = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'synthetic-update' as const,
      input: { value: 'lease test', scenario: 'normal' as const },
    };
    const { receipt } = await service.submit(owner, command);
    const input = (await store.get(receipt.id)).input;
    const outboxId = 'start/' + receipt.id;
    const readDelivery = async () =>
      (
        await store.pool.query<{
          attempts: number;
          dispatched: boolean;
          delivery_status: string;
          delivery_reason: string | null;
          start_attempted: boolean;
          lease_ms: number;
        }>(
          `SELECT attempts,dispatched,delivery_status,delivery_reason,start_attempted,
       (extract(epoch from (next_attempt_at-last_attempt_at))*1000)::float8 AS lease_ms
      FROM runtime_outbox WHERE id=$1`,
          [outboxId],
        )
      ).rows[0]!;
    const accepted = deferred();
    const reply = deferred();
    const executions = new Set<string>();
    let rpcAttempts = 0;
    const scheduler = {
      withDeadline: (_deadline: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_signal: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { workflowId: string; workflowIdReusePolicy: unknown }) {
          assert.equal(options.workflowId, workflowId(input));
          assert.equal(options.workflowIdReusePolicy, WorkflowIdReusePolicy.REJECT_DUPLICATE);
          rpcAttempts++;
          if (executions.has(options.workflowId))
            throw new WorkflowExecutionAlreadyStartedError(
              'controlled duplicate start',
              options.workflowId,
              name,
            );
          executions.add(options.workflowId);
          accepted.resolve();
          await reply.promise;
        },
      },
    } as unknown as Client;
    const original = dispatcher(service, scheduler)();
    try {
      await Promise.race([
        accepted.promise,
        delay(3000).then(() => {
          throw Error('controlled start did not reach acceptance');
        }),
      ]);
      const first = await readDelivery();
      assert.equal(first.attempts, 1);
      assert.equal(first.dispatched, false);
      assert.equal(first.start_attempted, true);
      const replacementService = new RunService(replacementStore);
      const recovered = dispatcher(replacementService, scheduler);
      const began = performance.now();
      await recovered();
      assert.equal(
        (await readDelivery()).attempts,
        1,
        'a live lease must prevent immediate reclaim',
      );
      let observed = await readDelivery();
      while (!observed.dispatched && performance.now() - began < 15000) {
        await delay(100);
        await recovered();
        observed = await readDelivery();
      }
      const elapsed = performance.now() - began;
      console.log(
        JSON.stringify({
          event: 'controlled_start_lease_recovery',
          leaseMs: first.lease_ms,
          recoveryMs: Math.round(elapsed),
          reclaimed: observed.dispatched,
          rpcAttempts,
          logicalExecutions: executions.size,
        }),
      );
      assert(
        observed.dispatched && elapsed <= 15000,
        'accepted start did not recover within the ADR deadline',
      );
      assert(Math.abs(first.lease_ms - 8000) < 1000, 'scoped start lease is eight seconds');
      assert.equal(observed.attempts, 2);
      assert.equal(observed.delivery_status, 'applied');
      assert.equal(rpcAttempts, 2);
      assert.equal(executions.size, 1);
      await store.finishOutbox(
        { id: outboxId, kind: 'start', reference_id: receipt.id, attempts: 1 },
        { status: 'rejected', reason: 'late controlled reply' },
      );
      reply.resolve();
      await original;
      assert.deepEqual(
        await readDelivery(),
        observed,
        'stale reply cannot overwrite the recovered delivery',
      );
      const retry = await replacementService.submit(owner, command);
      assert.equal(retry.created, false);
      assert.deepEqual(retry.receipt, receipt);
      await assert.rejects(
        replacementService.submit(owner, {
          ...command,
          input: { ...command.input, value: 'changed' },
        }),
        { status: 409 },
      );
      const effect = (
        await store.pool.query(
          'SELECT operation_id,status,epoch,result FROM runtime_effects WHERE run_id=$1',
          [receipt.id],
        )
      ).rows;
      assert.deepEqual(effect, [
        { operation_id: input.operationId, status: 'pending', epoch: 0, result: null },
      ]);
      assert.equal(
        (await store.pool.query('SELECT 1 FROM runtime_decisions WHERE run_id=$1', [receipt.id]))
          .rowCount,
        0,
      );
      await store.transition(receipt.id, 'awaiting_review', 'prepared');
      const review = await service.command(
        receipt.id,
        { ...owner, actorId: 'lease-reviewer', role: 'reviewer' },
        {
          version: 1,
          type: 'review.decide',
          requestId: randomUUID(),
          proposalDigest: input.proposalDigest,
          decision: 'approve',
        },
      );
      const [commandLease] = await store.claimOutbox(1, 'command');
      assert.equal(commandLease?.reference_id, review.receipt.commandId);
      const leaseMs = (
        await store.pool.query<{ ms: number }>(
          'SELECT (extract(epoch from (next_attempt_at-last_attempt_at))*1000)::float8 AS ms FROM runtime_outbox WHERE id=$1',
          [commandLease!.id],
        )
      ).rows[0]!.ms;
      assert(Math.abs(leaseMs - 30000) < 1000, 'review commands retain their existing lease');
    } finally {
      reply.resolve();
      await original;
    }
  },
);
