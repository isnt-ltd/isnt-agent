import {
  allHandlersFinished,
  condition,
  defineQuery,
  defineUpdate,
  patched,
  setHandler,
} from '@temporalio/workflow';
export const reviewDecision = defineUpdate<'approve' | 'reject' | 'expired', [string]>(
  'reviewDecision',
);
export const phase = defineQuery<string>('phase');
export const codeRevision = defineQuery<string>('codeRevision');
export const reviseProposal = defineUpdate<string, [string]>('reviseProposal');
interface ReviewOperations<I, R> {
  prepare(input: I): Promise<void>;
  revise(input: I, id: string): Promise<I>;
  decide(input: I, id: string): Promise<'approve' | 'reject' | 'expired'>;
  resolveReviewDeadline(
    input: I,
  ): Promise<{ decision: 'approve' | 'reject' | 'expired' | 'cancelled'; input: I }>;
  write(input: I): Promise<R>;
  transition(
    input: I,
    status: 'succeeded' | 'unknown_external_result' | 'expired' | 'failed',
    result?: R,
  ): Promise<void>;
}
export async function runReviewedFlow<
  I extends { proposalDigest: string; expiresAt: number },
  R extends { status: 'succeeded' | 'unknown_external_result' },
>(
  input: I,
  scoped: boolean,
  activity: ReviewOperations<I, R>,
): Promise<R | { status: 'rejected' | 'expired' | 'cancelled' }> {
  let current = input;
  let state = 'preparing';
  let closingReview = false;
  let decision: 'approve' | 'reject' | 'expired' | undefined;
  let decisionId: string | undefined;
  setHandler(phase, () => state);
  setHandler(codeRevision, () => 'v2');
  setHandler(reviseProposal, async (id) => {
    if (closingReview || state !== 'awaiting_review' || decisionId)
      throw new Error('revision_not_allowed');
    state = 'revising';
    try {
      current = await activity.revise(current, id);
      return current.proposalDigest;
    } finally {
      state = 'awaiting_review';
    }
  });
  setHandler(reviewDecision, async (id) => {
    if (decisionId === id && decision) return decision;
    await condition(() => closingReview || (state !== 'preparing' && state !== 'revising'));
    if (closingReview || state !== 'awaiting_review' || decisionId)
      throw new Error('review_not_current');
    decisionId = id;
    try {
      decision = await activity.decide(current, id);
      return decision;
    } catch (e) {
      decisionId = undefined;
      throw e;
    }
  });
  try {
    await activity.prepare(input);
    state = 'awaiting_review';
    const answered = await condition(
      () => decision !== undefined,
      Math.max(1, input.expiresAt - Date.now()),
    );
    let resolved = decision;
    if (
      scoped &&
      (!answered || (decision === 'approve' && Date.now() >= input.expiresAt)) &&
      patched('reviewed-update-deadline-resolution-v1')
    ) {
      // A timer and the outcome of an Update's activity can arrive in different
      // workflow tasks. Stop new review work, let already scheduled handlers
      // settle for their bounded schedule-to-close interval, and consult the
      // authoritative run instead of inferring rejection from a timer alone.
      closingReview = true;
      if (!allHandlersFinished()) await condition(allHandlersFinished, '65s');
      const settlement = await activity.resolveReviewDeadline(current);
      current = settlement.input;
      if (settlement.decision === 'expired' || settlement.decision === 'cancelled') {
        state = settlement.decision;
        return { status: settlement.decision };
      }
      resolved = settlement.decision;
    } else if (!answered || decision === 'expired') {
      state = 'expired';
      await activity.transition(input, 'expired');
      return { status: 'expired' };
    }
    if (resolved === 'reject') {
      state = 'rejected';
      return { status: 'rejected' };
    }
    if (resolved !== 'approve') throw new Error('review_outcome_unresolved');
    state = 'executing';
    const result = await activity.write(current);
    state = result.status;
    await activity.transition(current, result.status, result);
    return result;
  } catch (e) {
    state = 'failed';
    await activity.transition(input, 'failed');
    throw e;
  }
}
