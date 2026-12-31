import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createRunLoader,
  refusalLabel,
  replayLabel,
  type InspectorState,
} from '../src/shared-run/model.ts';
const a = 'cab58966-2318-44e8-b926-025631f94d80',
  b = 'cab58966-2318-44e8-b926-025631f94d81';
const snapshot = (id: string) => ({
  version: 1,
  id,
  definition: 'document-review@1',
  status: 'succeeded',
  terminal: true,
  operationId: a,
  expiresAt: 1797558981961,
  outcome: { kind: 'effect-receipt', receipt: { operationId: a } },
});
test('role withdrawal is visible in outcome and effect replay without conflating run failure', () => {
  assert.equal(refusalLabel('role_revoked'), 'A required role was withdrawn.');
  assert.equal(refusalLabel('review_rejected'), 'review_rejected');
  assert.equal(
    replayLabel({ runId: a, type: 'effect_role_revoked' }, ''),
    'Effect blocked by role withdrawal',
  );
  assert.equal(replayLabel({ runId: a, type: 'failed' }, ''), 'failed');
  assert.equal(
    replayLabel({ runId: a, type: 'succeeded', subject: 'effect' }, ''),
    'Effect succeeded',
  );
  assert.equal(replayLabel({ runId: a, type: 'succeeded', subject: 'run' }, ''), 'Run succeeded');
  assert.equal(
    replayLabel({ runId: a, type: 'unknown_external_result', subject: 'effect' }, ''),
    'Effect outcome unknown',
  );
});
test('invalid IDs never fetch and stale completion cannot replace a newer result', async () => {
  let state: InspectorState = { status: 'idle' };
  const pending = new Map<string, (v: unknown) => void>();
  const loader = createRunLoader(
    (id) => new Promise((resolve) => pending.set(id, resolve)),
    (next) => {
      state = next;
    },
  );
  await loader.load('not-a-run');
  assert.equal(state.status, 'error');
  assert.equal(pending.size, 0);
  const first = loader.load(a),
    second = loader.load(b);
  pending.get(b)!(snapshot(b));
  await second;
  assert.equal(state.snapshot?.id, b);
  pending.get(a)!(snapshot(a));
  await first;
  assert.equal(state.snapshot?.id, b);
});
test('editing/unmount invalidation suppresses pending reads; wrong run identity fails', async () => {
  let state: InspectorState = { status: 'idle' },
    complete!: (v: unknown) => void;
  const loader = createRunLoader(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
    (next) => {
      state = next;
    },
  );
  const pending = loader.load(a);
  loader.invalidate();
  complete(snapshot(a));
  await pending;
  assert.equal(state.status, 'loading');
  const wrong = createRunLoader(
    async () => snapshot(b),
    (next) => {
      state = next;
    },
  );
  await wrong.load(a);
  assert.equal(state.status, 'error');
  assert.equal(state.snapshot, undefined);
});
