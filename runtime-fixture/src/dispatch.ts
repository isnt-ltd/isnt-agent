import { Client, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { WorkflowIdReusePolicy, WorkflowNotFoundError } from '@temporalio/common';
import {
  BoundaryError,
  taskQueue,
  workflowId,
  isCapabilityInput,
  compactCapabilityInput,
} from './contracts';
import type { OperatorResult } from './operator-contracts';
import type {
  ApprovedRecoveryItem,
  ClosedWorkflowStatus,
  DeliveryOutcome,
  OutboxItem,
} from './store';
import type { OperatorStore } from './operator-store';
import type { Store } from './store';
import { definitionForExecution, type WorkflowDefinition } from './definitions';

/** One admission/outbox and Temporal scheduler for both facades and workflow families. */
export function dispatcher(
  service: {
    store: Store;
    operator: OperatorStore;
    verifyDispatchDefinition?: (
      id: string,
      definition: WorkflowDefinition,
      owner: string,
    ) => Promise<void>;
  },
  client: Client,
) {
  let busy = false;
  const { store, operator } = service;
  const rpc = <T>(fn: () => Promise<T>) =>
    client.withDeadline(Date.now() + 2000, () =>
      client.withAbortSignal(AbortSignal.timeout(2000), fn),
    );
  const closedStatuses: readonly string[] = [
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'TERMINATED',
    'TIMED_OUT',
  ];
  async function recoverApproved(item: ApprovedRecoveryItem) {
    try {
      const run = await store.getExecution(item.id, item.tenant_id);
      if (
        run.status !== 'approved' ||
        run.execution_kind !== 'reviewed-effect' ||
        run.current_digest !== item.current_digest
      )
        return;
      const definition = definitionForExecution(
        store.profile,
        run.execution_kind,
        false,
        isCapabilityInput(run.input),
      );
      await service.verifyDispatchDefinition?.(run.id, definition, run.principal.actorId);
      const id = workflowId(run.input);
      const evidence = await rpc(() => client.workflow.getHandle(id).describe());
      if (
        evidence.workflowId !== id ||
        evidence.type !== definition.schedulerWorkflow ||
        evidence.taskQueue !== taskQueue
      ) {
        await store.retryApprovedRecovery(item, 'workflow_binding_mismatch');
        return;
      }
      if (evidence.status.name === 'RUNNING' || evidence.status.name === 'PAUSED') {
        await store.retryApprovedRecovery(item, 'workflow_running');
        return;
      }
      if (
        !closedStatuses.includes(evidence.status.name) ||
        !evidence.closeTime ||
        !Number.isFinite(evidence.closeTime.getTime())
      ) {
        await store.retryApprovedRecovery(item, 'workflow_unconfirmed');
        return;
      }
      await store.recoverClosedApproval(item, evidence.status.name as ClosedWorkflowStatus);
    } catch (error) {
      // A missing or unavailable scheduler is not proof that a workflow has
      // closed. Keep its capacity and the independent approval intact.
      await store
        .retryApprovedRecovery(
          item,
          error instanceof WorkflowNotFoundError ? 'workflow_not_found' : 'workflow_unconfirmed',
        )
        .catch(() => {});
    }
  }
  async function deliver(item: OutboxItem) {
    try {
      const evidence = await store.outboxEvidence(item);
      if (evidence) {
        await store.finishOutbox(item, evidence);
        return;
      }
      let outcome: DeliveryOutcome = { status: 'applied' };
      if (item.kind === 'start') {
        const run = await store.getExecution(item.reference_id);
        const meta = store.profile === 'scoped' ? undefined : await operator.meta(run.id);
        const definition = definitionForExecution(
          store.profile,
          run.execution_kind,
          Boolean(meta),
          run.execution_kind === 'reviewed-effect' && isCapabilityInput(run.input),
        );
        await service.verifyDispatchDefinition?.(run.id, definition, run.principal.actorId);
        if (store.profile === 'scoped' && !(await store.markStartAttempt(item))) {
          const evidence = await store.outboxEvidence(item);
          if (evidence) await store.finishOutbox(item, evidence);
          return;
        }
        if (run.execution_kind === 'document-report') {
          const { input } = await store.getReport(item.reference_id);
          try {
            await rpc(() =>
              client.workflow.start(definition.schedulerWorkflow, {
                workflowId: workflowId(input),
                taskQueue,
                args: [input.runId, input.sourceDigest],
                workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
              }),
            );
          } catch (error) {
            if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
          }
          const evidence = await store.outboxEvidence(item);
          if (evidence) await store.finishOutbox(item, evidence);
          else await store.retryOutbox(item, 'report_completion_pending');
          return;
        }
        const { input } = run;
        const args = [
          definition.policy.review === 'operator'
            ? await operator.startInput(input.runId)
            : isCapabilityInput(input)
              ? compactCapabilityInput(input)
              : input,
        ];
        try {
          await rpc(() =>
            client.workflow.start(definition.schedulerWorkflow, {
              workflowId: workflowId(input),
              taskQueue,
              args,
              workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
            }),
          );
        } catch (error) {
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
      } else if (item.kind === 'cancel') {
        if (store.profile !== 'scoped') throw new BoundaryError(403, 'workflow_denied');
        const command = await store.cancellation(item.reference_id);
        const run = await store.getExecution(command.run_id, command.tenant_id);
        if (
          run.status !== 'cancelled' ||
          run.principal.actorId !== command.principal.actorId ||
          run.current_digest !== command.command.expectedDigest
        )
          throw new Error('cancellation_binding_invalid');
        const start = (
          await store.pool.query<{ dispatched: boolean; start_attempted: boolean }>(
            'SELECT dispatched,start_attempted FROM runtime_outbox WHERE id=$1',
            ['start/' + run.id],
          )
        ).rows[0];
        if (!start?.dispatched) {
          await store.retryOutbox(item, 'start_delivery_pending');
          return;
        }
        if (start.start_attempted) {
          try {
            await rpc(() => client.workflow.getHandle(workflowId(run.input)).cancel());
          } catch (error) {
            if (!(error instanceof WorkflowNotFoundError)) throw error;
            // A timed-out start may arrive after NotFound. Do not confirm
            // scheduler cancellation until it acknowledges, or the bounded
            // cancellation delivery expires with explicit uncertainty.
            await store.retryOutbox(item, 'start_unconfirmed');
            return;
          }
        }
      } else if (item.kind === 'reconcile') {
        if (store.profile !== 'scoped') throw new BoundaryError(403, 'workflow_denied');
        const command = await store.reconciliation(item.reference_id);
        try {
          await rpc(() =>
            client.workflow.start('reconcileEffect', {
              workflowId: 'isnt-reconcile/' + command.id,
              taskQueue,
              args: [command.id],
              workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
            }),
          );
        } catch (error) {
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
        // Start acknowledgement is not lookup completion. Keep a due item until
        // committed observation or the bounded lookup deadline is recorded.
        const evidence = await store.outboxEvidence(item);
        if (evidence) await store.finishOutbox(item, evidence);
        else await store.retryOutbox(item, 'receipt_lookup_pending');
        return;
      } else if (item.kind === 'operator-action') {
        if (store.profile === 'scoped') throw new BoundaryError(403, 'workflow_denied');
        const c = await operator.command(item.reference_id),
          { input } = await store.get(c.run_id);
        const result =
          c.result ??
          (await rpc(() =>
            client.workflow
              .getHandle(workflowId(input))
              .executeUpdate<OperatorResult, [string]>('operatorAction', {
                args: [c.id],
                updateId: c.id,
              }),
          ));
        await operator.record(item, result);
        return;
      } else if (item.kind === 'revise') {
        const revision = await store.revision(item.reference_id);
        await rpc(() =>
          client.workflow
            .getHandle(workflowId(revision.input))
            .executeUpdate('reviseProposal', { args: [revision.id], updateId: revision.id }),
        );
      } else if (item.kind === 'review') {
        const c = await store.decision(item.reference_id),
          { input } = await store.getReviewed(c.run_id);
        const result = await rpc(() =>
          client.workflow
            .getHandle(workflowId(input))
            .executeUpdate('reviewDecision', { args: [c.id], updateId: c.id }),
        );
        if (result === 'expired') outcome = { status: 'rejected', reason: 'expired' };
      } else {
        await store.finishOutbox(item, { status: 'rejected', reason: 'unsupported_command' });
        return;
      }
      await store.finishOutbox(item, outcome);
    } catch (error) {
      // A lost response or failed ledger write is ambiguous. Reconcile committed
      // application events before retrying the identical Temporal operation.
      if (isLockTimeout(error)) {
        await retry(item);
        return;
      }
      if (item.kind === 'operator-action' && store.profile !== 'scoped') {
        const evidence = await operator.deliveryEvidence(item.reference_id).catch(() => undefined);
        if (evidence) {
          await operator.record(item, evidence);
          return;
        }
      }
      const evidence = await store.outboxEvidence(item).catch(() => undefined);
      if (evidence) {
        await store.finishOutbox(item, evidence);
        return;
      }
      if (
        error instanceof BoundaryError &&
        [
          'decision_not_found',
          'revision_not_found',
          'reconciliation_not_found',
          'cancellation_not_found',
          'run_not_found',
          'workflow_denied',
          'operator_command_missing',
        ].includes(error.code)
      ) {
        await store.finishOutbox(item, { status: 'rejected', reason: error.code });
        return;
      }
      await retry(item);
    }
  }
  function isLockTimeout(error: unknown) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03';
  }
  async function retry(item: OutboxItem) {
    try {
      await store.retryOutbox(item, 'delivery_unconfirmed');
    } catch (error) {
      if (!isLockTimeout(error)) throw error;
    } // The existing lease expires if the retry ledger is locked.
    console.error(JSON.stringify({ event: 'shared_outbox_retry', kind: item.kind }));
  }
  return async () => {
    if (busy) return;
    busy = true;
    try {
      await store.sweepExpired();
      for (let attempt = 0; attempt < 20; attempt++) {
        // Reserve alternating opportunities for each lane; an idle lane
        // lends its slot to the other. Due ordering within each lane is durable.
        const lane = attempt % 2 === 0 ? 'start' : 'command';
        let items = await store.claimOutbox(1, lane);
        if (!items.length)
          items = await store.claimOutbox(1, lane === 'start' ? 'command' : 'start');
        if (!items.length) break;
        const item = items[0]!;
        try {
          await deliver(item);
        } catch (error) {
          if (!isLockTimeout(error)) throw error;
          await retry(item);
        }
      }
      if (store.profile === 'scoped')
        for (const item of await store.claimApprovedRecovery()) await recoverApproved(item);
    } finally {
      busy = false;
    }
  };
}
