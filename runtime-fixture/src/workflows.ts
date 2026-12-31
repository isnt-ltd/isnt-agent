import { proxyActivities } from '@temporalio/workflow';
import type { Activities } from './activities';
import type { ReviewedEffectOutcome, ReviewedWorkflowInput } from './contracts';
import { runReviewedFlow } from './reviewed-orchestration';
export { reviewDecision, phase, codeRevision, reviseProposal } from './reviewed-orchestration';
export { operatorCase } from './operator-workflow';
const activity = proxyActivities<Activities>({
  startToCloseTimeout: '8s',
  scheduleToCloseTimeout: '60s',
  retry: { maximumAttempts: 3, initialInterval: '1s', maximumInterval: '3s' },
});
export function reviewedUpdate(input: ReviewedWorkflowInput, scoped = false) {
  return runReviewedFlow<ReviewedWorkflowInput, ReviewedEffectOutcome>(input, scoped, activity);
}
