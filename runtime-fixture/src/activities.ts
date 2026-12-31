import { Context } from '@temporalio/activity';
import { ReviewedReceiptInvalid, type ReviewedCapabilityExecutor } from './reviewed-capabilities';
import { moduleBinding, type ReportRegistry } from './report-modules';
import {
  boundReceipt,
  isCapabilityInput,
  capabilityProposalInput,
  compactCapabilityInput,
  type CapabilityWorkflowReference,
  type CapabilityWorkflowOutcome,
  digest,
  effectCommand,
  tenantIdSchema,
  type EffectOutcome,
  type ReviewedReconciliationResult,
  type ReviewedWorkflowInput,
  type ReviewedEffectOutcome,
  type WorkflowInput,
} from './contracts';
import type { Store } from './store';
import type { Operation, Outcome, RunnerTelemetry } from './telemetry';
import { buildReport, extractReportSource, recordResponse } from './document-report';
import { runTraceId } from './run-trace';

import {
  destinationRequest,
  discardDestinationResponse,
  readDestinationJson,
} from './destination-client';

/** Only the patched report schedule has a heartbeat timeout. The old schedule
 * and direct controlled calls keep their original bounded activity behavior. */
async function withReportCancellation(run: (signal?: AbortSignal) => Promise<void>): Promise<void> {
  let context: Context;
  try {
    context = Context.current();
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Activity context not initialized')
      throw error;
    return run();
  }
  if (!context.info.heartbeatTimeoutMs) return run();
  const signal = context.cancellationSignal;
  signal.throwIfAborted();
  context.heartbeat();
  const timer = setInterval(() => context.heartbeat(), 1000);
  const stop = () => clearInterval(timer);
  signal.addEventListener('abort', stop, { once: true });
  try {
    await run(signal);
    signal.throwIfAborted();
  } finally {
    stop();
    signal.removeEventListener('abort', stop);
  }
}

export function activities(
  store: Store,
  destination: string,
  telemetry?: RunnerTelemetry,
  modules?: ReportRegistry,
  capabilities?: ReviewedCapabilityExecutor,
) {
  if (capabilities) store.registerReviewedCapabilities(capabilities.registry);
  const request = (path: string, init?: RequestInit) => destinationRequest(destination, path, init);
  function measureRun<T>(
    runId: string,
    operation: Operation,
    work: () => Promise<T>,
    outcome?: (value: T) => Outcome,
  ): Promise<T> {
    const traceId = store.profile === 'scoped' && telemetry ? runTraceId(runId) : undefined;
    return traceId && telemetry ? telemetry.measure(operation, work, outcome, traceId) : work();
  }
  async function lookup(input: WorkflowInput) {
    return measureRun(
      input.runId,
      'fixture_read',
      async () => {
        const response = await request(
          `/effects/${tenantIdSchema.parse(input.tenantId)}/${input.operationId}`,
        );
        if (!response.ok) {
          await discardDestinationResponse(response);
          if (response.status === 404) return undefined;
          throw new Error('destination_unavailable');
        }
        return boundReceipt(input, await readDestinationJson(response));
      },
      (receipt) => (receipt ? 'succeeded' : 'failed'),
    );
  }
  async function reconcileScoped(input: WorkflowInput, epoch: number): Promise<EffectOutcome> {
    // Once a dispatch may have occurred, this profile only reads the destination.
    // Lookup failure or a malformed receipt cannot establish the external outcome.
    const receipt = await lookup(input).catch(() => undefined);
    return receipt
      ? store.finishEffect(input, epoch, { status: 'succeeded', receipt }, true)
      : store.finishEffect(input, epoch, { status: 'unknown_external_result' });
  }
  async function writeSynthetic(input: WorkflowInput): Promise<EffectOutcome> {
    effectCommand.parse(input.effect);
    const claim = await store.claimEffect(input);
    if (claim.result) return claim.result;
    if (
      store.profile === 'scoped' &&
      (claim.prior !== 'pending' || Date.now() >= input.expiresAt)
    ) {
      return reconcileScoped(input, claim.epoch);
    }
    if (claim.prior !== 'pending') {
      if (input.command.safety === 'non_repeatable')
        return store.finishEffect(input, claim.epoch, { status: 'unknown_external_result' });
      const existing = await lookup(input);
      if (existing)
        return store.finishEffect(
          input,
          claim.epoch,
          { status: 'succeeded', receipt: existing },
          true,
        );
      // No receipt: destination's durable key permits a bounded same-key retry.
    }
    try {
      const receipt = await measureRun(input.runId, 'fixture_write', async () => {
        const response = await request('/effects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input.effect),
        });
        if (!response.ok) {
          await discardDestinationResponse(response);
          throw new Error('write_not_acknowledged');
        }
        return boundReceipt(input, await readDestinationJson(response));
      });
      return store.finishEffect(input, claim.epoch, { status: 'succeeded', receipt });
    } catch {
      if (store.profile === 'scoped') return reconcileScoped(input, claim.epoch);
      if (input.command.safety === 'idempotent') {
        const existing = await lookup(input);
        if (existing)
          return store.finishEffect(
            input,
            claim.epoch,
            { status: 'succeeded', receipt: existing },
            true,
          );
        throw new Error('retry_safe_destination');
      }
      return store.finishEffect(input, claim.epoch, { status: 'unknown_external_result' });
    }
  }
  async function write(input: WorkflowInput): Promise<EffectOutcome>;
  async function write(input: ReviewedWorkflowInput): Promise<ReviewedEffectOutcome>;
  async function write(input: ReviewedWorkflowInput): Promise<ReviewedEffectOutcome> {
    if (!isCapabilityInput(input)) return writeSynthetic(input);
    if (store.profile !== 'scoped' || !capabilities) throw new Error('reviewed_adapter_denied');
    const claim = await store.claimEffect(input, () => capabilities.assertAdapter(input));
    if (claim.result) return claim.result;
    if (claim.prior === 'pending' && Date.now() < input.expiresAt) {
      try {
        const receipt = await measureRun(input.runId, 'fixture_write', () =>
          capabilities.invoke(input, 'dispatch', claim.evidenceContext),
        );
        if (receipt)
          return await store.finishEffect(input, claim.epoch, { status: 'succeeded', receipt });
      } catch {
        /* the first dispatch may have committed; lookup only */
      }
    }
    const receipt = await measureRun(input.runId, 'fixture_read', () =>
      capabilities.invoke(input, 'lookupReceipt'),
    ).catch(() => undefined);
    return receipt
      ? store.finishEffect(input, claim.epoch, { status: 'succeeded', receipt }, true)
      : store.finishEffect(input, claim.epoch, { status: 'unknown_external_result' });
  }
  async function revise(input: WorkflowInput, revisionId: string): Promise<WorkflowInput>;
  async function revise(
    input: ReviewedWorkflowInput,
    revisionId: string,
  ): Promise<ReviewedWorkflowInput>;
  async function revise(input: ReviewedWorkflowInput, revisionId: string) {
    return store.applyRevision(input, revisionId);
  }
  async function resolveReviewDeadline(
    input: WorkflowInput,
  ): Promise<{ decision: 'approve' | 'reject' | 'expired' | 'cancelled'; input: WorkflowInput }>;
  async function resolveReviewDeadline(input: ReviewedWorkflowInput): Promise<{
    decision: 'approve' | 'reject' | 'expired' | 'cancelled';
    input: ReviewedWorkflowInput;
  }>;
  async function resolveReviewDeadline(input: ReviewedWorkflowInput) {
    return store.resolveReviewDeadline(input);
  }
  async function prepare(input: ReviewedWorkflowInput) {
    if (store.profile === 'scoped') {
      const run = isCapabilityInput(input)
        ? await store.getReviewed(input.runId, input.tenantId)
        : await store.get(input.runId, input.tenantId);
      if (
        digest(isCapabilityInput(run.input) ? capabilityProposalInput(run.input) : run.input) !==
        digest(input)
      )
        throw new Error('input_mismatch');
      if (run.status === 'cancelled') throw new Error('run_cancelled');
      await store.requireActiveRole(run.principal);
    }
    if (isCapabilityInput(input)) {
      if (!capabilities) throw new Error('reviewed_adapter_denied');
      capabilities.assertAdapter(input);
      await store.verifyCapability(input, true);
      await store.transition(input.runId, 'awaiting_review', 'prepared');
      return;
    }
    await measureRun(input.runId, 'fixture_read', async () => {
      const response = await request(
        `/records/${tenantIdSchema.parse(input.tenantId)}/${input.command.recordId}`,
      );
      await discardDestinationResponse(response);
      if (!response.ok) throw new Error('read_failed');
    });
    await store.transition(input.runId, 'awaiting_review', 'prepared');
  }
  async function decide(input: ReviewedWorkflowInput, decisionId: string) {
    return store.applyDecision(input, decisionId);
  }
  async function transition(
    input: ReviewedWorkflowInput,
    status: 'expired' | 'failed' | 'succeeded' | 'unknown_external_result',
    result?: ReviewedEffectOutcome,
  ) {
    await store.transition(input.runId, status, 'terminal', result);
  }
  async function reconcileReceipt(id: string): Promise<void> {
    const { cmd, input } = await store.reconciliationInput(id);
    if (cmd.result) return;
    // A separate workflow reads only the deployment-bound destination. The
    // original effect ledger and its terminal outcome are never rewritten.
    const result = await measureRun<ReviewedReconciliationResult>(
      cmd.run_id,
      'fixture_read',
      async () => {
        if (isCapabilityInput(input)) {
          if (!capabilities) return { status: 'lookup_unavailable' };
          try {
            const receipt = await capabilities.invoke(input, 'lookupReceipt');
            return receipt ? { status: 'receipt_found', receipt } : { status: 'receipt_missing' };
          } catch (error) {
            return {
              status:
                error instanceof ReviewedReceiptInvalid ? 'receipt_invalid' : 'lookup_unavailable',
            };
          }
        }
        const response = await request(
          `/effects/${tenantIdSchema.parse(input.tenantId)}/${input.operationId}`,
        ).catch(() => undefined);
        if (!response) return { status: 'lookup_unavailable' };
        if (!response.ok) {
          await discardDestinationResponse(response);
          return response.status === 404
            ? { status: 'receipt_missing' }
            : { status: 'lookup_unavailable' };
        }
        try {
          return {
            status: 'receipt_found',
            receipt: boundReceipt(input, await readDestinationJson(response)),
          };
        } catch {
          return { status: 'receipt_invalid' };
        }
      },
      (value) => (value.status === 'receipt_found' ? 'succeeded' : 'failed'),
    );
    await store.finishReconciliation(id, result);
  }
  async function sanitized<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const allowed = [
        'input_mismatch',
        'effect_not_authorized',
        'role_revoked',
        'reviewed_adapter_denied',
        'reviewed_capability_denied',
        'reviewed_evidence_denied',
        'evidence_binding_invalid',
        'reviewed_destination_mismatch',
        'revision_not_current',
        'revision_expired',
        'invalid_persisted_decision',
        'review_resolution_not_current',
        'terminal_effect_missing',
        'terminal_effect_mismatch',
        'run_cancelled',
      ];
      throw new Error(allowed.includes(message) ? message : 'reviewed_capability_activity_failed');
    }
  }
  return {
    prepare,
    decide,
    prepareCapability: (ref: CapabilityWorkflowReference) =>
      sanitized(async () => prepare(await store.capabilityProposal(ref, true))),
    reviseCapability: (ref: CapabilityWorkflowReference, id: string) =>
      sanitized(async () => {
        const updated = await revise(await store.capabilityProposal(ref, false), id);
        if (!isCapabilityInput(updated)) throw new Error('input_mismatch');
        return compactCapabilityInput(updated);
      }),
    decideCapability: (ref: CapabilityWorkflowReference, id: string) =>
      sanitized(async () => decide(await store.capabilityProposal(ref, true), id)),
    resolveCapabilityDeadline: (ref: CapabilityWorkflowReference) =>
      sanitized(async () => {
        const settlement = await resolveReviewDeadline(await store.capabilityProposal(ref, false));
        if (!isCapabilityInput(settlement.input)) throw new Error('input_mismatch');
        return { decision: settlement.decision, input: compactCapabilityInput(settlement.input) };
      }),
    writeCapability: (ref: CapabilityWorkflowReference) =>
      sanitized(async (): Promise<CapabilityWorkflowOutcome> => {
        const result = await write(await store.capabilityProposal(ref, true));
        return { status: result.status };
      }),
    transitionCapability: (
      ref: CapabilityWorkflowReference,
      status: 'expired' | 'failed' | 'succeeded' | 'unknown_external_result',
      outcome?: CapabilityWorkflowOutcome,
    ) =>
      sanitized(async () => {
        if (status === 'succeeded' || status === 'unknown_external_result') {
          const { input, result } = await store.capabilityOutcome(ref);
          if (
            result.status !== status ||
            outcome?.status !== status ||
            Object.keys(outcome).length !== 1
          )
            throw new Error('terminal_effect_mismatch');
          await transition(input, status, result);
        } else {
          if (outcome) throw new Error('terminal_effect_mismatch');
          await transition(await store.capabilityProposal(ref, false), status);
        }
      }),
    revise,
    resolveReviewDeadline,
    reconcileReceipt: (id: string) => sanitized(() => reconcileReceipt(id)),
    async documentReport(id: string, sourceDigest: string): Promise<void> {
      await withReportCancellation(async (signal) => {
        signal?.throwIfAborted();
        const claim = await store.claimReport(id, sourceDigest);
        signal?.throwIfAborted();
        if (claim.terminal) return;
        const { input, epoch } = claim;
        if (input.command.source.module) {
          const result = modules
            ? await modules.execute(
                input,
                (kind, plannedModelUnits) =>
                  store.reserveReportCapability(input, epoch, kind, plannedModelUnits),
                signal,
              )
            : {
                ...moduleBinding(input),
                status: 'module_refused' as const,
                reason: 'module_unavailable' as const,
              };
          signal?.throwIfAborted();
          await store.finishReport(input, epoch, result);
          return;
        }
        let record: unknown;
        if (extractReportSource(input)) {
          record = await measureRun(
            input.runId,
            'fixture_read',
            async () => {
              const response = await request(
                `/records/${tenantIdSchema.parse(input.tenantId)}/record-001`,
                signal ? { signal } : undefined,
              ).catch(() => undefined);
              signal?.throwIfAborted();
              if (response?.ok) return readDestinationJson(response).catch(() => undefined);
              if (response) await discardDestinationResponse(response);
            },
            (value) => (recordResponse.safeParse(value).success ? 'succeeded' : 'failed'),
          );
        }
        signal?.throwIfAborted();
        await store.finishReport(input, epoch, buildReport(input, record));
      });
    },
    transition,
    write,
  };
}
export type Activities = ReturnType<typeof activities>;
export function instrumentActivities(base: Activities, telemetry: RunnerTelemetry): Activities {
  function write(input: WorkflowInput): Promise<EffectOutcome>;
  function write(input: ReviewedWorkflowInput): Promise<ReviewedEffectOutcome>;
  function write(input: ReviewedWorkflowInput) {
    return telemetry.measure(
      'fixture_write',
      () => base.write(input),
      (result) => (result.status === 'succeeded' ? 'succeeded' : 'failed'),
    );
  }
  return {
    ...base,
    prepare: (input) => telemetry.measure('fixture_read', () => base.prepare(input)),
    write,
  };
}
