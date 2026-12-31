import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A test-owned application capability. The worker has a separate destination
// ledger; the HTTP service gets the descriptor and policy but no adapter.
export function browserCapability(build, directory, destination, resources) {
  const require = createRequire(join(build, 'src', 'activities.js'));
  const { z } = require('zod');
  const { digest, capabilityWorkflowReference } = require('./contracts.js');
  const {
    ReviewedCapabilityRegistry,
    ReviewedCapabilityExecutor,
    reviewedCapabilityReference,
    reviewedDestinationBinding,
  } = require('./reviewed-capabilities.js');
  const manifest = {
    id: 'browser-inventory@2',
    implementationSha256: digest('browser inventory fixture v2 citations'),
    contractSha256: digest('asset version quantity note receipt v2 citations'),
    destinationBindingDigest: reviewedDestinationBinding(destination),
    deadlineMs: 1000,
    evidencePolicy: 'inventory-proof@1',
    citedArgumentFields: ['quantity'],
  };
  const asset = { assetId: 'asset-1', expectedVersion: 7 };
  const capability = reviewedCapabilityReference(manifest);
  const content = JSON.stringify({
    assetId: asset.assetId,
    version: asset.expectedVersion,
    initialQuantity: 5,
    revisedQuantity: 9,
    marker: 'synthetic reviewed content kept inside verified worker context',
  });
  const reference = {
    version: 1,
    sourceId: 'inventory-version-proof',
    revision: 7,
    mediaType: 'application/json',
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
  };
  function citationFor(property, quantity) {
    const bytes = Buffer.from('"' + property + '":' + quantity, 'utf8');
    const startByte = Buffer.from(content, 'utf8').indexOf(bytes);
    assert(startByte >= 0);
    return [
      {
        field: 'quantity',
        reference,
        startByte,
        endByte: startByte + bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ];
  }
  const initialCitations = citationFor('initialQuantity', 5);
  const revisedCitations = citationFor('revisedQuantity', 9);
  let catalogReads = 0,
    available = true,
    contextDispatches = 0;
  const scheduler = [];
  const registry = new ReviewedCapabilityRegistry(
    [
      {
        manifest,
        resource: z.strictObject({
          assetId: z.literal(asset.assetId),
          expectedVersion: z.literal(asset.expectedVersion),
        }),
        args: z.strictObject({
          quantity: z.number().int().min(1).max(100),
          note: z.string().max(40),
        }),
        receipt: z.strictObject({
          receiptId: z.string().uuid(),
          assetId: z.literal(asset.assetId),
          version: z.literal(8),
          quantity: z.number().int().min(1).max(100),
        }),
        matchesReceipt: (effect, evidence) =>
          evidence.assetId === effect.resource.assetId &&
          evidence.version === effect.resource.expectedVersion + 1 &&
          evidence.quantity === effect.args.quantity,
      },
    ],
    (tenant) => tenant === 'tenant-a',
    {
      permits: (access, ref) =>
        access.tenantId === 'tenant-a' &&
        access.policy === manifest.evidencePolicy &&
        digest(access.subject) === digest(capability) &&
        digest(ref) === digest(reference),
      resolve: (access, ref) => {
        catalogReads++;
        if (!available) return undefined;
        assert.equal(access.tenantId, 'tenant-a');
        assert.deepEqual(ref, reference);
        return { tenantId: 'tenant-a', reference, content };
      },
    },
  );

  const ledger = new DatabaseSync(join(directory, 'capability.sqlite'));
  resources.defer(() => ledger.close(), 'capability ledger');
  ledger.exec(`CREATE TABLE asset(asset_id TEXT PRIMARY KEY, version INTEGER NOT NULL, quantity INTEGER NOT NULL);
    INSERT INTO asset VALUES('asset-1',7,1);
    CREATE TABLE dispatches(operation TEXT NOT NULL);
    CREATE TABLE effects(operation TEXT PRIMARY KEY, receipt TEXT NOT NULL);`);
  function receipt(operationId) {
    const stored = ledger.prepare('SELECT receipt FROM effects WHERE operation=?').get(operationId);
    return stored && JSON.parse(stored.receipt);
  }
  let lookupReads = 0;
  const executor = new ReviewedCapabilityExecutor(registry, [
    {
      capability,
      async dispatch({ effect, proposalDigest, evidenceContext }) {
        assert.equal(available, false);
        assert(Object.isFrozen(evidenceContext) && Object.isFrozen(evidenceContext.snapshots));
        const snapshot = evidenceContext.snapshots[0];
        assert(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.reference));
        assert.deepEqual(snapshot.reference, reference);
        assert.equal(snapshot.content, content);
        assert.equal(evidenceContext.digest, effect.contextDigest);
        assert.deepEqual(effect.evidence, [reference]);
        assert.deepEqual(effect.citations, revisedCitations);
        const proof = JSON.parse(snapshot.content);
        assert.equal(proof.assetId, effect.resource.assetId);
        assert.equal(proof.version, effect.resource.expectedVersion);
        contextDispatches++;

        assert.equal(effect.tenantId, 'tenant-a');
        assert.equal(digest(effect), proposalDigest);
        ledger.exec('BEGIN');
        try {
          ledger.prepare('INSERT INTO dispatches VALUES(?)').run(effect.operationId);
          const existing = receipt(effect.operationId);
          if (existing) {
            assert.equal(existing.proposalDigest, proposalDigest);
            ledger.exec('COMMIT');
            return existing;
          }
          const update = ledger
            .prepare(
              'UPDATE asset SET version=version+1, quantity=? WHERE asset_id=? AND version=?',
            )
            .run(effect.args.quantity, effect.resource.assetId, effect.resource.expectedVersion);
          assert.equal(update.changes, 1);
          const result = {
            kind: 'capability-receipt',
            operationId: effect.operationId,
            tenantId: effect.tenantId,
            proposalDigest,
            capability: effect.capability,
            evidence: {
              receiptId: randomUUID(),
              assetId: effect.resource.assetId,
              version: 8,
              quantity: effect.args.quantity,
            },
          };
          ledger
            .prepare('INSERT INTO effects VALUES(?,?)')
            .run(effect.operationId, JSON.stringify(result));
          ledger.exec('COMMIT');
        } catch (error) {
          ledger.exec('ROLLBACK');
          throw error;
        }
        // The committed destination deliberately loses the acknowledgment. Real
        // activity code must recover using lookupReceipt rather than redispatch.
        throw new Error('controlled capability acknowledgment loss');
      },
      async lookupReceipt({ effect, evidenceContext }) {
        assert.equal(evidenceContext, undefined);
        lookupReads++;
        return receipt(effect.operationId);
      },
    },
  ]);
  return {
    registry,
    executor,
    capability,
    asset,
    capabilityWorkflowReference,
    reference,
    content,
    initialCitations,
    revisedCitations,
    catalogReads: () => catalogReads,
    contextDispatches: () => contextDispatches,
    removeCatalogBytes: () => {
      available = false;
    },
    recordScheduler: (name, payload) => scheduler.push({ name, payload: structuredClone(payload) }),
    scheduler: () => structuredClone(scheduler),
    receipt,
    stats: (operationId) => ({
      dispatches: ledger
        .prepare('SELECT count(*) AS count FROM dispatches WHERE operation=?')
        .get(operationId).count,
      effects: ledger
        .prepare('SELECT count(*) AS count FROM effects WHERE operation=?')
        .get(operationId).count,
    }),
    record: () => ({
      ...ledger.prepare('SELECT version, quantity FROM asset WHERE asset_id=?').get(asset.assetId),
    }),
    lookupReads: () => lookupReads,
  };
}

// Trusted report module and synchronous synthetic snapshot catalog. The only
// evidence content is pre-acquired fixture text; there is no network/model call.
export function browserReportEvidence(build) {
  const require = createRequire(join(build, 'src', 'activities.js'));
  const { z } = require('zod');
  const { digest } = require('./contracts.js');
  const { ReportRegistry, reportModuleReference } = require('./report-modules.js');
  const manifest = {
    id: 'browser-evidence@2',
    implementationSha256: digest('browser evidence fixture v2 citations'),
    evidencePolicy: 'inventory-evidence@1',
    citedOutputFields: ['expectedQuantity', 'matched'],
    deadlineMs: 5000,
  };
  const module = reportModuleReference(manifest);
  const content = JSON.stringify({
    quantity: 9,
    marker: 'synthetic snapshot content kept off the public result',
  });
  const reference = {
    version: 1,
    sourceId: 'inventory-observation',
    revision: 7,
    mediaType: 'application/json',
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
  };
  const source = {
    sourceId: 'inventory-comparison',
    text: 'Compare inventory quantity with reviewed observation',
  };
  const expected = { expectedQuantity: 9, matched: true };
  const bytes = Buffer.from('"quantity":9', 'utf8');
  const startByte = Buffer.from(content, 'utf8').indexOf(bytes);
  const citations = manifest.citedOutputFields.map((field) => ({
    field,
    reference,
    startByte,
    endByte: startByte + bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }));
  let catalogReads = 0,
    moduleRuns = 0,
    available = true;
  const starts = [];
  const gate = Promise.withResolvers();
  const registry = new ReportRegistry(
    [
      {
        manifest,
        input: z.strictObject({
          sourceId: z.literal(source.sourceId),
          text: z.literal(source.text),
        }),
        output: z.strictObject({ expectedQuantity: z.number().int(), matched: z.boolean() }),
        async run({ source: input, evidence }) {
          await gate.promise;
          assert.equal(
            available,
            false,
            'Catalog content must be unavailable before module reads persisted context',
          );
          assert.deepEqual(input, source);
          assert(Object.isFrozen(evidence) && Object.isFrozen(evidence.snapshots));
          const snapshot = evidence.snapshots[0];
          assert(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.reference));
          assert.deepEqual(snapshot.reference, reference);
          assert.equal(snapshot.content, content);
          moduleRuns++;
          const { quantity } = JSON.parse(snapshot.content);
          return { output: { expectedQuantity: quantity, matched: quantity === 9 }, citations };
        },
      },
    ],
    {
      permits: (_tenant, ref) => digest(ref) === digest(module),
      evidence: {
        permits: (access, ref) =>
          access.tenantId === 'tenant-a' &&
          access.policy === manifest.evidencePolicy &&
          digest(access.subject) === digest(module) &&
          digest(ref) === digest(reference),
        resolve: (access, ref) => {
          catalogReads++;
          if (!available) return undefined;
          assert.equal(access.tenantId, 'tenant-a');
          assert.deepEqual(ref, reference);
          return { tenantId: 'tenant-a', reference, content };
        },
      },
    },
  );
  return {
    registry,
    module,
    reference,
    source,
    expected,
    citations,
    content,
    digest,
    catalogReads: () => catalogReads,
    moduleRuns: () => moduleRuns,
    recordStart: (args) => starts.push(structuredClone(args)),
    starts: () => structuredClone(starts),
    release: () => {
      available = false;
      gate.resolve();
    },
  };
}

// Match the protected reference access pattern on the test's disposable cluster.
// The owner connection remains available only to the independent test assertions.
export async function protectedBrowserServices(
  build,
  owner,
  database,
  destination,
  registry,
  reports,
  resources,
  application,
) {
  const require = createRequire(join(build, 'src', 'activities.js'));
  const {
    installScopedDatabaseBoundary,
    openScopedDatabase,
    openScopedExecutor,
  } = require('./database-boundary.js');
  const { RunService } = require('../run-service/src/service.js');
  const expected = { address: '127.0.0.1:1', namespace: 'controlled-browser', destination };
  await owner.bindExecutor(expected.address, expected.namespace, expected.destination);
  const tenants = [
    { tenantId: 'tenant-a', role: 'browser_tenant_a' },
    { tenantId: 'tenant-b', role: 'browser_tenant_b' },
  ];
  const executorRole = 'browser_executor';
  const authorityRole = 'browser_authority';
  const urls = new Map();
  for (const role of [...tenants.map((item) => item.role), executorRole, authorityRole]) {
    const connection = new URL(database);
    connection.username = role;
    connection.password = randomBytes(32).toString('hex');
    await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${connection.password}'`);
    urls.set(role, connection.href);
  }
  await installScopedDatabaseBoundary(owner, { tenants, executorRole, authorityRole });
  const tenantServices = new Map();
  for (const { tenantId, role } of tenants) {
    const tenant = await openScopedDatabase(urls.get(role), { kind: 'tenant', tenantId });
    resources.defer(() => tenant.close(), 'tenant store');
    tenantServices.set(
      tenantId,
      application ? application.service(tenant) : new RunService(tenant, reports, registry),
    );
  }
  const executorStore = await openScopedExecutor(urls.get(executorRole), expected);
  resources.defer(() => executorStore.close(), 'executor store');
  const authorityStore = await openScopedDatabase(urls.get(authorityRole), { kind: 'authority' });
  resources.defer(() => authorityStore.close(), 'withdrawal authority store');
  return {
    tenantServices,
    executorStore,
    authorityStore,
    dispatchService: application
      ? application.dispatcher(executorStore)
      : new RunService(executorStore, reports, registry),
  };
}
