import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { once } from 'node:events';
import type { Client } from '@temporalio/client';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { definitionForExecution } from '../../src/definitions';
import { dispatcher } from '../src/dispatch';
import { createRunApi } from '../src/api';
import { packingJourney } from './examples/packing-label';
import { createRegionApplication, regionFixtureReader } from '../src/examples/region-agent';
import { z } from 'zod';
import { BoundaryError, digest, workflowId, type Principal } from '../../src/contracts';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { reviewedDestinationBinding } from '../../src/reviewed-capabilities';
import { Store } from '../../src/store';
import {
  defineApplication,
  defineReport,
  type ReviewedCapabilityDescriptor,
} from '../src/application';
import { RunService } from '../src/service';

const fromWorkspace = createRequire(resolve('package.json'));
const { runClient }: typeof import('../client.mjs') = fromWorkspace('@isnt/contracts/shared-run');

const owner: Principal = { tenantId: 'warehouse_17', actorId: 'packing', role: 'runner' };
const shipment = defineReport({
  manifest: {
    id: 'shipment-count@1',
    implementationSha256: digest('synthetic-shipment-v1'),
    readCapability: 'inventory@1',
    deadlineMs: 2000,
  },
  input: z.strictObject({ sourceId: z.literal('crate'), text: z.string().regex(/^[0-9]{1,3}$/) }),
  output: z.strictObject({ shortfall: z.number().int().nonnegative() }),
  async run({ source, read }) {
    const stock = z
      .number()
      .int()
      .nonnegative()
      .parse(await read());
    return { shortfall: Math.max(0, Number(source.text) - stock) };
  },
});
const reports = { modules: [shipment], permits: (tenant: string) => tenant === owner.tenantId };
const destination = 'http://127.0.0.1:1';

test('application pins are immutable and startup rejects incomplete registrations', async (t) => {
  assert.throws(() => defineApplication({}), /empty_application/);
  assert.throws(
    () => defineApplication({ reports, builtins: ['all' as never] }),
    /invalid_builtin_admission/,
  );
  assert.throws(() =>
    defineReport({
      ...shipment,
      manifest: { ...shipment.manifest, implementationSha256: 'invalid' },
    }),
  );
  assert.throws(
    () => defineApplication({ reports: { ...reports, modules: [shipment, shipment] } }),
    /duplicate_report_module/,
  );
  const app = defineApplication({ reports });
  assert.deepEqual(app.pins.reports, [shipment.reference]);
  assert(Object.isFrozen(app.pins.reports) && Object.isFrozen(app.pins.reports[0]));
  assert(Object.isFrozen(shipment.manifest));
  const store = new Store('postgres://test:test@127.0.0.1:1/unconnected', 'scoped');
  t.after(() => store.close());
  assert.throws(() => app.worker(store, { destination }), /verified_runtime_executor_required/);
  assert.throws(() => app.service(store), /verified_runtime_tenant_required/);
  assert.throws(() => app.dispatcher(store), /verified_runtime_executor_required/);
});

function verifyReviewedRegistration(tenant: Store, executor: Store) {
  const descriptor: ReviewedCapabilityDescriptor = {
    manifest: {
      id: 'label@1',
      implementationSha256: digest('label'),
      contractSha256: digest('contract'),
      destinationBindingDigest: reviewedDestinationBinding(destination),
      deadlineMs: 1000,
    },
    resource: z.strictObject({ printer: z.string() }),
    args: z.strictObject({ label: z.string() }),
    receipt: z.strictObject({ printed: z.boolean() }),
    matchesReceipt: (_effect, receipt) => receipt.printed === true,
  };
  const reviewed = { descriptors: [descriptor], permits: () => true };
  assert.throws(
    () =>
      defineApplication({
        reviewed: {
          ...reviewed,
          descriptors: [
            { ...descriptor, manifest: { ...descriptor.manifest, evidencePolicy: 'inventory@1' } },
          ],
        },
      }),
    /missing_reviewed_evidence_catalog/,
  );
  const printing = defineApplication({ reviewed });
  const pin = printing.pins.reviewed[0]!;
  const api = printing.service(tenant);
  descriptor.manifest.id = 'other@1';
  assert.equal(api.capabilities?.resolve(pin).manifest.id, 'label@1');
  assert.throws(
    () => printing.worker(executor, { destination }),
    /reviewed_adapter_count_mismatch/,
  );
  const adapter = {
    capability: pin,
    async dispatch() {
      throw new Error('unexpected_dispatch');
    },
    async lookupReceipt() {
      throw new Error('unexpected_lookup');
    },
  };
  assert.throws(
    () =>
      printing.worker(executor, {
        destination,
        adapters: [{ ...adapter, capability: { ...pin, digest: digest('changed') } }],
      }),
    /reviewed_capability_denied/,
  );
  assert.throws(
    () => printing.worker(executor, { destination: 'http://127.0.0.1:2', adapters: [adapter] }),
    /runtime_executor_binding_mismatch/,
  );
  printing.worker(executor, { destination, adapters: [adapter] });
}

const database = process.env.SCOPED_APPLICATION_TEST_DATABASE_URL;
test(
  'independent shipment application admits, executes once and projects a pinned scoped report',
  { skip: !database, timeout: 30000 },
  async (t) => {
    const migration = new Store(database!, 'scoped');
    t.after(() => migration.close());
    await new RunService(migration).init();
    const binding = { address: '127.0.0.1:7233', namespace: 'shipments', destination };
    await migration.bindExecutor(binding.address, binding.namespace, destination);
    const login = async (role: string) => {
      const url = new URL(database!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await migration.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      return url.href;
    };
    const apiUrl = await login('shipment_api');
    const peerUrl = await login('shipment_peer');
    const workerUrl = await login('shipment_worker');
    const authorityUrl = await login('shipment_authority');
    await installScopedDatabaseBoundary(migration, {
      tenants: [
        { tenantId: owner.tenantId, role: 'shipment_api' },
        { tenantId: 'warehouse_18', role: 'shipment_peer' },
      ],
      executorRole: 'shipment_worker',
      authorityRole: 'shipment_authority',
    });
    const tenant = await openScopedDatabase(apiUrl, { kind: 'tenant', tenantId: owner.tenantId });
    t.after(() => tenant.close());
    const executor = await openScopedExecutor(workerUrl, binding);
    t.after(() => executor.close());
    const authority = await openScopedDatabase(authorityUrl, { kind: 'authority' });
    t.after(() => authority.close());
    await t.test(
      'a packing report becomes an explicit, independently reviewed label',
      async (context) => {
        const left = await openScopedDatabase(apiUrl, { kind: 'tenant', tenantId: owner.tenantId });
        context.after(() => left.close());
        const right = await openScopedDatabase(peerUrl, {
          kind: 'tenant',
          tenantId: 'warehouse_18',
        });
        context.after(() => right.close());
        const worker = await openScopedExecutor(workerUrl, binding);
        context.after(() => worker.close());
        await packingJourney(context, runClient, owner, destination, left, right, worker);
      },
    );
    const app = defineApplication({ reports });
    assert.throws(() => app.service(authority), /verified_runtime_tenant_required/);
    assert.throws(() => app.dispatcher(authority), /verified_runtime_executor_required/);
    assert.throws(
      () => app.worker(authority, { destination }),
      /verified_runtime_executor_required/,
    );
    assert.throws(() => app.dispatcher(tenant), /verified_runtime_executor_required/);
    assert.throws(() => app.worker(tenant, { destination }), /verified_runtime_executor_required/);
    assert.throws(() => app.service(executor), /verified_runtime_tenant_required/);
    assert.throws(() => app.worker(executor, { destination }), /missing_report_capability/);
    verifyReviewedRegistration(tenant, executor);
    const service = app.service(tenant);
    const command = {
      version: 1 as const,
      workflow: 'document-report' as const,
      requestId: randomUUID(),
      input: { sourceId: 'crate', text: '14', module: shipment.reference },
    };
    await assert.rejects(
      service.submit(owner, {
        ...command,
        input: { ...command.input, module: { ...shipment.reference, digest: digest('changed') } },
      }),
      { status: 403 },
    );
    await assert.rejects(
      defineApplication({ reports: { ...reports, permits: () => false } })
        .service(tenant)
        .submit(owner, command),
      { status: 403 },
    );
    const { receipt } = await service.submit(owner, command);
    assert.deepEqual(receipt.module, app.pins.reports[0]);
    const workerApp = defineApplication({ reports });
    assert.deepEqual(workerApp.pins, app.pins);
    let reads = 0;
    const worker = workerApp.worker(executor, {
      destination,
      async read(capability, invocation) {
        assert.equal(capability, 'inventory@1');
        assert.equal(invocation.tenantId, owner.tenantId);
        reads++;
        return 9;
      },
    });
    const { input } = await executor.getReport(receipt.id);
    let starts = 0;
    const dispatchService = app.dispatcher(executor);
    const definition = definitionForExecution('scoped', 'document-report', false);
    await assert.rejects(
      dispatchService.verifyDispatchDefinition(receipt.id, definition, 'other-owner'),
      { status: 403 },
    );
    await dispatchService.verifyDispatchDefinition(receipt.id, definition, owner.actorId);
    const schedule = dispatcher(dispatchService, {
      withDeadline: (_d: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_s: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { workflowId: string; args: [string, string] }) {
          assert.equal(name, 'documentReport');
          assert.equal(options.workflowId, workflowId(input));
          assert.deepEqual(options.args, [receipt.id, input.sourceDigest]);
          starts++;
          await worker.documentReport(...options.args);
        },
      },
    } as unknown as Client);
    await schedule();
    await schedule();
    assert.equal(starts, 1);
    await worker.documentReport(receipt.id, input.sourceDigest);
    const snapshot = await service.snapshot(receipt.id, owner);
    assert.equal(snapshot.status, 'succeeded');
    assert(snapshot.outcome?.kind === 'module-report');
    assert.deepEqual(z.object({ output: z.unknown() }).parse(snapshot.outcome.report).output, {
      shortfall: 5,
    });
    assert.equal(reads, 1);

    const region = createRegionApplication(digest('region-example-v1'), owner.tenantId);
    const regionService = region.application.service(tenant);
    const peer = await openScopedDatabase(peerUrl, { kind: 'tenant', tenantId: 'warehouse_18' });
    t.after(() => peer.close());
    const regionDispatcher = region.application.dispatcher(executor);
    const regionWorker = region.application.worker(executor, {
      destination,
      read: regionFixtureReader(owner.tenantId, 'North'),
    });
    const token = randomBytes(32).toString('base64url');
    const peerToken = randomBytes(32).toString('base64url');
    const api = createRunApi(
      new Map([
        [owner.tenantId, regionService],
        ['warehouse_18', region.application.service(peer)],
      ]),
      {
        auth: {
          resolve: (request) => {
            if (request.headers.authorization === 'Bearer ' + peerToken)
              return {
                principal: { ...owner, tenantId: 'warehouse_18' },
                expiresAt: Date.now() + 60_000,
              };
            if (request.headers.authorization !== 'Bearer ' + token)
              throw new BoundaryError(401, 'unauthenticated');
            return { principal: owner, expiresAt: Date.now() + 60_000 };
          },
        },
        deliveryRuntime: 'controlled',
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
    const client = runClient('http://127.0.0.1:' + address.port, { bearerToken: token });
    const regionCommand = region.submission('North', randomUUID());
    const origin = 'http://127.0.0.1:' + address.port;
    const counts = async () =>
      (
        await migration.pool.query(`SELECT
      (SELECT count(*) FROM runtime_runs) runs, (SELECT count(*) FROM shared_runs) shared,
      (SELECT count(*) FROM runtime_outbox) outbox, (SELECT count(*) FROM runtime_effects) effects,
      (SELECT count(*) FROM runtime_events) events, (SELECT count(*) FROM runtime_audit) audit`)
      ).rows;
    const prior = await counts();
    const unpinned = { ...regionCommand, input: { sourceId: 'region', text: 'North' } };
    const synthetic = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'synthetic-update' as const,
      input: { value: 'Test', scenario: 'normal' as const },
    };
    for (const entry of ['headless', 'chat'] as const) {
      const local = runClient(origin, { bearerToken: token, entry });
      const other = runClient(origin, { bearerToken: peerToken, entry });
      for (const scenario of ['normal', 'commit_then_hold'] as const)
        await assert.rejects(
          local.submit({ ...synthetic, input: { ...synthetic.input, scenario } }),
          { status: 403, message: 'workflow_denied' },
        );
      await assert.rejects(local.submit(unpinned), { status: 403, message: 'workflow_denied' });
      await assert.rejects(other.submit(regionCommand), { status: 403 });
      await assert.rejects(
        local.submit({
          ...regionCommand,
          input: {
            ...regionCommand.input,
            module: { ...regionCommand.input.module, digest: digest('stale-region') },
          },
        }),
        { status: 403 },
      );
    }
    assert.deepEqual(await counts(), prior);
    const regionReceipt = await client.submit(regionCommand);
    assert.deepEqual(await client.submit(regionCommand), regionReceipt);
    const { input: regionInput } = await executor.getReport(regionReceipt.id);
    let regionStarts = 0;
    const regionSchedule = dispatcher(regionDispatcher, {
      withDeadline: (_d: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_s: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { workflowId: string; args: [string, string] }) {
          assert.equal(name, 'documentReport');
          assert.equal(options.workflowId, workflowId(regionInput));
          assert.deepEqual(options.args, [regionReceipt.id, regionInput.sourceDigest]);
          regionStarts++;
          await regionWorker.documentReport(...options.args);
        },
      },
    } as unknown as Client);
    await regionSchedule();
    await regionSchedule();
    assert.equal(regionStarts, 1);
    const outcome = await client.get(regionReceipt.id);
    assert.equal(outcome.status, 'succeeded');
    assert(outcome.outcome?.kind === 'module-report');
    assert.deepEqual(z.object({ output: z.unknown() }).parse(outcome.outcome.report).output, {
      matched: true,
    });
    assert.deepEqual(await client.get(regionReceipt.id), outcome);
    const replay = await (await client.events(regionReceipt.id)).text();
    assert.match(replay, /module_read_reserved/);
    assert.match(replay, /succeeded/);
    assert.equal(await (await client.events(regionReceipt.id)).text(), replay);
    const chat = runClient(origin, { bearerToken: token, entry: 'chat' });
    assert.deepEqual(await chat.submit(regionCommand), regionReceipt);
    await assert.rejects(chat.submit(unpinned), { status: 409 });
    const enabled: ('synthetic-update' | 'document-report')[] = ['synthetic-update'];
    const explicit = defineApplication({ reports, builtins: enabled }).service(tenant);
    enabled.push('document-report'); // A later mutation must not broaden the installed policy.
    const allowed = await explicit.submit(owner, synthetic);
    assert.equal(allowed.created, true);
    const beforeFixtureReview = await counts();
    await assert.rejects(
      explicit.submit(owner, {
        version: 1,
        requestId: randomUUID(),
        workflow: 'document-review',
        input: { fixture: 'ready' },
      }),
      { status: 403 },
    );
    assert.deepEqual(await counts(), beforeFixtureReview);
    assert.deepEqual(await client.submit(synthetic), allowed.receipt);
    assert.deepEqual(await client.get(allowed.receipt.id), await chat.get(allowed.receipt.id));
    await assert.rejects(
      chat.submit({ ...synthetic, input: { ...synthetic.input, value: 'changed' } }),
      { status: 409 },
    );
    const plain = { ...unpinned, requestId: randomUUID() };
    await assert.rejects(explicit.submit(owner, plain), { status: 403 });
    const historical = await new RunService(tenant).submit(owner, plain);
    assert.deepEqual(await chat.submit(plain), historical.receipt);
    const reportHost = defineApplication({ reports, builtins: ['document-report'] }).service(
      tenant,
    );
    const another = await reportHost.submit(owner, { ...plain, requestId: randomUUID() });
    assert.equal(another.created, true);
    await assert.rejects(reportHost.submit(owner, { ...synthetic, requestId: randomUUID() }), {
      status: 403,
    });
  },
);
