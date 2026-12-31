import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import type { Client } from '@temporalio/client';
import {
  BoundaryError,
  capabilityWorkflowReference,
  digest,
  type Principal,
  type CapabilityWorkflowReference,
} from '../../../src/contracts';
import type { Store } from '../../../src/store';
import { createRunApi } from '../../src/api';
import { dispatcher } from '../../src/dispatch';
import { createPackingApplication } from '../../src/examples/packing-label';
import type { runClient } from '../../client.mjs';

export async function packingJourney(
  t: TestContext,
  client: typeof runClient,
  owner: Principal,
  destination: string,
  tenant: Store,
  peer: Store,
  executor: Store,
) {
  const example = createPackingApplication(
    digest('packing-example-v1'),
    owner.tenantId,
    destination,
  );
  const app = example.application;
  const receipts = new Map<string, unknown>();
  let writes = 0;
  const worker = app.worker(executor, {
    destination,
    adapters: [
      {
        capability: app.pins.reviewed[0]!,
        async dispatch({ effect, proposalDigest }) {
          writes++;
          assert.equal(digest(effect), proposalDigest);
          const receipt = {
            kind: 'capability-receipt',
            operationId: effect.operationId,
            proposalDigest,
            tenantId: effect.tenantId,
            capability: effect.capability,
            evidence: {
              order: effect.resource.order,
              units: effect.resource.units,
              delivery: effect.args.delivery,
            },
          };
          receipts.set(effect.operationId, receipt);
          return receipt;
        },
        async lookupReceipt({ effect }) {
          return receipts.get(effect.operationId);
        },
      },
    ],
  });
  // Controlled scheduler and counted synthetic destination, actual service and activities.
  let ref: CapabilityWorkflowReference;
  const deliver = dispatcher(app.dispatcher(executor), {
    withDeadline: (_d: number, f: () => Promise<unknown>) => f(),
    withAbortSignal: (_s: AbortSignal, f: () => Promise<unknown>) => f(),
    workflow: {
      async start(name: string, { args }: { args: [string, string] }) {
        if (name === 'documentReport') return worker.documentReport(...args);
        assert.equal(name, 'reviewedCapability');
        ref = capabilityWorkflowReference.parse(args[0]);
        await worker.prepareCapability(ref);
      },
      getHandle: () => ({
        async executeUpdate(name: string, { args: [id] }: { args: [string] }) {
          if (name === 'reviseProposal') {
            ref = await worker.reviseCapability(ref, id);
            return ref.proposalDigest;
          }
          assert.equal(name, 'reviewDecision');
          const decision = await worker.decideCapability(ref, id);
          assert.equal(decision, 'approve');
          const result = await worker.writeCapability(ref);
          assert.deepEqual(await worker.writeCapability(ref), result);
          await worker.transitionCapability(ref, result.status, result);
          return decision;
        },
      }),
    },
  } as unknown as Client);
  const identities = new Map<string, Principal>();
  const api = createRunApi(
    new Map([
      [owner.tenantId, app.service(tenant)],
      ['warehouse_18', app.service(peer)],
    ]),
    {
      deliveryRuntime: 'controlled',
      auth: {
        resolve(request) {
          const principal = identities.get(request.headers.authorization ?? '');
          if (!principal) throw new BoundaryError(401, 'unauthenticated');
          return { principal, expiresAt: Date.now() + 60000 };
        },
      },
    },
  );
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  const address = api.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  function as(principal: Principal) {
    const bearerToken = randomBytes(32).toString('base64url');
    identities.set('Bearer ' + bearerToken, principal);
    return client(origin, { bearerToken });
  }
  const runner = as(owner),
    reviewer = as({ ...owner, actorId: 'shipping', role: 'reviewer' });
  const self = as({ ...owner, role: 'reviewer' }),
    outsider = as({ ...owner, tenantId: 'warehouse_18' });
  const crossReviewer = as({
    ...owner,
    tenantId: 'warehouse_18',
    actorId: 'shipping',
    role: 'reviewer',
  });
  const request = example.report('Order: BOX-123\nUnits: 5', randomUUID());
  const report = await runner.submit(request);
  assert.deepEqual(await runner.submit(request), report);
  const next = randomUUID();
  const propose = () => example.propose(runner, report.id, next);
  await assert.rejects(propose(), /completed_packing_report_required/);
  await assert.rejects(example.propose(runner, randomUUID(), next), { status: 404 });
  await assert.rejects(example.propose(outsider, report.id, next), { status: 404 });
  const bad = await runner.submit(example.report('unreadable', randomUUID()));
  await deliver();
  assert.equal((await runner.get(bad.id)).outcome?.kind, 'refusal');
  await assert.rejects(example.propose(runner, bad.id, next), /completed_packing_report_required/);
  const snapshot = await runner.get(report.id);
  assert(snapshot.outcome?.kind === 'module-report');
  const wrong = { ...snapshot.outcome.report.module, digest: digest('unregistered') };
  for (const altered of [
    { ...snapshot, module: wrong },
    { ...snapshot, contentRetired: true as const },
    {
      ...snapshot,
      outcome: { ...snapshot.outcome, report: { ...snapshot.outcome.report, module: wrong } },
    },
    {
      ...snapshot,
      outcome: {
        ...snapshot.outcome,
        report: { ...snapshot.outcome.report, output: { order: 'BOX-123', units: 6 } },
      },
    },
  ])
    await assert.rejects(example.propose({ get: async () => altered }, report.id, next));
  const command = await propose();
  assert.deepEqual(await propose(), command);
  const { resource } = command.input;
  assert.deepEqual(resource, {
    order: 'BOX-123',
    units: 5,
    reportId: report.id,
    sourceDigest: snapshot.outcome.report.sourceDigest,
    outputDigest: snapshot.outcome.report.outputDigest,
  });
  await assert.rejects(outsider.submit(command), { status: 403 });
  await assert.rejects(
    runner.submit({
      ...command,
      input: { ...command.input, resource: { ...resource, order: 'BOX-456' } },
    }),
    { status: 403 },
  );
  await assert.rejects(
    runner.submit({ ...command, input: { ...command.input, args: { delivery: 'overnight' } } }),
    { status: 400 },
  );
  const { id } = await runner.submit(command);
  await deliver();
  const first = (await reviewer.get(id)).review;
  assert(first?.kind === 'capability-review');
  assert.deepEqual(first.resource, resource);
  const approve = (proposalDigest: string) => ({
    version: 1 as const,
    type: 'review.decide' as const,
    requestId: randomUUID(),
    decision: 'approve' as const,
    proposalDigest,
  });
  await assert.rejects(self.command(id, approve(first.proposalDigest)), { status: 403 });
  await runner.command(id, {
    version: 1,
    type: 'proposal.revise-capability',
    requestId: randomUUID(),
    expectedDigest: first.proposalDigest,
    args: { delivery: 'express' },
  });
  await deliver();
  const current = (await reviewer.get(id)).review;
  assert(current?.kind === 'capability-review');
  assert.equal(current.proposalRevision, 2);
  assert.deepEqual(current.resource, resource);
  assert.deepEqual(current.args, { delivery: 'express' });
  assert.notEqual(current.operationId, first.operationId);
  await assert.rejects(reviewer.command(id, approve(first.proposalDigest)), { status: 409 });
  assert.equal(writes, 0);
  const decision = approve(current.proposalDigest);
  await assert.rejects(crossReviewer.command(id, decision), { status: 404 });
  const accepted = await reviewer.command(id, decision);
  assert.deepEqual(await reviewer.command(id, decision), accepted);
  await deliver();
  await deliver();
  const persisted = await runner.get(id);
  assert.equal(persisted.status, 'succeeded');
  assert.deepEqual(receipts.get(current.operationId), {
    kind: 'capability-receipt',
    operationId: current.operationId,
    tenantId: owner.tenantId,
    capability: command.input.capability,
    proposalDigest: current.proposalDigest,
    evidence: { order: 'BOX-123', units: 5, delivery: 'express' },
  });
  assert.deepEqual(persisted.outcome, {
    kind: 'effect-receipt',
    receipt: receipts.get(current.operationId),
  });
  assert.equal((await runner.submit(await propose())).id, id);
  assert.deepEqual(await runner.get(id), persisted);
  assert.deepEqual([writes, receipts.size, receipts.has(first.operationId)], [1, 1, false]);
}
