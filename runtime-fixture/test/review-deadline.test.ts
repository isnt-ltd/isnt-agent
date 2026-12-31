import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Module } from 'node:module';
import { test } from 'node:test';
import { ActivityCancellationType } from '@temporalio/workflow';
import {
  digest,
  makeInput,
  type EffectOutcome,
  type WorkflowInput,
  type CapabilityWorkflowReference,
  type CapabilityWorkflowOutcome,
} from '../src/contracts';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function input(): WorkflowInput {
  return makeInput(
    { tenantId: 'tenant-a', actorId: 'review-deadline-owner', role: 'runner' },
    {
      version: 1,
      type: 'run.synthetic-update',
      requestId: randomUUID(),
      recordId: 'record-001',
      value: 'original',
      safety: 'idempotent',
      scenario: 'normal',
    },
  );
}

type Settlement = {
  decision: 'approve' | 'reject' | 'expired' | 'cancelled';
  input: WorkflowInput;
};
type Decision = 'approve' | 'reject' | 'expired';

/** Run the compiled workflow against controlled timer and Update task boundaries. */
function controlled(settlement: Settlement, patch = true) {
  const deadline = deferred<boolean>(),
    deadlineReady = deferred<void>(),
    settling = deferred<void>(),
    settlementTimeout = deferred<boolean>();
  const decideCalled = deferred<void>(),
    ack = deferred<Decision>();
  const reviseCalled = deferred<void>(),
    revisionAck = deferred<WorkflowInput>();
  const compactRevision = deferred<CapabilityWorkflowReference>(),
    compactTrace: unknown[] = [];
  const transitions: string[] = [],
    writes: WorkflowInput[] = [],
    resolutions: WorkflowInput[] = [];
  const handlers = new Map<string, (id: string) => Promise<unknown>>();
  const waiters = new Set<() => void>();
  let activeHandlers = 0;
  function condition(predicate: () => boolean, timeout?: number | string) {
    if (predicate()) return Promise.resolve(timeout === undefined ? undefined : true);
    if (typeof timeout === 'number') {
      deadlineReady.resolve();
      return deadline.promise;
    }
    if (timeout === '65s') settling.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (predicate()) {
          waiters.delete(check);
          resolve(timeout === undefined ? undefined : true);
        }
      };
      waiters.add(check);
      if (timeout === '65s')
        void settlementTimeout.promise.then(() => {
          waiters.delete(check);
          resolve(false);
        });
    });
  }
  const activities = {
    async prepareCapability(ref: CapabilityWorkflowReference) {
      compactTrace.push(['prepare', ref]);
    },
    async reviseCapability(ref: CapabilityWorkflowReference, id: string) {
      compactTrace.push(['revise', ref, id]);
      reviseCalled.resolve();
      return compactRevision.promise;
    },
    async decideCapability(ref: CapabilityWorkflowReference, id: string) {
      compactTrace.push(['decide', ref, id]);
      decideCalled.resolve();
      return ack.promise;
    },
    async resolveCapabilityDeadline(ref: CapabilityWorkflowReference) {
      compactTrace.push(['deadline', ref]);
      return {
        decision: settlement.decision,
        input: {
          runId: settlement.input.runId,
          proposalDigest: settlement.input.proposalDigest,
          expiresAt: settlement.input.expiresAt,
        },
      };
    },
    async writeCapability(ref: CapabilityWorkflowReference): Promise<CapabilityWorkflowOutcome> {
      compactTrace.push(['write', ref]);
      return { status: 'succeeded' };
    },
    async transitionCapability(
      ref: CapabilityWorkflowReference,
      status: string,
      result?: CapabilityWorkflowOutcome,
    ) {
      compactTrace.push(['transition', ref, status, result]);
    },
    async prepare() {},
    async decide() {
      decideCalled.resolve();
      return ack.promise;
    },
    async revise() {
      reviseCalled.resolve();
      return revisionAck.promise;
    },
    async resolveReviewDeadline(current: WorkflowInput) {
      resolutions.push(current);
      return settlement;
    },
    async transition(_input: WorkflowInput, status: string) {
      transitions.push(status);
      // The historical branch attempts an expiry even if the Update committed
      // approval first, which the actual authoritative store refuses.
      if (!patch && status === 'expired') throw new Error('invalid_review_expiry');
    },
    async write(current: WorkflowInput): Promise<EffectOutcome> {
      writes.push(current);
      return {
        status: 'succeeded',
        receipt: {
          operationId: current.operationId,
          tenantId: current.tenantId,
          recordId: 'record-001',
          value: current.command.value,
          receiptId: 1,
        },
      };
    },
  };
  const sdkPath = require.resolve('@temporalio/workflow'),
    workflowPath = require.resolve('../src/workflows'),
    scopedPath = require.resolve('../src/scoped-workflows'),
    operatorPath = require.resolve('../src/operator-workflow');
  const paths = [
    sdkPath,
    workflowPath,
    scopedPath,
    operatorPath,
    require.resolve('../src/reviewed-orchestration'),
  ];
  const previous = paths.map((path) => require.cache[path]);
  const sdk = {
    ActivityCancellationType,
    condition,
    patched: () => patch,
    allHandlersFinished: () => activeHandlers === 0,
    proxyActivities: () => activities,
    defineQuery: (name: string) => ({ name }),
    defineUpdate: (name: string) => ({ name }),
    setHandler: (definition: { name: string }, handler: (id: string) => Promise<unknown>) =>
      handlers.set(definition.name, handler),
  };
  let workflow: typeof import('../src/scoped-workflows');
  try {
    for (const path of paths) delete require.cache[path];
    const sdkModule = new Module(sdkPath);
    sdkModule.filename = sdkPath;
    sdkModule.loaded = true;
    sdkModule.exports = sdk;
    require.cache[sdkPath] = sdkModule;
    workflow = require(scopedPath) as typeof workflow;
  } finally {
    paths.forEach((path, index) => {
      const entry = previous[index];
      if (entry) require.cache[path] = entry;
      else delete require.cache[path];
    });
  }
  async function update(name: string) {
    const handler = handlers.get(name);
    assert(handler);
    activeHandlers++;
    try {
      return await handler(randomUUID());
    } finally {
      activeHandlers--;
      for (const check of waiters) check();
    }
  }
  return {
    workflow,
    deadline,
    deadlineReady,
    settling,
    settlementTimeout,
    decideCalled,
    ack,
    reviseCalled,
    revisionAck,
    compactRevision,
    compactTrace,
    update,
    writes,
    transitions,
    resolutions,
  };
}

test('historical timeout branch reproduces approved Update racing expiry', async () => {
  const admitted = input();
  const task = controlled({ decision: 'expired', input: admitted }, false);
  const execution = task.workflow.reviewedUpdate(admitted);
  const rejected = assert.rejects(execution, /invalid_review_expiry/);
  await task.deadlineReady.promise;
  const approval = task.update('reviewDecision');
  await task.decideCalled.promise;
  task.deadline.resolve(false);
  await rejected;
  task.ack.resolve('approve');
  await approval;
  assert.deepEqual(task.transitions, ['expired', 'failed']);
  assert.equal(task.writes.length, 0);
});

test('deadline waits for an accepted approval Update, then honors authoritative expiry without a failed transition', async () => {
  const admitted = input();
  const task = controlled({ decision: 'expired', input: admitted });
  const execution = task.workflow.reviewedUpdate(admitted);
  await task.deadlineReady.promise;
  const approval = task.update('reviewDecision');
  await task.decideCalled.promise;
  task.deadline.resolve(false);
  await task.settling.promise;
  assert.equal(task.resolutions.length, 0);
  await assert.rejects(task.update('reviewDecision'), /review_not_current/);
  task.ack.resolve('approve');
  assert.equal(await approval, 'approve');
  assert.deepEqual(await execution, { status: 'expired' });
  assert.equal(task.resolutions.length, 1);
  assert.equal(task.writes.length, 0);
  assert.deepEqual(task.transitions, []);
});

test('lost Update acknowledgment resolves persisted approval through exactly one bound activity', async () => {
  const admitted = input();
  const task = controlled({ decision: 'approve', input: admitted });
  const execution = task.workflow.reviewedUpdate(admitted);
  await task.deadlineReady.promise;
  const approval = task.update('reviewDecision');
  const lost = assert.rejects(approval, /lost decision acknowledgment/);
  await task.decideCalled.promise;
  task.deadline.resolve(false);
  await task.settling.promise;
  task.ack.reject(new Error('lost decision acknowledgment'));
  await lost;
  assert.equal((await execution).status, 'succeeded');
  assert.deepEqual(task.writes, [admitted]);
  assert.deepEqual(task.transitions, ['succeeded']);
});

test('deadline returns the authoritative refusal or cancellation and never dispatches an effect', async () => {
  for (const decision of ['reject', 'expired', 'cancelled'] as const) {
    const admitted = input();
    const task = controlled({ decision, input: admitted });
    const execution = task.workflow.reviewedUpdate(admitted);
    await task.deadlineReady.promise;
    task.deadline.resolve(false);
    assert.deepEqual(await execution, { status: decision === 'reject' ? 'rejected' : decision });
    assert.equal(task.resolutions.length, 1);
    assert.equal(task.writes.length, 0);
    assert.deepEqual(task.transitions, []);
  }
});

test('the bounded handler-settlement wait cannot prevent consulting the authoritative deadline', async () => {
  const admitted = input();
  const task = controlled({ decision: 'expired', input: admitted });
  const execution = task.workflow.reviewedUpdate(admitted);
  await task.deadlineReady.promise;
  const approval = task.update('reviewDecision');
  await task.decideCalled.promise;
  task.deadline.resolve(false);
  await task.settling.promise;
  task.settlementTimeout.resolve(false);
  assert.deepEqual(await execution, { status: 'expired' });
  assert.equal(task.writes.length, 0);
  task.ack.resolve('expired');
  await approval;
  assert.equal(task.resolutions.length, 1);
  assert.deepEqual(task.transitions, []);
});

test('a revision whose acknowledgment is lost does not substitute its stale input for authoritative resolution', async () => {
  const admitted = input(),
    operationId = randomUUID();
  const effect = { ...admitted.effect, operationId, value: 'corrected' };
  const revision: WorkflowInput = {
    ...admitted,
    operationId,
    effect,
    proposalDigest: digest(effect),
    command: { ...admitted.command, value: 'corrected' },
  };
  const task = controlled({ decision: 'approve', input: revision });
  const execution = task.workflow.reviewedUpdate(admitted);
  await task.deadlineReady.promise;
  const revise = task.update('reviseProposal');
  const lost = assert.rejects(revise, /lost revision acknowledgment/);
  await task.reviseCalled.promise;
  task.deadline.resolve(false);
  await task.settling.promise;
  task.revisionAck.reject(new Error('lost revision acknowledgment'));
  await lost;
  assert.equal((await execution).status, 'succeeded');
  assert.deepEqual(task.resolutions, [admitted]);
  assert.deepEqual(task.writes, [revision]);
  assert.deepEqual(task.transitions, ['succeeded']);
});

test('compact reviewed workflow emits only proposal references and a status-only terminal result', async () => {
  const admitted = input();
  const ref = {
    runId: admitted.runId,
    proposalDigest: admitted.proposalDigest,
    expiresAt: admitted.expiresAt,
  };
  const revised = { ...ref, proposalDigest: digest('revised-capability-material') };
  const task = controlled({ decision: 'approve', input: admitted });
  const execution = task.workflow.reviewedCapability(ref);
  await task.deadlineReady.promise;
  const revision = task.update('reviseProposal');
  await task.reviseCalled.promise;
  task.compactRevision.resolve(revised);
  assert.equal(await revision, revised.proposalDigest);
  const approval = task.update('reviewDecision');
  await task.decideCalled.promise;
  task.ack.resolve('approve');
  await approval;
  task.deadline.resolve(true);
  assert.deepEqual(await execution, { status: 'succeeded' });
  assert.deepEqual(
    task.compactTrace.map((event) => (event as unknown[])[0]),
    ['prepare', 'revise', 'decide', 'write', 'transition'],
  );
  for (const event of task.compactTrace)
    assert.deepEqual(Object.keys((event as unknown[])[1] as object).sort(), [
      'expiresAt',
      'proposalDigest',
      'runId',
    ]);
  assert.deepEqual((task.compactTrace.at(-1) as unknown[])[3], { status: 'succeeded' });
});
