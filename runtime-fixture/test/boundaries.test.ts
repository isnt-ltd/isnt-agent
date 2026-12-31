import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  digest,
  effectCommand,
  identity,
  makeInput,
  requireRole,
  reviewCommand,
  reviseCommand,
  runCommand,
} from '../src/contracts';
import { activities } from '../src/activities';
import type { Store } from '../src/store';
import { destination } from '../src/destination';

const command = () => ({
  version: 1 as const,
  type: 'run.synthetic-update' as const,
  requestId: randomUUID(),
  recordId: 'record-001' as const,
  value: 'SYNTHETIC',
  safety: 'idempotent' as const,
  scenario: 'normal' as const,
});
test('versioned commands reject identity injection, unknown fields, invalid versions and targets', () => {
  for (const extra of [
    { version: 2 },
    { tenantId: 'tenant-b' },
    { recordId: 'private' },
    { url: 'https://example.invalid' },
  ])
    assert.equal(runCommand.safeParse({ ...command(), ...extra }).success, false);
  assert.equal(runCommand.safeParse(command()).success, true);
  assert.equal(
    effectCommand.safeParse({
      ...makeInput(identity('runner-a'), command()).effect,
      credential: 'fake',
    }).success,
    false,
  );
  assert.equal(
    reviewCommand.safeParse({
      version: 1,
      type: 'review.decide',
      requestId: randomUUID(),
      proposalDigest: 'wrong',
      decision: 'approve',
    }).success,
    false,
  );
  assert.equal(
    reviseCommand.safeParse({
      version: 1,
      type: 'proposal.revise',
      requestId: randomUUID(),
      expectedDigest: '0'.repeat(64),
      nextValue: 'changed',
      tenantId: 'tenant-b',
    }).success,
    false,
  );
  assert.equal(
    reviseCommand.safeParse({
      version: 2,
      type: 'proposal.revise',
      requestId: randomUUID(),
      expectedDigest: '0'.repeat(64),
      nextValue: 'changed',
    }).success,
    false,
  );
});
test('host fixture identity determines tenant and roles; callers cannot invent identities', () => {
  for (const value of [undefined, 'admin', '__proto__', [], { role: 'reviewer' }])
    assert.throws(() => identity(value));
  assert.throws(() => requireRole(identity('runner-a'), 'reviewer'));
  const copy = identity('runner-a');
  copy.tenantId = 'tenant-b';
  assert.equal(identity('runner-a').tenantId, 'tenant-a');
});
test('proposal digest includes destination, operation, arguments and safety; JSONB ordering is stable', () => {
  const input = makeInput(identity('runner-a'), command());
  assert.equal(digest({ b: 2, a: { d: 4, c: 3 } }), digest({ a: { c: 3, d: 4 }, b: 2 }));
  assert.notEqual(digest(input.effect), digest({ ...input.effect, value: 'changed' }));
  assert.notEqual(digest(input.effect), digest({ ...input.effect, tenantId: 'tenant-b' }));
  assert.equal(input.operationId, input.effect.operationId);
});
test('invalid persisted tenant cannot form a destination path', async () => {
  const input = makeInput(identity('runner-a'), command());
  const store = { profile: 'fixture' } as Store;
  const base = activities(store, 'http://127.0.0.1:1');
  await assert.rejects(base.prepare({ ...input, tenantId: '../tenant-a' }), /Invalid string/);
});
test('independent destination deduplicates same-key writes and detects changed-payload conflicts', async (t) => {
  const app = destination(':memory:');
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.close();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
  });
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const input = makeInput(identity('runner-a'), command());
  const send = (body: unknown) =>
    fetch(url + '/effects', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await send({ ...input.effect, tenantId: 'enterprise-west' })).status, 400);
  assert.equal((await fetch(`${url}/records/enterprise-west/record-001`)).status, 404);
  assert.equal((await fetch(`${url}/records/tenant%2da/record-001`)).status, 404);
  const first = await send(input.effect),
    again = await send(input.effect);
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.deepEqual(await first.json(), await again.json());
  assert.equal((await send({ ...input.effect, value: 'different' })).status, 409);
  const stats = await (await fetch(`${url}/stats/tenant-a/${input.operationId}`)).json();
  assert.deepEqual(stats, { effects: 1, dispatches: 2 });
  const unsafe = { ...input.effect, operationId: randomUUID(), safety: 'non_repeatable' };
  await send(unsafe);
  await send(unsafe);
  assert.deepEqual(await (await fetch(`${url}/stats/tenant-a/${unsafe.operationId}`)).json(), {
    effects: 2,
    dispatches: 2,
  });
});
