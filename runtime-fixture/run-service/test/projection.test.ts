import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunService } from '../src/service';
import type { Store } from '../../src/store';
import type { OperatorView } from '../../src/operator-contracts';
const principal = {
  tenantId: 'tenant-a' as const,
  actorId: 'fixture-runner-a',
  role: 'runner' as const,
};
function service(
  workflow: 'document-review' | 'synthetic-update',
  view?: OperatorView,
  succeeded = false,
) {
  const operationId = '11111111-1111-4111-8111-111111111111';
  const receipt = {
    operationId,
    tenantId: 'tenant-a',
    recordId: 'record-001',
    value: 'SYNTHETIC',
    receiptId: 1,
  };
  const store = {
    profile: 'fixture',
    get: async () => ({ input: { expiresAt: 1000 } }),
    getExecution: async () => ({
      input: { expiresAt: 1000 },
      execution_kind: 'reviewed-effect',
      principal,
    }),
    snapshot: async () => ({
      status: succeeded ? 'succeeded' : 'awaiting_review',
      result: succeeded ? { status: 'succeeded', receipt } : null,
      proposalDigest: 'digest',
      operationId: succeeded ? operationId : 'operation',
    }),
    db: {
      query: async (sql: string) => ({
        rows: sql.includes('FROM shared_runs')
          ? [
              {
                workflow,
                owner: principal.actorId,
                command_hash: 'hash',
                has_operator_item: workflow === 'document-review',
              },
            ]
          : sql.includes('FROM runtime_proposals')
            ? [
                {
                  input: {
                    tenantId: 'tenant-a',
                    operationId,
                    command: { recordId: 'record-001', value: 'SYNTHETIC' },
                  },
                },
              ]
            : view
              ? [{ view }]
              : [],
      }),
    },
  } as unknown as Store;
  return new RunService(store);
}
test('document preparation never exposes legacy review authority before its operator projection exists', async () => {
  const result = await service('document-review').snapshot('run', principal);
  assert.equal(result.status, 'running');
  assert.equal(Object.hasOwn(result, 'review'), false);
});
test('terminal outcome is stable while the native operator projection finishes processing', async () => {
  const processing = await service(
    'document-review',
    { state: 'processing' } as OperatorView,
    true,
  ).snapshot('run', principal);
  const completed = await service(
    'document-review',
    { state: 'completed' } as OperatorView,
    true,
  ).snapshot('run', principal);
  assert.deepEqual(processing, completed);
  assert.equal(processing.status, 'succeeded');
  assert.equal(processing.terminal, true);
  assert.equal(Object.hasOwn(processing, 'review'), false);
  assert.equal(Object.hasOwn(processing, 'operatorState'), false);
});
test('document readiness exposes the full operator tuple; the simpler workflow keeps its own native token', async () => {
  const view = {
    state: 'ready',
    inputRevision: 2,
    inputDigest: 'input',
    proposalRevision: 3,
    digest: 'proposal',
    operationId: 'operation',
  } as OperatorView;
  const document = await service('document-review', view).snapshot('run', principal);
  assert.equal(document.status, 'awaiting_review');
  assert.equal(document.review?.kind, 'operator');
  if (document.review?.kind === 'operator')
    assert.deepEqual(document.review.expected, {
      inputRevision: 2,
      inputDigest: 'input',
      proposalRevision: 3,
      digest: 'proposal',
      operationId: 'operation',
      state: 'ready',
    });
  const update = await service('synthetic-update').snapshot('run', principal);
  assert.deepEqual(update.review, { kind: 'review', proposalDigest: 'digest' });
});
