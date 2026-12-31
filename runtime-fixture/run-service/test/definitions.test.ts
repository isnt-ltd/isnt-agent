import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  definitions,
  definitionsFor,
  definitionFor,
  definitionForSubmission,
  definitionForExecution,
  permitsScopedCommand,
  submitCommand,
  type WorkflowDefinition,
} from '../../src/definitions';
import { makeInput, workflowId, type Principal } from '../../src/contracts';
import { dispatcher } from '../../src/dispatch';
import type { Client } from '@temporalio/client';
import type { OperatorStore } from '../../src/operator-store';
import type { Store } from '../../src/store';
import { RunService } from '../src/service';

const requestId = randomUUID();
const update = {
  version: 1,
  requestId,
  workflow: 'synthetic-update',
  input: { value: 'observed', scenario: 'normal' },
};
const legacy = { version: 1, requestId, workflow: 'document-review', input: { fixture: 'ready' } };
const report = {
  version: 1,
  requestId,
  workflow: 'document-report',
  input: { sourceId: 'notice.1', text: 'Record: record-001\nObserved value: observed' },
};
const denied = { status: 403, code: 'workflow_denied' };

test('built-in definitions pin exact profiles, versions, scheduler targets and authority', () => {
  assert.deepEqual(
    definitionsFor('fixture').map((d) => d.id),
    ['synthetic-update@1', 'document-review@1'],
  );
  assert.deepEqual(
    definitionsFor('scoped').map((d) => d.id),
    ['synthetic-update@1', 'reviewed-capability@1', 'document-report@1'],
  );
  for (const [definition, id, kind, workflow, effect, review] of [
    [
      definitions['synthetic-update'],
      'synthetic-update@1',
      'reviewed-effect',
      'reviewedUpdate',
      'reviewed-write',
      'revision-bound',
    ],
    [
      definitions['document-review'],
      'document-review@1',
      'reviewed-effect',
      'operatorCase',
      'reviewed-write',
      'operator',
    ],
    [
      definitions['document-report'],
      'document-report@1',
      'document-report',
      'documentReport',
      'read-only',
      'none',
    ],
  ] as const) {
    assert.equal(definition.id, id);
    assert.equal(definition.version, 1);
    assert.equal(definition.executionKind, kind);
    assert.equal(definition.schedulerWorkflow, workflow);
    assert.equal(definition.policy.effect, effect);
    assert.equal(definition.policy.review, review);
    assert.equal(definition.policy.requiresProposal, effect === 'reviewed-write');
  }
  assert.equal(
    definitionForExecution('scoped', 'reviewed-effect', false, true).schedulerWorkflow,
    'reviewedCapability',
  );
  assert.equal(
    permitsScopedCommand(definitions['reviewed-capability'], 'proposal.revise-capability'),
    true,
  );
  assert.equal(permitsScopedCommand(definitions['reviewed-capability'], 'proposal.revise'), false);
  const commands = ['review.decide', 'proposal.revise', 'effect.reconcile', 'run.cancel'];
  assert(
    commands.every((command) => permitsScopedCommand(definitions['synthetic-update'], command)),
  );
  assert(
    commands.every((command) => !permitsScopedCommand(definitions['document-review'], command)),
  );
  assert.deepEqual(
    commands.filter((command) => permitsScopedCommand(definitions['document-report'], command)),
    ['run.cancel'],
  );
  assert.equal(permitsScopedCommand(definitions['synthetic-update'], 'arbitrary.write'), false);
  for (const workflow of [
    'unknown',
    '__proto__',
    'constructor',
    'documentReport',
    'document-report@1',
    null,
  ])
    assert.equal(definitionFor('scoped', workflow), undefined);
});

test('submission contracts admit only the pinned workflow versions and exact input schema', () => {
  assert.equal(
    definitionForSubmission('scoped', submitCommand.parse(update)),
    definitions['synthetic-update'],
  );
  assert.equal(
    definitionForSubmission('fixture', submitCommand.parse(legacy)),
    definitions['document-review'],
  );
  assert.equal(
    definitionForSubmission('scoped', submitCommand.parse(report)),
    definitions['document-report'],
  );
  assert.throws(() => definitionForSubmission('fixture', submitCommand.parse(report)), denied);
  assert.throws(() => definitionForSubmission('scoped', submitCommand.parse(legacy)), denied);
  for (const bad of [
    { ...update, version: 2 },
    { ...update, schedulerWorkflow: 'operatorCase' },
    { ...update, workflow: 'reviewedUpdate' },
    { ...update, input: { ...update.input, recordId: 'private' } },
    { ...legacy, input: { fixture: 'unknown' } },
    { ...report, input: { ...report.input, sourceId: '../private' } },
    { ...report, input: { ...report.input, tenantId: 'tenant-b' } },
    { ...report, input: { ...report.input, text: 'x'.repeat(4097) } },
  ])
    assert.equal(submitCommand.safeParse(bad).success, false);
});

test('scheduler lookup preserves native workflow identity and denies unsupported execution/profile combinations', () => {
  assert.equal(
    definitionForExecution('fixture', 'reviewed-effect', false).schedulerWorkflow,
    'reviewedUpdate',
  );
  assert.equal(
    definitionForExecution('fixture', 'reviewed-effect', true).schedulerWorkflow,
    'operatorCase',
  );
  assert.equal(
    definitionForExecution('scoped', 'reviewed-effect', false).schedulerWorkflow,
    'reviewedUpdate',
  );
  assert.equal(
    definitionForExecution('scoped', 'document-report', false).schedulerWorkflow,
    'documentReport',
  );
  assert.throws(() => definitionForExecution('scoped', 'reviewed-effect', true), denied);
  assert.throws(() => definitionForExecution('scoped', 'document-report', true), denied);
  assert.throws(() => definitionForExecution('fixture', 'document-report', false), denied);
  assert.equal(
    workflowId({ tenantId: 'tenant-a', runId: requestId }),
    'isnt-fixture/tenant-a/' + requestId,
  );
});

test('shared metadata reads and scheduler validation refuse a mismatched definition', async () => {
  const owner: Principal = { tenantId: 'tenant-a', actorId: 'owner', role: 'runner' };
  let workflow: unknown = 'synthetic-update',
    executionKind = 'reviewed-effect';
  let listPolicy: unknown;
  const store = {
    profile: 'scoped',
    getExecution: async () => ({
      execution_kind: executionKind,
      principal: owner,
      input: { version: 1 },
    }),
    db: {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('jsonb_to_recordset')) {
          listPolicy = JSON.parse(String(params[4]));
          return { rows: [] };
        }
        return { rows: [{ workflow, owner: owner.actorId, command_hash: 'hash' }] };
      },
    },
  } as unknown as Store;
  const service = new RunService(store);
  assert.equal((await service.meta(requestId, owner)).definition, definitions['synthetic-update']);
  await service.verifyDispatchDefinition(requestId, definitions['synthetic-update'], owner.actorId);
  await assert.rejects(
    service.verifyDispatchDefinition(requestId, definitions['document-report'], owner.actorId),
    denied,
  );
  await assert.rejects(
    service.verifyDispatchDefinition(requestId, definitions['synthetic-update'], 'other-owner'),
    denied,
  );
  workflow = 'document-report';
  await assert.rejects(service.meta(requestId, owner), { status: 404, code: 'run_not_found' });
  executionKind = 'document-report';
  assert.equal((await service.meta(requestId, owner)).definition, definitions['document-report']);
  for (const unsupported of ['document-review', 'unknown', '__proto__']) {
    workflow = unsupported;
    await assert.rejects(service.meta(requestId, owner), { status: 404, code: 'run_not_found' });
  }
  assert.deepEqual(await service.list(owner), { version: 1, runs: [] });
  assert.deepEqual(
    listPolicy,
    definitionsFor('scoped').map((definition: WorkflowDefinition) => ({
      workflow: definition.workflow,
      definition: definition.id,
      execution_kind: definition.executionKind,
      requires_proposal: definition.policy.requiresProposal,
    })),
  );
});

test('native fixture dispatch needs no shared ledger; the shared dispatcher validates before starting', async () => {
  const owner: Principal = { tenantId: 'tenant-a', actorId: 'owner', role: 'runner' };
  const input = makeInput(owner, {
    version: 1,
    type: 'run.synthetic-update',
    requestId,
    recordId: 'record-001',
    value: 'observed',
    safety: 'idempotent',
    scenario: 'normal',
  });
  const item = {
    id: 'start/' + input.runId,
    kind: 'start',
    reference_id: input.runId,
    attempts: 1,
  };
  for (const operatorItem of [false, true]) {
    let claimed = false;
    const deliveries: unknown[] = [];
    const store = {
      profile: 'fixture',
      sweepExpired: async () => {},
      claimOutbox: async () => {
        if (claimed) return [];
        claimed = true;
        return [item];
      },
      outboxEvidence: async () => undefined,
      getExecution: async () => ({
        id: input.runId,
        execution_kind: 'reviewed-effect',
        principal: owner,
        input,
      }),
      finishOutbox: async (_item: unknown, outcome: unknown) => {
        deliveries.push(outcome);
      },
      db: { query: async () => assert.fail('native dispatch must not query shared_runs') },
    } as unknown as Store;
    const operator = {
      meta: async () => (operatorItem ? { fixture: 'ready' } : undefined),
      startInput: async () => ({ base: input, fixture: 'ready' }),
    } as unknown as OperatorStore;
    const starts: unknown[][] = [];
    const client = {
      withDeadline: async (_deadline: number, fn: () => unknown) => fn(),
      withAbortSignal: async (_signal: AbortSignal, fn: () => unknown) => fn(),
      workflow: {
        start: async (...args: unknown[]) => {
          starts.push(args);
        },
      },
    } as unknown as Client;
    await dispatcher({ store, operator }, client)();
    assert.equal(starts[0]?.[0], operatorItem ? 'operatorCase' : 'reviewedUpdate');
    assert.equal((starts[0]?.[1] as { workflowId: string }).workflowId, workflowId(input));
    assert.deepEqual(deliveries, [{ status: 'applied' }]);

    const service = new RunService(store);
    store.db.query = async () =>
      ({
        rows: [
          { workflow: operatorItem ? 'synthetic-update' : 'document-review', owner: owner.actorId },
        ],
      }) as never;
    claimed = false;
    starts.length = 0;
    deliveries.length = 0;
    await dispatcher(
      { store, operator, verifyDispatchDefinition: service.verifyDispatchDefinition.bind(service) },
      client,
    )();
    assert.deepEqual(starts, []);
    assert.deepEqual(deliveries, [{ status: 'rejected', reason: 'workflow_denied' }]);
  }
});
