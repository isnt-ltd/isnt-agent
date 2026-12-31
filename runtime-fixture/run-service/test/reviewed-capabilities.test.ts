import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { z } from 'zod';
import type { Client } from '@temporalio/client';
import { Store } from '../../src/store';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { activities } from '../../src/activities';
import {
  digest,
  capabilityJson,
  capabilityWorkflowReference,
  compactCapabilityInput,
  isCapabilityInput,
  makeCapabilityInput,
  workflowId,
  type CapabilityWorkflowInput,
  type Principal,
} from '../../src/contracts';
import {
  ReviewedCapabilityRegistry,
  ReviewedCapabilityExecutor,
  reviewedCapabilityReference,
  reviewedDestinationBinding,
  type ReviewedCapabilityDescriptor,
  type ReviewedCapabilityAdapter,
} from '../../src/reviewed-capabilities';
import type { EvidenceRef } from '../../src/evidence';
import { RunService } from '../src/service';
import { createRunApi } from '../src/api';
import { dispatcher } from '../src/dispatch';
import { captureQualityCase, qualityCaptureEnabled } from './scoped-quality-observation';

const binding = {
  address: '127.0.0.1:7233',
  namespace: 'reviewed-qualification',
  destination: 'http://127.0.0.1:8092',
};
const first: Principal = { tenantId: 'custom-tenant_1', actorId: 'originator', role: 'runner' },
  second: Principal = { ...first, tenantId: 'other-tenant_2' };
const reviewer: Principal = { ...first, actorId: 'independent', role: 'reviewer' };
const resource = z.strictObject({
  assetId: z.string().regex(/^asset-[0-9]+$/),
  expectedVersion: z.number().int().positive(),
});
const args = z.strictObject({
  quantity: z.number().int().min(1).max(100),
  note: z.string().max(40),
});
const receipt = z.strictObject({
  transactionId: z.string().uuid(),
  updatedQuantity: z.number().int(),
});
const descriptor: ReviewedCapabilityDescriptor = {
  manifest: {
    id: 'inventory-adjust@1',
    implementationSha256: digest('synthetic adapter v1'),
    contractSha256: digest('resource args receipt v1'),
    destinationBindingDigest: reviewedDestinationBinding(binding.destination),
    deadlineMs: 1000,
  },
  resource,
  args,
  receipt,
  matchesReceipt: (effect, evidence) => evidence.updatedQuantity === effect.args.quantity,
};
const ref = reviewedCapabilityReference(descriptor.manifest);
const submission = () => ({
  version: 1 as const,
  workflow: 'reviewed-capability' as const,
  requestId: randomUUID(),
  input: {
    capability: ref,
    resource: { assetId: 'asset-1', expectedVersion: 7 },
    args: { quantity: 5, note: 'approved change' },
  },
});
const database = process.env.SCOPED_CAPABILITY_TEST_DATABASE_URL;

test('immutable reviewed capability registry rejects ambiguous references, transformed inputs and invalid contracts', () => {
  assert.equal(capabilityJson.safeParse(JSON.parse('{"__proto__":{"x":1},"a":2}')).success, false);
  let nested: unknown = {};
  for (let n = 0; n < 40; n++) nested = { nested };
  assert.equal(capabilityJson.safeParse(nested).success, false);
  assert.throws(
    () => new ReviewedCapabilityRegistry([descriptor, descriptor], () => true),
    /duplicate_reviewed_capability/,
  );
  const registry = new ReviewedCapabilityRegistry(
    [descriptor],
    (tenant) => tenant === first.tenantId,
  );
  assert.throws(
    () =>
      registry.validate(
        first.tenantId,
        { ...submission().input, capability: { ...ref, digest: '0'.repeat(64) } },
        true,
      ),
    /reviewed_capability_denied/,
  );
  assert.throws(
    () => registry.validate(second.tenantId, submission().input, true),
    /reviewed_capability_denied/,
  );
  assert.throws(
    () =>
      registry.validate(
        first.tenantId,
        {
          ...submission().input,
          args: { quantity: 5, note: 'valid', url: 'http://example.invalid' },
        },
        true,
      ),
    /invalid_capability_material/,
  );
  const constrained = new ReviewedCapabilityRegistry(
    [descriptor],
    (_tenant, _ref, resource, args) => resource.assetId === 'asset-1' && args.quantity === 5,
  );
  assert.throws(
    () =>
      constrained.validate(
        first.tenantId,
        { ...submission().input, resource: { assetId: 'asset-2', expectedVersion: 7 } },
        true,
      ),
    /reviewed_capability_denied/,
  );
  const transformed = new ReviewedCapabilityRegistry(
    [
      {
        ...descriptor,
        args: args.transform((value) => ({ ...value, quantity: value.quantity + 1 })),
      },
    ],
    () => true,
  );
  assert.throws(
    () => transformed.validate(first.tenantId, submission().input, true),
    /invalid_capability_material/,
  );
  const request = submission(),
    input = makeCapabilityInput(
      first,
      {
        version: 1,
        type: 'run.reviewed-capability',
        requestId: request.requestId,
        ...request.input,
      },
      descriptor.manifest.destinationBindingDigest,
    );
  const bound = {
    kind: 'capability-receipt',
    operationId: input.operationId,
    tenantId: first.tenantId,
    proposalDigest: input.proposalDigest,
    capability: ref,
    evidence: { transactionId: randomUUID(), updatedQuantity: 5 },
  };
  assert.deepEqual(registry.receipt(input, bound), bound);
  for (const invalid of [
    { ...bound, tenantId: second.tenantId },
    { ...bound, proposalDigest: '0'.repeat(64) },
    { ...bound, operationId: randomUUID() },
    { ...bound, evidence: { transactionId: 'not-uuid', updatedQuantity: 5 } },
    { ...bound, evidence: { transactionId: randomUUID(), updatedQuantity: 6 } },
  ])
    assert.throws(() => registry.receipt(input, invalid));
});

test(
  'protected tenant API and executor reuse revision, role, deadline, single dispatch and separate receipt recovery',
  { skip: !database, timeout: 30000 },
  async (t) => {
    const owner = new Store(database!, 'scoped');
    t.after(() => owner.close());
    await new RunService(owner).init();
    await owner.bindExecutor(binding.address, binding.namespace, binding.destination);
    const urls: Record<string, string> = {};
    for (const role of [
      'capability_tenant_a',
      'capability_tenant_b',
      'capability_executor',
      'capability_authority',
    ]) {
      const url = new URL(database!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      urls[role] = url.href;
    }
    await installScopedDatabaseBoundary(owner, {
      tenants: [
        { tenantId: first.tenantId, role: 'capability_tenant_a' },
        { tenantId: second.tenantId, role: 'capability_tenant_b' },
      ],
      executorRole: 'capability_executor',
      authorityRole: 'capability_authority',
    });
    const left = await openScopedDatabase(urls.capability_tenant_a!, {
      kind: 'tenant',
      tenantId: first.tenantId,
    });
    t.after(() => left.close());
    const right = await openScopedDatabase(urls.capability_tenant_b!, {
      kind: 'tenant',
      tenantId: second.tenantId,
    });
    t.after(() => right.close());
    const executor = await openScopedExecutor(urls.capability_executor!, binding);
    t.after(() => executor.close());
    const authority = await openScopedDatabase(urls.capability_authority!, { kind: 'authority' });
    t.after(() => authority.close());
    let permitted = true,
      permitCalls = 0,
      expireAt = Infinity,
      authorityExpired = false;
    const source = 'fixture asset evidence: version 7';
    const evidenceRef = (text: string, revision = 1): EvidenceRef => ({
      version: 1,
      sourceId: 'asset-proof',
      revision,
      mediaType: 'text/plain',
      sha256: createHash('sha256').update(text).digest('hex'),
    });
    const firstEvidence = evidenceRef(source);
    const laterEvidence = evidenceRef('different version', 2);
    const entries = new Map([
      [digest(firstEvidence), source],
      [digest(laterEvidence), 'different version'],
    ]);
    const evidenceDescriptor = {
      ...descriptor,
      manifest: {
        ...descriptor.manifest,
        id: 'inventory-evidence@1',
        evidencePolicy: 'asset-proof@1',
      },
    };
    const evidenceCapability = reviewedCapabilityReference(evidenceDescriptor.manifest);
    const citedDescriptor: ReviewedCapabilityDescriptor = {
      ...evidenceDescriptor,
      manifest: {
        ...evidenceDescriptor.manifest,
        id: 'inventory-citations@1',
        citedArgumentFields: ['quantity', 'note'],
      },
    };
    const citedCapability = reviewedCapabilityReference(citedDescriptor.manifest);
    const locator = (field: string, startByte: number, endByte: number) => ({
      field,
      reference: firstEvidence,
      startByte,
      endByte,
      sha256: createHash('sha256')
        .update(Buffer.from(source).subarray(startByte, endByte))
        .digest('hex'),
    });
    const originalCitations = [locator('quantity', 0, 7), locator('note', 8, 13)];
    const revisedCitations = [locator('quantity', 14, 22), locator('note', 8, 13)];
    const citedSubmission = () => ({
      ...submission(),
      input: {
        ...submission().input,
        capability: citedCapability,
        evidence: [firstEvidence],
        citations: originalCitations,
      },
    });
    let evidencePermitted = true,
      wrongScope = false,
      catalogReads = 0;
    const catalog = {
      permits: (access: import('../../src/evidence').EvidenceAccess) =>
        evidencePermitted &&
        access.tenantId === first.tenantId &&
        [evidenceCapability.digest, citedCapability.digest].includes(access.subject.digest) &&
        access.policy === evidenceDescriptor.manifest.evidencePolicy,
      resolve: (access: import('../../src/evidence').EvidenceAccess, reference: EvidenceRef) => {
        catalogReads++;
        return {
          tenantId: wrongScope ? second.tenantId : access.tenantId,
          reference,
          content: entries.get(digest(reference)) ?? 'wrong content',
        };
      },
    };
    const evidenceSubmission = (evidence: EvidenceRef[] = [firstEvidence]) => {
      const submit = submission();
      return { ...submit, input: { ...submit.input, capability: evidenceCapability, evidence } };
    };
    const registry = new ReviewedCapabilityRegistry(
      [descriptor, evidenceDescriptor, citedDescriptor],
      (tenant, capability) => {
        if (++permitCalls >= expireAt) authorityExpired = true;
        return (
          permitted &&
          (tenant === first.tenantId ||
            ([evidenceCapability.id, citedCapability.id].includes(capability.id) &&
              tenant === second.tenantId))
        );
      },
      catalog,
    );
    const counted = new DatabaseSync(':memory:');
    t.after(() => counted.close());
    counted.exec(
      'CREATE TABLE dispatches(operation TEXT PRIMARY KEY);CREATE TABLE receipts(operation TEXT PRIMARY KEY,receipt TEXT NOT NULL)',
    );
    let lost = true,
      lookupReachable = false,
      invalidLookup = false,
      lookupReads = 0;
    const baseAdapter: ReviewedCapabilityAdapter = {
      capability: ref,
      async dispatch({ effect, proposalDigest }) {
        assert.equal(digest(effect), proposalDigest);
        assert.equal(effect.tenantId, first.tenantId);
        assert.equal(effect.resource.assetId, 'asset-1');
        const evidence = {
          kind: 'capability-receipt',
          operationId: effect.operationId,
          tenantId: effect.tenantId,
          proposalDigest: digest(effect),
          capability: effect.capability,
          evidence: { transactionId: randomUUID(), updatedQuantity: effect.args.quantity },
        };
        counted.exec('BEGIN');
        counted.prepare('INSERT INTO dispatches VALUES(?)').run(effect.operationId);
        counted
          .prepare('INSERT INTO receipts VALUES(?,?)')
          .run(effect.operationId, JSON.stringify(evidence));
        counted.exec('COMMIT');
        if (lost) throw Error('lost destination acknowledgment');
        return evidence;
      },
      async lookupReceipt({ effect }) {
        lookupReads++;
        if (!lookupReachable) throw Error('receipt temporarily unavailable');
        const found = counted
          .prepare('SELECT receipt FROM receipts WHERE operation=?')
          .get(effect.operationId);
        if (!found) return undefined;
        const stored = JSON.parse(String(found.receipt));
        return invalidLookup ? { ...stored, proposalDigest: '0'.repeat(64) } : stored;
      },
    };
    const evidenceAdapter: ReviewedCapabilityAdapter = {
      ...baseAdapter,
      capability: evidenceCapability,
      async dispatch(invocation) {
        assert(invocation.evidenceContext && Object.isFrozen(invocation.evidenceContext));
        assert.deepEqual(invocation.evidenceContext.snapshots, [
          { reference: firstEvidence, content: source },
        ]);
        assert.equal(invocation.evidenceContext.digest, invocation.effect.contextDigest);
        return baseAdapter.dispatch(invocation);
      },
      async lookupReceipt(invocation) {
        assert.equal(invocation.evidenceContext, undefined);
        return baseAdapter.lookupReceipt(invocation);
      },
    };
    // Observe every cited-adapter dispatch before assertions or the unique write transaction.
    const citedDispatchAttempts: { operationId: string; proposalDigest: string }[] = [];
    const citedAdapter: ReviewedCapabilityAdapter = {
      ...evidenceAdapter,
      capability: citedCapability,
      async dispatch(invocation) {
        citedDispatchAttempts.push({
          operationId: invocation.effect.operationId,
          proposalDigest: invocation.proposalDigest,
        });
        assert.deepEqual(invocation.effect.citations, revisedCitations);
        return evidenceAdapter.dispatch(invocation);
      },
    };
    const adapter = new ReviewedCapabilityExecutor(registry, [
      baseAdapter,
      evidenceAdapter,
      citedAdapter,
    ]);
    const base = activities(executor, binding.destination, undefined, undefined, adapter),
      dispatchService = new RunService(executor, undefined, registry);
    const runs = new Map<string, CapabilityWorkflowInput>();
    const historyPayloads: unknown[] = [];
    const appeared = (value: unknown) => {
      historyPayloads.push(value);
      return value;
    };
    const compactWrite = async (input: CapabilityWorkflowInput) => {
      const ref = compactCapabilityInput(input);
      appeared(ref);
      const outcome = await base.writeCapability(ref);
      appeared(outcome);
      return outcome;
    };
    const compactTransition = async (
      input: CapabilityWorkflowInput,
      outcome: { status: 'succeeded' | 'unknown_external_result' },
    ) => {
      const ref = compactCapabilityInput(input);
      appeared([ref, outcome.status, outcome]);
      await base.transitionCapability(ref, outcome.status, outcome);
    };
    const temporal = {
      withDeadline: (_d: number, f: () => Promise<unknown>) => f(),
      withAbortSignal: (_s: AbortSignal, f: () => Promise<unknown>) => f(),
      workflow: {
        async start(name: string, options: { workflowId: string; args: [unknown] }) {
          appeared(options.args);
          if (name === 'reconcileEffect') {
            await base.reconcileReceipt(String(options.args[0]));
            return;
          }
          assert.equal(name, 'reviewedCapability');
          const ref = capabilityWorkflowReference.parse(options.args[0]);
          appeared(await base.prepareCapability(ref));
          const input = await executor.capabilityProposal(ref, true);
          assert.equal(workflowId(input), options.workflowId);
          runs.set(options.workflowId, input);
        },
        getHandle(id: string) {
          return {
            async executeUpdate(name: string, options: { args: [string] }) {
              const input = runs.get(id)!;
              const ref = compactCapabilityInput(input);
              appeared([ref, options.args[0]]);
              if (name === 'reviseProposal') {
                const next = await base.reviseCapability(ref, options.args[0]);
                appeared(next);
                runs.set(id, await executor.capabilityProposal(next, true));
                return next.proposalDigest;
              }
              assert.equal(name, 'reviewDecision');
              const decision = await base.decideCapability(ref, options.args[0]);
              appeared(decision);
              return decision;
            },
          };
        },
      },
    } as unknown as Client;
    const deliver = dispatcher(dispatchService, temporal);
    let principal = first;
    const serviceA = new RunService(left, undefined, registry);
    const api = createRunApi(
      new Map([
        [first.tenantId, serviceA],
        [second.tenantId, new RunService(right, undefined, registry)],
      ]),
      { auth: { resolve: () => ({ principal, expiresAt: Date.now() + 60000 }) } },
    );
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const bound = api.address();
    assert(bound && typeof bound !== 'string');
    t.after(async () => {
      api.closeAllConnections();
      await new Promise<void>((done) => api.close(() => done()));
    });
    const request = async (
      p: Principal,
      path: string,
      status: number,
      body?: unknown,
      observe?: (status: number) => void,
    ) => {
      principal = p;
      const response = await fetch(`http://127.0.0.1:${bound.port}${path}`, {
        ...(body
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {}),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, status, `${path}: ${await response.clone().text()}`);
      observe?.(response.status);
      return response.json();
    };
    const submit = submission();
    await request(second, '/v1/runs', 403, submit);
    await request(first, '/v1/runs', 403, {
      ...submit,
      input: { ...submit.input, capability: { ...ref, digest: '0'.repeat(64) } },
    });
    await request(first, '/v1/runs', 400, {
      ...submit,
      input: { ...submit.input, args: { quantity: -1, note: 'invalid' } },
    });
    const expiredAdmission = submission();
    expireAt = permitCalls + 2;
    authorityExpired = false;
    await assert.rejects(
      serviceA.submit(first, expiredAdmission, () => {
        if (authorityExpired) throw Error('credential_expired');
      }),
      /credential_expired/,
    );
    assert.equal(
      (
        await owner.pool.query('SELECT 1 FROM runtime_runs WHERE request_id=$1', [
          expiredAdmission.requestId,
        ])
      ).rowCount,
      0,
    );
    expireAt = Infinity;
    authorityExpired = false;
    const admitted = await request(first, '/v1/runs', 202, submit);
    assert.equal(admitted.definition, 'reviewed-capability@1');
    assert.deepEqual(await request(first, '/v1/chat/commands', 200, submit), admitted);
    const path = '/v1/runs/' + admitted.id;
    await deliver();
    const original = runs.get(workflowId({ tenantId: first.tenantId, runId: admitted.id }))!;
    const denials: Record<string, unknown> = {};
    const observeDenial = (key: string, p: Principal, command?: unknown) => (status: number) => {
      denials[key] = { principal: p, status, command: command ?? null };
    };
    await request(second, path, 404, undefined, observeDenial('crossRead', second));
    const pending = await request(reviewer, path, 200);
    assert.equal(pending.review.kind, 'capability-review');
    assert.deepEqual(pending.review.resource, submit.input.resource);
    assert.deepEqual(pending.review.args, submit.input.args);
    const approve = (proposalDigest: string) => ({
      version: 1,
      type: 'review.decide',
      requestId: randomUUID(),
      proposalDigest,
      decision: 'approve',
    });
    const selfReviewer = { ...first, role: 'reviewer' as const },
      selfApproval = approve(original.proposalDigest);
    await request(
      selfReviewer,
      path + '/commands',
      403,
      selfApproval,
      observeDenial('self', selfReviewer, selfApproval),
    );
    const revision = {
      version: 1,
      type: 'proposal.revise-capability',
      requestId: randomUUID(),
      expectedDigest: original.proposalDigest,
      args: { quantity: 9, note: 'revised' },
    };
    expireAt = permitCalls + 1;
    authorityExpired = false;
    await assert.rejects(
      serviceA.command(admitted.id, first, revision, () => {
        if (authorityExpired) throw Error('credential_expired');
      }),
      /credential_expired/,
    );
    assert.equal(
      (await owner.pool.query('SELECT 1 FROM runtime_revisions WHERE run_id=$1', [admitted.id]))
        .rowCount,
      0,
    );
    expireAt = Infinity;
    authorityExpired = false;
    const acceptedRevision = await request(first, path + '/commands', 202, revision);
    const revisionRow = (
      await owner.pool.query('SELECT input FROM runtime_revisions WHERE id=$1', [
        acceptedRevision.commandId,
      ])
    ).rows[0].input;
    const damaged = [
      { ...revisionRow, expiresAt: revisionRow.expiresAt + 10000 },
      {
        ...revisionRow,
        effect: { ...revisionRow.effect, resource: { assetId: 'asset-99', expectedVersion: 7 } },
      },
    ];
    for (const bad of damaged) {
      await owner.pool.query('UPDATE runtime_revisions SET input=$2 WHERE id=$1', [
        acceptedRevision.commandId,
        bad,
      ]);
      await assert.rejects(
        base.reviseCapability(compactCapabilityInput(original), acceptedRevision.commandId),
        /input_mismatch/,
      );
      assert.equal(
        (
          await owner.pool.query('SELECT 1 FROM runtime_events WHERE run_id=$1 AND source_key=$2', [
            admitted.id,
            'revision-applied/' + acceptedRevision.commandId,
          ])
        ).rowCount,
        0,
      );
    }
    await owner.pool.query('UPDATE runtime_revisions SET input=$2 WHERE id=$1', [
      acceptedRevision.commandId,
      revisionRow,
    ]);
    await deliver();
    await owner.pool.query('UPDATE runtime_revisions SET input=$2 WHERE id=$1', [
      acceptedRevision.commandId,
      damaged[0],
    ]);
    await assert.rejects(
      base.reviseCapability(compactCapabilityInput(original), acceptedRevision.commandId),
      /input_mismatch/,
    );
    await owner.pool.query('UPDATE runtime_revisions SET input=$2 WHERE id=$1', [
      acceptedRevision.commandId,
      revisionRow,
    ]);
    const revised = runs.get(workflowId(original))!;
    assert.notEqual(revised.operationId, original.operationId);
    const staleApproval = approve(original.proposalDigest);
    await request(
      reviewer,
      path + '/commands',
      409,
      staleApproval,
      observeDenial('stale', reviewer, staleApproval),
    );
    const revisedSnapshot = qualityCaptureEnabled ? await request(reviewer, path, 200) : undefined;
    const crossReviewer = { ...second, role: 'reviewer' as const },
      crossApproval = approve(revised.proposalDigest);
    if (qualityCaptureEnabled)
      await request(
        crossReviewer,
        path + '/commands',
        404,
        crossApproval,
        observeDenial('crossApprove', crossReviewer, crossApproval),
      );
    const beforeApproval = qualityCaptureEnabled
      ? {
          dispatches: Number(counted.prepare('SELECT count(*) AS n FROM dispatches').get()!.n),
          receipts: Number(counted.prepare('SELECT count(*) AS n FROM receipts').get()!.n),
          decisions: (
            await owner.pool.query(
              'SELECT count(*)::int AS n FROM runtime_decisions WHERE run_id=$1',
              [admitted.id],
            )
          ).rows[0].n,
        }
      : undefined;
    const approval = approve(revised.proposalDigest);
    const decision = await request(reviewer, path + '/commands', 202, approval);
    await assert.rejects(
      base.decideCapability(
        { ...compactCapabilityInput(revised), expiresAt: revised.expiresAt + 10000 },
        decision.commandId,
      ),
      /input_mismatch/,
    );
    assert.equal(
      (
        await owner.pool.query("SELECT 1 FROM runtime_events WHERE run_id=$1 AND type='approved'", [
          admitted.id,
        ])
      ).rowCount,
      0,
    );
    await deliver();
    await assert.rejects(base.writeCapability(compactCapabilityInput(original)), /input_mismatch/);
    const outcome = await compactWrite(revised);
    assert.equal(outcome.status, 'unknown_external_result');
    await compactTransition(revised, outcome);
    assert.deepEqual(await compactWrite(revised), outcome);
    assert.equal(Number(counted.prepare('SELECT count(*) AS n FROM dispatches').get()!.n), 1);
    assert.equal(
      counted.prepare('SELECT * FROM receipts WHERE operation=?').get(original.operationId),
      undefined,
    );
    lookupReachable = true;
    const reconcile = {
      version: 1,
      type: 'effect.reconcile',
      requestId: randomUUID(),
      proposalDigest: revised.proposalDigest,
      operationId: revised.operationId,
    };
    invalidLookup = true;
    const invalid = await request(reviewer, path + '/commands', 202, reconcile);
    await deliver();
    const invalidResult = await request(reviewer, path + '/commands/' + invalid.commandId, 200);
    assert.equal(invalidResult.reconciliation.status, 'receipt_invalid');
    invalidLookup = false;
    await request(reviewer, path + '/commands', 202, { ...reconcile, requestId: randomUUID() });
    await deliver();
    const recovered = await request(reviewer, path, 200);
    assert.equal(recovered.status, 'unknown');
    assert.equal(recovered.reconciliation.attempt.result.status, 'receipt_found');
    assert.equal(recovered.reconciliation.attempt.result.receipt.evidence.updatedQuantity, 9);
    const receiptAttempt = recovered.reconciliation.attempt;
    const forged = {
      ...receiptAttempt.result,
      receipt: { ...receiptAttempt.result.receipt, operationId: randomUUID() },
    };
    await owner.pool.query('UPDATE runtime_reconciliations SET result=$2 WHERE id=$1', [
      receiptAttempt.commandId,
      forged,
    ]);
    await request(reviewer, path + '/commands/' + receiptAttempt.commandId, 503);
    await assert.rejects(
      executor.finishReconciliation(receiptAttempt.commandId, receiptAttempt.result),
      /receipt_mismatch/,
    );
    await owner.pool.query('UPDATE runtime_reconciliations SET result=$2 WHERE id=$1', [
      receiptAttempt.commandId,
      receiptAttempt.result,
    ]);
    assert.equal(Number(counted.prepare('SELECT count(*) AS n FROM dispatches').get()!.n), 1);
    assert(lookupReads >= 2);
    if (qualityCaptureEnabled) {
      const run = (
        await owner.pool.query(
          'SELECT id,tenant_id,principal,current_digest,status FROM runtime_runs WHERE id=$1',
          [admitted.id],
        )
      ).rows[0];
      const decisions = (
        await owner.pool.query(
          'SELECT run_id,tenant_id,command,principal,id FROM runtime_decisions WHERE run_id=$1',
          [admitted.id],
        )
      ).rows;
      const revisions = (
        await owner.pool.query(
          'SELECT id,run_id,tenant_id,command,principal FROM runtime_revisions WHERE run_id=$1',
          [admitted.id],
        )
      ).rows;
      const reconciled = (
        await owner.pool.query(
          'SELECT id,run_id,tenant_id,command,principal,result FROM runtime_reconciliations WHERE id=$1',
          [receiptAttempt.commandId],
        )
      ).rows;
      const events = (
        await owner.pool.query(
          'SELECT id::text,source_key,type FROM runtime_events WHERE run_id=$1 ORDER BY runtime_events.id',
          [admitted.id],
        )
      ).rows;
      const effects = (
        await owner.pool.query(
          'SELECT operation_id,status,epoch,result FROM runtime_effects WHERE run_id=$1 ORDER BY operation_id',
          [admitted.id],
        )
      ).rows;
      const independent = (op: string) => {
        const row = counted.prepare('SELECT receipt FROM receipts WHERE operation=?').get(op);
        return {
          operationId: op,
          dispatches: Number(
            counted.prepare('SELECT count(*) AS n FROM dispatches WHERE operation=?').get(op)!.n,
          ),
          receipts: Number(
            counted.prepare('SELECT count(*) AS n FROM receipts WHERE operation=?').get(op)!.n,
          ),
          receipt: row ? JSON.parse(String(row.receipt)) : null,
        };
      };
      await captureQualityCase('capability-revised', {
        runId: admitted.id,
        run,
        originalEffect: original.effect,
        revisedEffect: revised.effect,
        originalReview: pending.review,
        revisedReview: revisedSnapshot.review,
        decisions,
        revisions,
        reconciled,
        events,
        effects,
        denials,
        beforeApproval,
        independent: [independent(original.operationId), independent(revised.operationId)],
        snapshot: await request(reviewer, path, 200),
      });
    }
    lost = false;
    const direct = await request(first, '/v1/runs', 202, submission());
    await deliver();
    const directInput = runs.get(workflowId({ tenantId: first.tenantId, runId: direct.id }))!;
    await request(
      reviewer,
      '/v1/runs/' + direct.id + '/commands',
      202,
      approve(directInput.proposalDigest),
    );
    await deliver();
    const completed = await compactWrite(directInput);
    assert.deepEqual(completed, { status: 'succeeded' });
    const persisted = await executor.capabilityOutcome(compactCapabilityInput(directInput));
    assert(persisted.result.status === 'succeeded');
    const missing = await openScopedExecutor(urls.capability_executor!, binding);
    t.after(() => missing.close());
    await owner.pool.query('UPDATE runtime_runs SET recovery_due=clock_timestamp() WHERE id=$1', [
      direct.id,
    ]);
    const [claim] = await missing.claimApprovedRecovery(1);
    assert(claim);
    await assert.rejects(
      missing.recoverClosedApproval(claim, 'COMPLETED'),
      /reviewed_capability_denied/,
    );
    const retiredStore = await openScopedExecutor(urls.capability_executor!, binding);
    t.after(() => retiredStore.close());
    new RunService(retiredStore, undefined, registry);
    assert.equal(await retiredStore.recoverClosedApproval(claim, 'COMPLETED'), true);
    const retired = activities(
      retiredStore,
      binding.destination,
      undefined,
      undefined,
      new ReviewedCapabilityExecutor(registry, []),
    );
    assert.deepEqual(await retired.writeCapability(compactCapabilityInput(directInput)), completed);
    const final = await request(reviewer, '/v1/runs/' + direct.id, 200);
    assert.deepEqual(final.outcome, { kind: 'effect-receipt', receipt: persisted.result.receipt });
    // Scheduler and activity result payloads contain no reviewed resource/args or receipt evidence.
    const serialized = JSON.stringify(historyPayloads);
    for (const secret of [
      'asset-1',
      'approved change',
      'revised',
      'updatedQuantity',
      'transactionId',
      'destinationBindingDigest',
      'resource',
      'args',
      'receipt',
    ])
      assert.equal(serialized.includes(secret), false, secret);
    const late = await request(first, '/v1/runs', 202, submission());
    await deliver();
    const lateInput = runs.get(workflowId({ tenantId: first.tenantId, runId: late.id }))!;
    const lateDecision = await request(
      reviewer,
      '/v1/runs/' + late.id + '/commands',
      202,
      approve(lateInput.proposalDigest),
    );
    const lateExpired = { ...lateInput, expiresAt: Date.now() - 1 };
    await owner.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [late.id, lateExpired]);
    await owner.pool.query('UPDATE runtime_proposals SET input=$3 WHERE run_id=$1 AND digest=$2', [
      late.id,
      lateInput.proposalDigest,
      lateExpired,
    ]);
    await assert.rejects(
      base.decide({ ...lateInput, expiresAt: Date.now() + 60000 }, lateDecision.commandId),
      /input_mismatch/,
    );
    assert.equal(
      (
        await owner.pool.query("SELECT 1 FROM runtime_events WHERE run_id=$1 AND type='approved'", [
          late.id,
        ])
      ).rowCount,
      0,
    );
    assert.equal(
      await base.decideCapability(compactCapabilityInput(lateExpired), lateDecision.commandId),
      'expired',
    );
    await deliver();
    const overdue = await request(first, '/v1/runs', 202, submission());
    await deliver();
    const overdueInput = runs.get(workflowId({ tenantId: first.tenantId, runId: overdue.id }))!;
    await request(
      reviewer,
      '/v1/runs/' + overdue.id + '/commands',
      202,
      approve(overdueInput.proposalDigest),
    );
    await deliver();
    const expired = { ...overdueInput, expiresAt: Date.now() - 1 };
    await owner.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [
      expired.runId,
      expired,
    ]);
    await owner.pool.query('UPDATE runtime_proposals SET input=$3 WHERE run_id=$1 AND digest=$2', [
      expired.runId,
      expired.proposalDigest,
      expired,
    ]);
    await assert.rejects(base.write(expired), /effect_not_authorized/);
    assert.equal((await base.resolveReviewDeadline(expired)).decision, 'expired');
    assert.equal(Number(counted.prepare('SELECT count(*) AS n FROM dispatches').get()!.n), 2);
    // Exact descriptor drift refuses admission, and role withdrawal blocks a first effect after accepted review.
    const next = await request(first, '/v1/runs', 202, submission());
    await deliver();
    const nextInput = runs.get(workflowId({ tenantId: first.tenantId, runId: next.id }))!;
    await request(
      reviewer,
      '/v1/runs/' + next.id + '/commands',
      202,
      approve(nextInput.proposalDigest),
    );
    await deliver();
    const driftStore = await openScopedExecutor(urls.capability_executor!, binding);
    t.after(() => driftStore.close());
    const driftDescriptor = {
      ...descriptor,
      manifest: { ...descriptor.manifest, implementationSha256: digest('changed implementation') },
    };
    const driftRegistry = new ReviewedCapabilityRegistry([driftDescriptor], () => true);
    const drift = activities(
      driftStore,
      binding.destination,
      undefined,
      undefined,
      new ReviewedCapabilityExecutor(driftRegistry, []),
    );
    await assert.rejects(drift.write(nextInput), /reviewed_capability_denied/);
    permitted = false;
    await assert.rejects(base.write(nextInput), /reviewed_capability_denied/);
    permitted = true;
    await t.test(
      'versioned evidence remains review-bound and receipt-only after authority withdrawal',
      async () => {
        const sample = evidenceSubmission();
        const preCatalog = catalogReads;
        await request(second, '/v1/runs', 403, sample);
        assert.equal(catalogReads, preCatalog);
        wrongScope = true;
        await request(first, '/v1/runs', 403, evidenceSubmission());
        wrongScope = false;
        await request(first, '/v1/runs', 403, evidenceSubmission([evidenceRef('forged')]));
        await request(first, '/v1/runs', 403, evidenceSubmission([evidenceRef(source, 77)]));
        await request(first, '/v1/runs', 400, evidenceSubmission([firstEvidence, firstEvidence]));
        await request(
          first,
          '/v1/runs',
          400,
          evidenceSubmission([{ ...firstEvidence, content: source } as EvidenceRef]),
        );
        await request(first, '/v1/runs', 403, {
          ...sample,
          input: { ...sample.input, capability: ref },
        });
        await request(first, '/v1/runs', 403, {
          ...submission(),
          input: { ...submission().input, capability: evidenceCapability },
        });
        assert.equal(
          (
            await owner.pool.query(
              "SELECT 1 FROM runtime_runs WHERE input->'command'->'capability'->>'id'=$1",
              [evidenceCapability.id],
            )
          ).rowCount,
          0,
        );
        const baselineReads = catalogReads;
        const admittedEvidence = await request(first, '/v1/runs', 202, sample);
        const evidencePath = '/v1/runs/' + admittedEvidence.id;
        assert.equal(catalogReads, baselineReads + 1);
        await request(second, evidencePath, 404);
        await deliver();
        const input = runs.get(
          workflowId({ tenantId: first.tenantId, runId: admittedEvidence.id }),
        )!;
        const canonical = (
          await owner.pool.query('SELECT input FROM runtime_runs WHERE id=$1', [input.runId])
        ).rows[0].input;
        assert.deepEqual(canonical.evidenceContext.snapshots, [
          { reference: firstEvidence, content: source },
        ]);
        assert.equal(Object.hasOwn(input, 'evidenceContext'), false);
        assert.equal(input.effect.contextDigest, canonical.evidenceContext.digest);
        entries.delete(digest(firstEvidence));
        evidencePermitted = false;
        assert.deepEqual(await request(first, '/v1/runs', 200, sample), admittedEvidence);
        assert.equal(catalogReads, baselineReads + 1);
        await request(first, '/v1/runs', 409, {
          ...sample,
          input: { ...sample.input, evidence: [laterEvidence] },
        });
        assert.equal(catalogReads, baselineReads + 1);
        evidencePermitted = true;
        const pending = await request(reviewer, evidencePath, 200);
        assert.deepEqual(pending.review.evidence, [firstEvidence]);
        assert.equal(pending.review.contextDigest, input.effect.contextDigest);
        assert(!JSON.stringify(pending).includes(source));
        await request(
          { ...first, role: 'reviewer' },
          evidencePath + '/commands',
          403,
          approve(input.proposalDigest),
        );
        const revision = {
          version: 1,
          type: 'proposal.revise-capability',
          requestId: randomUUID(),
          expectedDigest: input.proposalDigest,
          args: { quantity: 11, note: 'evidence revision' },
        };
        await request(first, evidencePath + '/commands', 400, {
          ...revision,
          evidence: [laterEvidence],
        });
        const revisedReceipt = await request(first, evidencePath + '/commands', 202, revision);
        assert.deepEqual(
          await request(first, evidencePath + '/commands', 200, revision),
          revisedReceipt,
        );
        await deliver();
        const changed = runs.get(workflowId(input))!;
        assert.notEqual(changed.proposalDigest, input.proposalDigest);
        assert.notEqual(changed.operationId, input.operationId);
        assert.deepEqual(changed.effect.evidence, input.effect.evidence);
        assert.equal(changed.effect.contextDigest, input.effect.contextDigest);
        assert.equal(catalogReads, baselineReads + 1);
        for (const table of ['runtime_proposals', 'runtime_revisions']) {
          const rows = await owner.pool.query('SELECT input FROM ' + table + ' WHERE run_id=$1', [
            input.runId,
          ]);
          assert(rows.rowCount);
          for (const { input } of rows.rows) {
            assert(!Object.hasOwn(input, 'evidenceContext'));
            assert(!JSON.stringify(input).includes(source));
          }
        }
        assert.deepEqual(
          (await owner.pool.query('SELECT input FROM runtime_runs WHERE id=$1', [input.runId]))
            .rows[0].input,
          canonical,
        );
        await request(reviewer, evidencePath + '/commands', 409, approve(input.proposalDigest));
        // Corrupted canonical content cannot be reviewed or used by a first claim, even if IDs and refs match.
        const damaged = structuredClone(canonical);
        damaged.evidenceContext.snapshots[0].content = 'tampered evidence';
        await owner.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [
          input.runId,
          damaged,
        ]);
        await request(reviewer, evidencePath, 503);
        await request(first, '/v1/runs', 503, sample);
        await request(reviewer, evidencePath + '/commands', 503, approve(changed.proposalDigest));
        await owner.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [
          input.runId,
          canonical,
        ]);
        const evidenceReviewer = { ...reviewer, actorId: 'evidence-reviewer' };
        const approval = approve(changed.proposalDigest);
        const approvalReply = await request(
          evidenceReviewer,
          evidencePath + '/commands',
          202,
          approval,
        );
        assert.deepEqual(
          await request(evidenceReviewer, evidencePath + '/commands', 200, approval),
          approvalReply,
        );
        await deliver();
        await assert.rejects(base.writeCapability(compactCapabilityInput(input)), /input_mismatch/);
        lost = true;
        lookupReachable = false;
        const result = await compactWrite(changed);
        assert.deepEqual(result, { status: 'unknown_external_result' });
        await compactTransition(changed, result);
        const stats = (id: string) =>
          Number(
            counted.prepare('SELECT count(*) AS n FROM dispatches WHERE operation=?').get(id)!.n,
          );
        assert.equal(stats(input.operationId), 0);
        assert.equal(stats(changed.operationId), 1);
        evidencePermitted = false;
        lookupReachable = true;
        await authority.revokeRole(evidenceReviewer);
        await request(evidenceReviewer, evidencePath, 403);
        // Recreate worker with a descriptor but no evidence catalog: receipt-only lookup needs no current evidence access.
        const receiptStore = await openScopedExecutor(urls.capability_executor!, binding);
        t.after(() => receiptStore.close());
        const receiptRegistry = new ReviewedCapabilityRegistry([evidenceDescriptor], () => false);
        const receiptWorker = activities(
          receiptStore,
          binding.destination,
          undefined,
          undefined,
          new ReviewedCapabilityExecutor(receiptRegistry, [evidenceAdapter]),
        );
        const reconcile = {
          version: 1,
          type: 'effect.reconcile',
          requestId: randomUUID(),
          proposalDigest: changed.proposalDigest,
          operationId: changed.operationId,
        };
        const reconciliation = await request(reviewer, evidencePath + '/commands', 202, reconcile);
        await receiptWorker.reconcileReceipt(reconciliation.commandId);
        await receiptWorker.reconcileReceipt(reconciliation.commandId);
        const recovered = await request(reviewer, evidencePath, 200);
        assert.equal(recovered.reconciliation.attempt.result.status, 'receipt_found');
        assert.equal(
          recovered.reconciliation.attempt.result.receipt.proposalDigest,
          changed.proposalDigest,
        );
        assert.equal(recovered.reconciliation.attempt.result.receipt.evidence.updatedQuantity, 11);
        assert.deepEqual(
          await receiptWorker.writeCapability(compactCapabilityInput(changed)),
          result,
        );
        assert.equal(stats(changed.operationId), 1);
        assert.equal(catalogReads, baselineReads + 1);
        const serialized = JSON.stringify(historyPayloads);
        for (const forbidden of [
          source,
          firstEvidence.sourceId,
          firstEvidence.sha256,
          canonical.evidenceContext.digest,
        ])
          assert(!serialized.includes(forbidden));
        evidencePermitted = true;
        entries.set(digest(firstEvidence), source);
        lost = false;
        const blocked = await request(first, '/v1/runs', 202, evidenceSubmission());
        await deliver();
        const blockedInput = runs.get(workflowId({ tenantId: first.tenantId, runId: blocked.id }))!;
        await request(
          reviewer,
          '/v1/runs/' + blocked.id + '/commands',
          202,
          approve(blockedInput.proposalDigest),
        );
        await deliver();
        evidencePermitted = false;
        await assert.rejects(
          base.writeCapability(compactCapabilityInput(blockedInput)),
          /reviewed_evidence_denied/,
        );
        await base.transitionCapability(compactCapabilityInput(blockedInput), 'failed');
        assert.equal((await request(reviewer, '/v1/runs/' + blocked.id, 200)).status, 'failed');
        assert.equal(stats(blockedInput.operationId), 0);
        evidencePermitted = true;
        // Crash after the durable claim and committed destination write but before result persistence.
        const interrupted = await request(first, '/v1/runs', 202, evidenceSubmission());
        await deliver();
        const interruptedInput = runs.get(
          workflowId({ tenantId: first.tenantId, runId: interrupted.id }),
        )!;
        const interruptedReviewer = { ...reviewer, actorId: 'interrupted-reviewer' };
        await request(
          interruptedReviewer,
          '/v1/runs/' + interrupted.id + '/commands',
          202,
          approve(interruptedInput.proposalDigest),
        );
        await deliver();
        const crash = t.mock.method(executor, 'finishEffect', async () => {
          throw new Error('lost_completion');
        });
        await assert.rejects(
          base.writeCapability(compactCapabilityInput(interruptedInput)),
          /reviewed_capability_activity_failed/,
        );
        crash.mock.restore();
        const effect = (
          await owner.pool.query(
            'SELECT status,epoch,result FROM runtime_effects WHERE operation_id=$1',
            [interruptedInput.operationId],
          )
        ).rows[0];
        assert.deepEqual(effect, { status: 'dispatching', epoch: 1, result: null });
        assert.equal(stats(interruptedInput.operationId), 1);
        const interruptedReads = catalogReads;
        evidencePermitted = false;
        entries.delete(digest(firstEvidence));
        await authority.revokeRole(interruptedReviewer);
        lookupReachable = true;
        const recoveredWrite = await receiptWorker.writeCapability(
          compactCapabilityInput(interruptedInput),
        );
        assert.deepEqual(recoveredWrite, { status: 'succeeded' });
        await receiptWorker.transitionCapability(
          compactCapabilityInput(interruptedInput),
          'succeeded',
          recoveredWrite,
        );
        const interruptedFinal = await request(reviewer, '/v1/runs/' + interrupted.id, 200);
        assert.equal(
          interruptedFinal.outcome.receipt.proposalDigest,
          interruptedInput.proposalDigest,
        );
        assert.equal(stats(interruptedInput.operationId), 1);
        assert.equal(catalogReads, interruptedReads);
        evidencePermitted = true;
      },
    );
    await authority.revokeRole(reviewer);
    await assert.rejects(base.write(nextInput), /role_revoked/);
    assert.equal(Number(counted.prepare('SELECT count(*) AS n FROM dispatches').get()!.n), 4);
    await t.test(
      'cited arguments require exact complete locators across two-person revision and receipt-only recovery',
      async () => {
        const reviewer: Principal = { ...first, actorId: 'citation-observer', role: 'reviewer' };
        entries.set(digest(firstEvidence), source);
        evidencePermitted = true;
        const countRuns = async () =>
          Number(
            (
              await owner.pool.query(
                "SELECT count(*)::int AS count FROM runtime_runs WHERE input->'command'->'capability'->>'id'=$1",
                [citedCapability.id],
              )
            ).rows[0].count,
          );
        const count = await countRuns();
        const sample = citedSubmission();
        const { citations: _original, ...withoutCitations } = sample.input;
        await request(first, '/v1/runs', 400, { ...sample, input: withoutCitations });
        for (const invalid of [
          originalCitations.slice(0, 1),
          [originalCitations[0], originalCitations[0], originalCitations[1]],
          [...originalCitations, locator('undeclared', 0, 1)],
          [{ ...originalCitations[0], sha256: '0'.repeat(64) }, originalCitations[1]],
          [{ ...originalCitations[0], reference: laterEvidence }, originalCitations[1]],
          [{ ...originalCitations[0], endByte: 999 }, originalCitations[1]],
        ])
          await request(first, '/v1/runs', 400, {
            ...sample,
            input: { ...sample.input, citations: invalid },
          });
        assert.equal(await countRuns(), count);
        const beforeCatalog = catalogReads;
        await request(second, '/v1/runs', 403, sample);
        assert.equal(catalogReads, beforeCatalog);
        const admission = await request(first, '/v1/runs', 202, sample);
        assert.equal(catalogReads, beforeCatalog + 1);
        const path = '/v1/runs/' + admission.id;
        const denials: Record<string, unknown> = {};
        const denied =
          (name: string, principal: Principal, command: unknown = null) =>
          (status: number) => {
            denials[name] = { principal, status, command };
          };
        await request(second, path, 404, undefined, denied('crossRead', second));
        await deliver();
        const original = runs.get(workflowId({ tenantId: first.tenantId, runId: admission.id }))!;
        assert.deepEqual(original.effect.citations, originalCitations);
        const initial = await request(reviewer, path, 200);
        assert.deepEqual(initial.review.citations, originalCitations);
        assert(!JSON.stringify(initial).includes(source));
        entries.delete(digest(firstEvidence));
        assert.deepEqual(await request(first, '/v1/runs', 200, sample), admission);
        const revise = {
          version: 1,
          type: 'proposal.revise-capability',
          requestId: randomUUID(),
          expectedDigest: original.proposalDigest,
          args: original.command.args,
        };
        await request(first, path + '/commands', 400, revise);
        await request(first, path + '/commands', 400, {
          ...revise,
          citations: revisedCitations.slice(0, 1),
        });
        await request(first, path + '/commands', 409, { ...revise, citations: originalCitations });
        assert.equal(
          (await owner.pool.query('SELECT 1 FROM runtime_effects WHERE run_id=$1', [admission.id]))
            .rowCount,
          1,
        );
        const revision = { ...revise, citations: revisedCitations };
        const revised = await request(first, path + '/commands', 202, revision);
        assert.deepEqual(await request(first, path + '/commands', 200, revision), revised);
        await deliver();
        const current = runs.get(workflowId(original))!;
        assert.notEqual(current.operationId, original.operationId);
        assert.notEqual(current.proposalDigest, original.proposalDigest);
        assert.deepEqual(current.command.args, original.command.args);
        assert.deepEqual(current.command.citations, revisedCitations);
        const revisedSnapshot = await request(reviewer, path, 200);
        assert.deepEqual(revisedSnapshot.review.citations, revisedCitations);
        const stale = approve(original.proposalDigest);
        await request(reviewer, path + '/commands', 409, stale, denied('stale', reviewer, stale));
        const self = { ...first, role: 'reviewer' as const },
          selfCommand = approve(current.proposalDigest);
        await request(
          self,
          path + '/commands',
          403,
          selfCommand,
          denied('self', self, selfCommand),
        );
        const cross = { ...second, role: 'reviewer' as const },
          crossCommand = approve(current.proposalDigest);
        await request(
          cross,
          path + '/commands',
          404,
          crossCommand,
          denied('crossApprove', cross, crossCommand),
        );
        // Synthetic owner-side corruption of a persisted revision, then restore exact bytes.
        await owner.pool.query('UPDATE runtime_revisions SET command=$2 WHERE id=$1', [
          revised.commandId,
          { ...revision, citations: originalCitations },
        ]);
        try {
          await assert.rejects(
            executor.applyRevision(original, revised.commandId),
            /revision_not_current/,
          );
        } finally {
          await owner.pool.query('UPDATE runtime_revisions SET command=$2 WHERE id=$1', [
            revised.commandId,
            revision,
          ]);
        }
        const partial = structuredClone(current);
        const stripped = structuredClone(current);
        partial.command.citations = revisedCitations.slice(0, 1);
        partial.effect.citations = partial.command.citations;
        partial.proposalDigest = digest(partial.effect);
        delete stripped.command.citations;
        delete stripped.effect.citations;
        stripped.proposalDigest = digest(stripped.effect);
        for (const [tampered, status] of [
          [partial, 400],
          [stripped, 503],
        ] as const) {
          await owner.pool.query(
            'UPDATE runtime_proposals SET digest=$2,input=$3 WHERE run_id=$1 AND digest=$4',
            [current.runId, tampered.proposalDigest, tampered, current.proposalDigest],
          );
          await owner.pool.query('UPDATE runtime_runs SET current_digest=$2 WHERE id=$1', [
            current.runId,
            tampered.proposalDigest,
          ]);
          try {
            await request(reviewer, path, status);
          } finally {
            await owner.pool.query(
              'UPDATE runtime_proposals SET digest=$2,input=$3 WHERE run_id=$1 AND digest=$4',
              [current.runId, current.proposalDigest, current, tampered.proposalDigest],
            );
            await owner.pool.query('UPDATE runtime_runs SET current_digest=$2 WHERE id=$1', [
              current.runId,
              current.proposalDigest,
            ]);
          }
        }
        const independent = (operationId: string) => {
          const row = counted
            .prepare('SELECT receipt FROM receipts WHERE operation=?')
            .get(operationId);
          return {
            operationId,
            dispatches: Number(
              counted
                .prepare('SELECT count(*) AS n FROM dispatches WHERE operation=?')
                .get(operationId)!.n,
            ),
            receipts: Number(
              counted
                .prepare('SELECT count(*) AS n FROM receipts WHERE operation=?')
                .get(operationId)!.n,
            ),
            receipt: row ? JSON.parse(String(row.receipt)) : null,
          };
        };
        const beforeApproval = {
          original: independent(original.operationId),
          current: independent(current.operationId),
          attempts: structuredClone(citedDispatchAttempts),
          decisions: (
            await owner.pool.query('SELECT id FROM runtime_decisions WHERE run_id=$1', [
              admission.id,
            ])
          ).rowCount,
        };
        assert.deepEqual(beforeApproval.attempts, []);
        const citedReviewer = { ...reviewer, actorId: 'citation-reviewer' };
        const approval = approve(current.proposalDigest);
        const accepted = await request(citedReviewer, path + '/commands', 202, approval);
        assert.deepEqual(await request(citedReviewer, path + '/commands', 200, approval), accepted);
        await deliver();
        lost = true;
        lookupReachable = false;
        const result = await compactWrite(current);
        assert.deepEqual(result, { status: 'unknown_external_result' });
        await compactTransition(current, result);
        const unknownSnapshot = await request(reviewer, path, 200);
        const countDispatches = async (id: string) =>
          Number(
            counted.prepare('SELECT count(*) AS count FROM dispatches WHERE operation=?').get(id)!
              .count,
          );
        assert.equal(await countDispatches(original.operationId), 0);
        assert.equal(await countDispatches(current.operationId), 1);
        evidencePermitted = false;
        await authority.revokeRole(citedReviewer);
        lookupReachable = true;
        const receiptStore = await openScopedExecutor(urls.capability_executor!, binding);
        t.after(() => receiptStore.close());
        const receiptOnly = activities(
          receiptStore,
          binding.destination,
          undefined,
          undefined,
          new ReviewedCapabilityExecutor(
            new ReviewedCapabilityRegistry([citedDescriptor], () => false),
            [citedAdapter],
          ),
        );
        const reconciliation = await request(reviewer, path + '/commands', 202, {
          version: 1,
          type: 'effect.reconcile',
          requestId: randomUUID(),
          proposalDigest: current.proposalDigest,
          operationId: current.operationId,
        });
        const beforeLookup = lookupReads;
        await receiptOnly.reconcileReceipt(reconciliation.commandId);
        await receiptOnly.reconcileReceipt(reconciliation.commandId);
        const recovered = await request(reviewer, path, 200);
        assert.equal(recovered.reconciliation.attempt.result.status, 'receipt_found');
        assert.equal(
          recovered.reconciliation.attempt.result.receipt.proposalDigest,
          current.proposalDigest,
        );
        assert.equal(await countDispatches(current.operationId), 1);
        assert.equal(catalogReads, beforeCatalog + 1);
        assert(!JSON.stringify(historyPayloads).includes(revisedCitations[0]!.sha256));
        assert(!JSON.stringify(historyPayloads).includes(source));
        assert(!JSON.stringify(recovered).includes(source));
        assert.deepEqual(citedDispatchAttempts, [
          { operationId: current.operationId, proposalDigest: current.proposalDigest },
        ]);
        if (qualityCaptureEnabled) {
          const query = async (sql: string) => (await owner.pool.query(sql, [admission.id])).rows;
          await captureQualityCase('capability-cited-revised', {
            runId: admission.id,
            run: (
              await query(
                'SELECT id,tenant_id,principal,current_digest,status FROM runtime_runs WHERE id=$1',
              )
            )[0],
            originalEffect: original.effect,
            revisedEffect: current.effect,
            proposals: await query(
              'SELECT digest,revision,input FROM runtime_proposals WHERE run_id=$1 ORDER BY revision',
            ),
            evidenceContext: (
              await query(
                "SELECT input->'evidenceContext' AS context FROM runtime_runs WHERE id=$1",
              )
            )[0].context,
            originalReview: initial.review,
            revisedReview: revisedSnapshot.review,
            decisions: await query(
              'SELECT run_id,tenant_id,command,principal,id FROM runtime_decisions WHERE run_id=$1',
            ),
            revisions: await query(
              'SELECT id,run_id,tenant_id,command,principal FROM runtime_revisions WHERE run_id=$1',
            ),
            reconciled: await query(
              'SELECT id,run_id,tenant_id,command,principal,result FROM runtime_reconciliations WHERE run_id=$1',
            ),
            events: await query(
              'SELECT id::text,source_key,type FROM runtime_events WHERE run_id=$1 ORDER BY runtime_events.id',
            ),
            effects: await query(
              'SELECT operation_id,status,epoch,result FROM runtime_effects WHERE run_id=$1 ORDER BY operation_id',
            ),
            denials,
            beforeApproval,
            dispatchAttempts: structuredClone(citedDispatchAttempts),
            independent: [independent(original.operationId), independent(current.operationId)],
            unknownSnapshot,
            snapshot: recovered,
            catalogReads: catalogReads - beforeCatalog,
            receiptLookups: lookupReads - beforeLookup,
          });
        }
        evidencePermitted = true;
        lost = false;
        assert.equal(Number(counted.prepare('SELECT count(*) AS n FROM dispatches').get()!.n), 5);
      },
    );
  },
);
