import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Client } from '@temporalio/client';
import { z } from 'zod';
import {
  BoundaryError,
  capabilityWorkflowReference,
  digest,
  type CapabilityWorkflowReference,
  type Principal,
} from '../../src/contracts';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { reviewedDestinationBinding } from '../../src/reviewed-capabilities';
import { Store } from '../../src/store';
import { defineApplication, defineReport } from '../src/application';
import { createRunApi } from '../src/api';
import { dispatcher } from '../src/dispatch';
import { RunService } from '../src/service';

const { runClient }: typeof import('../client.mjs') = createRequire(resolve('package.json'))(
  '@isnt/contracts/shared-run',
);
const owner: Principal = { tenantId: 'shared_tenant', actorId: 'operator', role: 'runner' };
const reviewer: Principal = { ...owner, actorId: 'reviewer', role: 'reviewer' };

async function installation(
  t: TestContext,
  database: string,
  name: 'alpha' | 'beta',
  value: number,
) {
  const migration = new Store(database, 'scoped');
  t.after(() => migration.close());
  await new RunService(migration).init();
  const destination = `http://127.0.0.1:${value}`;
  const binding = { address: '127.0.0.1:7233', namespace: `independent-${name}`, destination };
  await migration.bindExecutor(binding.address, binding.namespace, destination);
  const login = async (suffix: string) => {
    const role = `independent_${name}_${suffix}`;
    const url = new URL(database);
    url.username = role;
    url.password = randomBytes(32).toString('hex');
    await migration.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
    return { role, url: url.href };
  };
  const tenant = await login('tenant');
  const executor = await login('executor');
  const authority = await login('authority');
  const databaseName = new URL(database).pathname.slice(1);
  assert.match(databaseName, /^scoped_independent_(alpha|beta)_test$/);
  await migration.pool.query(`REVOKE CONNECT ON DATABASE ${databaseName} FROM PUBLIC`);
  await migration.pool.query(
    `GRANT CONNECT ON DATABASE ${databaseName} TO ${tenant.role}, ${executor.role}, ${authority.role}`,
  );
  await installScopedDatabaseBoundary(migration, {
    tenants: [{ tenantId: owner.tenantId, role: tenant.role }],
    executorRole: executor.role,
    authorityRole: authority.role,
  });
  const tenantStore = await openScopedDatabase(tenant.url, {
    kind: 'tenant',
    tenantId: owner.tenantId,
  });
  t.after(() => tenantStore.close());
  const workerStore = await openScopedExecutor(executor.url, binding);
  t.after(() => workerStore.close());
  const report = defineReport({
    manifest: {
      id: `${name}-report@1`,
      implementationSha256: digest(`${name}-report`),
      readCapability: `${name}-read@1`,
      deadlineMs: 2000,
    },
    input: z.strictObject({ sourceId: z.literal('same-source'), text: z.string().min(1).max(40) }),
    output: z.strictObject({ source: z.string(), observed: z.number() }),
    async run({ source, read }) {
      return { source: source.text, observed: z.number().parse(await read()) };
    },
  });
  const application = defineApplication({
    reports: { modules: [report], permits: (tenant) => tenant === owner.tenantId },
    reviewed: {
      descriptors: [
        {
          manifest: {
            id: `${name}-write@1`,
            implementationSha256: digest(`${name}-write`),
            contractSha256: digest(`${name}-contract`),
            destinationBindingDigest: reviewedDestinationBinding(destination),
            deadlineMs: 2000,
          },
          resource: z.strictObject({ record: z.literal('same-record') }),
          args: z.strictObject({ value: z.number().int() }),
          receipt: z.strictObject({ value: z.number().int() }),
          matchesReceipt: ({ args }, receipt) => args.value === receipt.value,
        },
      ],
      permits: (tenant) => tenant === owner.tenantId,
    },
  });
  const receipts = new Map<string, unknown>();
  let reads = 0,
    writes = 0;
  const worker = application.worker(workerStore, {
    destination,
    async read(capability, invocation) {
      assert.equal(capability, `${name}-read@1`);
      assert.equal(invocation.tenantId, owner.tenantId);
      reads++;
      return value;
    },
    adapters: [
      {
        capability: application.pins.reviewed[0]!,
        async dispatch({ effect, proposalDigest }) {
          writes++;
          assert.equal(digest(effect), proposalDigest);
          const receipt = {
            kind: 'capability-receipt',
            operationId: effect.operationId,
            proposalDigest,
            tenantId: effect.tenantId,
            capability: effect.capability,
            evidence: { value: effect.args.value },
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
  const refs = new Map<string, CapabilityWorkflowReference>();
  const deliver = dispatcher(application.dispatcher(workerStore), {
    withDeadline: (_d: number, f: () => Promise<unknown>) => f(),
    withAbortSignal: (_s: AbortSignal, f: () => Promise<unknown>) => f(),
    workflow: {
      async start(
        name: string,
        { workflowId, args }: { workflowId: string; args: [string, string] },
      ) {
        if (name === 'documentReport') return worker.documentReport(...args);
        assert.equal(name, 'reviewedCapability');
        const ref = capabilityWorkflowReference.parse(args[0]);
        refs.set(workflowId, ref);
        await worker.prepareCapability(ref);
      },
      getHandle: (workflowId: string) => ({
        async executeUpdate(name: string, { args: [id] }: { args: [string] }) {
          assert.equal(name, 'reviewDecision');
          const ref = refs.get(workflowId);
          assert(ref);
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
  const runnerToken = randomBytes(32).toString('base64url');
  const reviewerToken = randomBytes(32).toString('base64url');
  const api = createRunApi(new Map([[owner.tenantId, application.service(tenantStore)]]), {
    auth: {
      resolve(request) {
        const token = request.headers.authorization;
        const principal =
          token === `Bearer ${runnerToken}`
            ? owner
            : token === `Bearer ${reviewerToken}`
              ? reviewer
              : undefined;
        if (!principal) throw new BoundaryError(401, 'unauthenticated');
        return { principal, expiresAt: Date.now() + 60_000 };
      },
    },
    deliveryRuntime: 'controlled',
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  const address = api.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    runnerToken,
    reviewerToken,
    tenantUrl: tenant.url,
    binding,
    workerUrl: executor.url,
    runner: runClient(origin, { bearerToken: runnerToken }),
    reviewer: runClient(origin, { bearerToken: reviewerToken }),
    deliver,
    counts: () => [reads, writes, receipts.size],
    receipts,
    report(requestId: string, text = 'same-input') {
      return {
        version: 1 as const,
        workflow: 'document-report' as const,
        requestId,
        input: { sourceId: 'same-source', text, module: report.reference },
      };
    },
    effect(requestId: string) {
      return {
        version: 1 as const,
        workflow: 'reviewed-capability' as const,
        requestId,
        input: {
          capability: application.pins.reviewed[0]!,
          resource: { record: 'same-record' },
          args: { value },
        },
      };
    },
  };
}

const alphaDb = process.env.SCOPED_INDEPENDENT_ALPHA_TEST_DATABASE_URL;
const betaDb = process.env.SCOPED_INDEPENDENT_BETA_TEST_DATABASE_URL;
test(
  'independent applications isolate registration, permissions, runs, review and controlled delivery',
  { skip: !alphaDb || !betaDb, timeout: 30000 },
  async (t) => {
    assert.notEqual(alphaDb, betaDb);
    const a = await installation(t, alphaDb!, 'alpha', 11);
    const b = await installation(t, betaDb!, 'beta', 22);
    const wrongDatabase = new URL(a.tenantUrl);
    wrongDatabase.pathname = new URL(betaDb!).pathname;
    const denied = new Store(wrongDatabase.href, 'scoped');
    t.after(() => denied.close());
    await assert.rejects(denied.pool.query('SELECT 1'), { code: '42501' });
    await assert.rejects(openScopedExecutor(a.workerUrl, b.binding));
    await assert.rejects(runClient(b.origin, { bearerToken: a.runnerToken }).list(), {
      status: 401,
    });
    const requestId = randomUUID();
    await assert.rejects(a.runner.submit(b.report(requestId)), { status: 403 });
    await assert.rejects(b.runner.submit(a.report(requestId)), { status: 403 });
    const [ar, br] = await Promise.all([
      a.runner.submit(a.report(requestId)),
      b.runner.submit(b.report(requestId)),
    ]);
    assert.notEqual(ar.id, br.id);
    for (const [app, receipt] of [
      [a, ar],
      [b, br],
    ] as const) {
      assert.deepEqual(await app.runner.submit(app.report(requestId)), receipt);
      await assert.rejects(app.runner.submit(app.report(requestId, 'changed')), { status: 409 });
    }
    await assert.rejects(a.runner.get(br.id), { status: 404 });
    await assert.rejects(b.runner.get(ar.id), { status: 404 });
    // A's controlled delivery is deliberately not invoked. B completes independently.
    await b.deliver();
    assert.equal((await a.runner.get(ar.id)).status, 'queued');
    assert.deepEqual(a.counts(), [0, 0, 0]);
    assert.equal((await b.runner.get(br.id)).status, 'succeeded');
    await a.deliver();
    for (const [app, receipt, value] of [
      [a, ar, 11],
      [b, br, 22],
    ] as const) {
      await app.deliver();
      const snapshot = await app.runner.get(receipt.id);
      assert.equal(snapshot.status, 'succeeded');
      assert(snapshot.outcome?.kind === 'module-report');
      assert.deepEqual(snapshot.outcome.report.output, { source: 'same-input', observed: value });
      const replay = await (await app.runner.events(receipt.id)).text();
      assert.match(replay, /succeeded/);
      assert.equal(await (await app.runner.events(receipt.id)).text(), replay);
      assert.deepEqual(await app.runner.get(receipt.id), snapshot);
      assert.deepEqual(app.counts(), [1, 0, 0]);
    }
    const effectRequest = randomUUID();
    await assert.rejects(a.runner.submit(b.effect(effectRequest)), { status: 403 });
    await assert.rejects(b.runner.submit(a.effect(effectRequest)), { status: 403 });
    const [ae, be] = await Promise.all([
      a.runner.submit(a.effect(effectRequest)),
      b.runner.submit(b.effect(effectRequest)),
    ]);
    assert.notEqual(ae.id, be.id);
    await Promise.all([a.deliver(), b.deliver()]);
    const [ap, bp] = await Promise.all([a.reviewer.get(ae.id), b.reviewer.get(be.id)]);
    assert(ap.review?.kind === 'capability-review' && bp.review?.kind === 'capability-review');
    assert.notEqual(ap.review.operationId, bp.review.operationId);
    const decision = (proposalDigest: string) => ({
      version: 1 as const,
      type: 'review.decide' as const,
      requestId: randomUUID(),
      decision: 'approve' as const,
      proposalDigest,
    });
    const ad = decision(ap.review.proposalDigest),
      bd = decision(bp.review.proposalDigest);
    await assert.rejects(a.reviewer.command(be.id, bd), { status: 404 });
    await assert.rejects(b.reviewer.command(ae.id, ad), { status: 404 });
    await assert.rejects(runClient(b.origin, { bearerToken: a.reviewerToken }).command(be.id, bd), {
      status: 401,
    });
    for (const [app, receipt, approve] of [
      [a, ae, ad],
      [b, be, bd],
    ] as const) {
      const accepted = await app.reviewer.command(receipt.id, approve);
      assert.deepEqual(await app.reviewer.command(receipt.id, approve), accepted);
      assert.deepEqual(await app.counts(), [1, 0, 0]);
    }
    await b.deliver();
    assert.equal((await b.runner.get(be.id)).status, 'succeeded');
    assert.deepEqual(a.counts(), [1, 0, 0]);
    await a.deliver();
    for (const [app, receipt, value] of [
      [a, ae, 11],
      [b, be, 22],
    ] as const) {
      await app.deliver();
      assert.deepEqual(await app.runner.submit(app.effect(effectRequest)), receipt);
      const snapshot = await app.runner.get(receipt.id);
      assert.equal(snapshot.status, 'succeeded');
      assert(snapshot.outcome?.kind === 'effect-receipt');
      assert.equal(snapshot.outcome.receipt.kind, 'capability-receipt');
      assert.deepEqual(snapshot.outcome.receipt.evidence, { value });
      assert.deepEqual(await app.runner.get(receipt.id), snapshot);
      assert.deepEqual(app.counts(), [1, 1, 1]);
      const replay = await (await app.runner.events(receipt.id)).text();
      assert.match(replay, /succeeded/);
      assert.equal(await (await app.runner.events(receipt.id)).text(), replay);
    }
  },
);
