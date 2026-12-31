import { ActivityCancellationType, patched, proxyActivities } from '@temporalio/workflow';
import type { Activities } from './activities';
import type {
  WorkflowInput,
  CapabilityWorkflowReference,
  CapabilityWorkflowOutcome,
} from './contracts';
import { runReviewedFlow } from './reviewed-orchestration';
import { reviewedUpdate as runReviewedUpdate } from './workflows';

// Register only workflows admitted by the scoped shared API.
export function reviewedUpdate(input: WorkflowInput) {
  return runReviewedUpdate(input, true);
}
const reviewed = proxyActivities<
  Pick<
    Activities,
    | 'prepareCapability'
    | 'reviseCapability'
    | 'decideCapability'
    | 'resolveCapabilityDeadline'
    | 'writeCapability'
    | 'transitionCapability'
  >
>({
  startToCloseTimeout: '8s',
  scheduleToCloseTimeout: '60s',
  retry: { maximumAttempts: 3, initialInterval: '1s', maximumInterval: '3s' },
});
export function reviewedCapability(input: CapabilityWorkflowReference) {
  return runReviewedFlow<CapabilityWorkflowReference, CapabilityWorkflowOutcome>(input, true, {
    prepare: reviewed.prepareCapability,
    revise: reviewed.reviseCapability,
    decide: reviewed.decideCapability,
    resolveReviewDeadline: reviewed.resolveCapabilityDeadline,
    write: reviewed.writeCapability,
    transition: reviewed.transitionCapability,
  });
}

const receiptLookup = proxyActivities<Pick<Activities, 'reconcileReceipt' | 'documentReport'>>({
  startToCloseTimeout: '8s',
  scheduleToCloseTimeout: '60s',
  retry: { maximumAttempts: 3, initialInterval: '1s', maximumInterval: '3s' },
});

// Keep the original proxy for histories that scheduled documentReport without
// cancellation heartbeats. The patch marker makes the schedule change replay-safe.
const cancellableReport = proxyActivities<Pick<Activities, 'documentReport'>>({
  startToCloseTimeout: '8s',
  scheduleToCloseTimeout: '60s',
  retry: { maximumAttempts: 3, initialInterval: '1s', maximumInterval: '3s' },
  heartbeatTimeout: '5s',
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});

export async function reconcileEffect(commandId: string): Promise<void> {
  await receiptLookup.reconcileReceipt(commandId);
}
export async function documentReport(runId: string, sourceDigest: string): Promise<void> {
  if (patched('document-report-cooperative-cancellation-v1')) {
    await cancellableReport.documentReport(runId, sourceDigest);
  } else {
    await receiptLookup.documentReport(runId, sourceDigest);
  }
}
