import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { Client } from '@temporalio/client';
import { z } from 'zod';
import { activities } from '../../src/activities';
import { digest, type Principal } from '../../src/contracts';
import { makeReportInput, retiredReportInput } from '../../src/document-report';
import {
  ReportRegistry,
  reportModuleReference,
  moduleBinding,
  type ReportModule,
  type ModuleHost,
} from '../../src/report-modules';
import { Store } from '../../src/store';
import {
  checkEvidenceCitations,
  checkEvidenceContext,
  resolveEvidence,
  type EvidenceRef,
} from '../../src/evidence';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { createRunApi } from '../src/api';
import { RunService } from '../src/service';
import { dispatcher } from '../src/dispatch';
import { captureQualityCase, qualityCaptureEnabled } from './scoped-quality-observation';

const fromWorkspace = createRequire(resolve('package.json'));
const { runClient }: typeof import('../client.mjs') = fromWorkspace('@isnt/contracts/shared-run');
const { runRoutedTurn, MemoryRoutingJournal, MOCK_CATALOG, LOCAL_POLICY, ProviderFailure } =
  fromWorkspace('@isnt/routing');
const { createLocalTools } = fromWorkspace('@isnt/tools');
const database = process.env.SCOPED_MODULE_TEST_DATABASE_URL;
const owner: Principal = { tenantId: 'north_17', actorId: 'report-owner', role: 'runner' };
const manifest = {
  id: 'document-check@1',
  implementationSha256: digest('controlled-application-v1'),
  readCapability: 'reference@1',
  modelRoute: 'extract@1',
  deadlineMs: 3000,
};
const reference = reportModuleReference(manifest);
const source = { sourceId: 'controlled', text: 'ready' };
const application: ReportModule = {
  manifest,
  input: z.strictObject({ sourceId: z.literal('controlled'), text: z.string().min(1).max(32) }),
  output: z.strictObject({ matched: z.boolean(), evidence: z.string().max(32) }),
  async run({ model, read, source }) {
    const candidate = z.strictObject({ status: z.string() }).parse(await model());
    const expected = z.strictObject({ status: z.string() }).parse(await read());
    if (candidate.status !== source.text) throw new Error('unsupported_evidence');
    return { matched: candidate.status === expected.status, evidence: candidate.status };
  },
};
const submission = () => ({
  version: 1 as const,
  workflow: 'document-report' as const,
  requestId: randomUUID(),
  input: { ...source, module: reference },
});

test(
  'a pinned report module shares scoped delivery, routed validation and one-shot capability reservations',
  { skip: !database, timeout: 30_000 },
  async (t) => {
    const migration = new Store(database!, 'scoped');
    t.after(() => migration.close());
    await new RunService(migration).init();
    const binding = {
      address: '127.0.0.1:7233',
      namespace: 'controlled-modules',
      destination: 'http://127.0.0.1:1',
    };
    await migration.bindExecutor(binding.address, binding.namespace, binding.destination);
    const login = async (role: string) => {
      const url = new URL(database!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await migration.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      return url.href;
    };
    const otherTenantId = 'south_18';
    const otherUrl = await login('module_other');
    const apiUrl = await login('module_api'),
      workerUrl = await login('module_worker'),
      hostUrl = await login('module_host');
    await installScopedDatabaseBoundary(migration, {
      tenants: [
        { tenantId: owner.tenantId, role: 'module_api' },
        { tenantId: otherTenantId, role: 'module_other' },
      ],
      executorRole: 'module_worker',
      authorityRole: 'module_host',
    });
    const access = { kind: 'tenant' as const, tenantId: owner.tenantId };
    const tenant = await openScopedDatabase(apiUrl, access);
    t.after(() => tenant.close());
    const otherTenant = await openScopedDatabase(otherUrl, {
      kind: 'tenant',
      tenantId: otherTenantId,
    });
    t.after(() => otherTenant.close());
    const store = await openScopedExecutor(workerUrl, binding);
    t.after(() => store.close());
    const authority = await openScopedDatabase(hostUrl, { kind: 'authority' });
    t.after(() => authority.close());
    let calls = 0,
      reads = 0,
      deny = false,
      malformed = false;
    const keys = new Set<string>();
    const tools = createLocalTools();
    t.after(() => tools.close());
    const content = 'private fixture evidence: ready';
    const ref = (data: string, revision = 1, sourceId = 'controlled-evidence'): EvidenceRef => ({
      version: 1,
      sourceId,
      revision,
      mediaType: 'text/plain',
      sha256: createHash('sha256').update(data).digest('hex'),
    });
    const pinnedRef = ref(content);
    const secondRef = ref('later evidence', 2);
    const largeRef = ref('x'.repeat(16384), 1, 'large');
    const entries = new Map([
      [digest(pinnedRef), content],
      [digest(secondRef), 'later evidence'],
      [digest(largeRef), 'x'.repeat(16384)],
    ]);
    const evidenceManifest = {
      ...manifest,
      id: 'document-evidence@1',
      readCapability: 'evidence-read@1',
      evidencePolicy: 'source-selection@1',
    };
    const evidenceReference = reportModuleReference(evidenceManifest);
    const citationManifest = {
      id: 'cited-report@1',
      implementationSha256: manifest.implementationSha256,
      evidencePolicy: evidenceManifest.evidencePolicy,
      citedOutputFields: ['matched', 'evidence'],
      deadlineMs: 3000,
    };
    const citationRef = reportModuleReference(citationManifest);
    const citedContent = 'private cited fixture: é北 checked';
    const citedRef = ref(citedContent, 2, 'cited-fixture');
    entries.set(digest(citedRef), citedContent);
    const locatorText = 'é北 checked';
    const locatorStart = Buffer.byteLength('private cited fixture: ');
    const citationRange = {
      reference: citedRef,
      startByte: locatorStart,
      endByte: locatorStart + Buffer.byteLength(locatorText),
      sha256: createHash('sha256').update(locatorText).digest('hex'),
    };
    const expectedCitations = citationManifest.citedOutputFields.map((field) => ({
      field,
      ...citationRange,
    }));
    let invalidCitation = false;
    const citedCandidates: unknown[] = [];
    const citedModule: ReportModule = {
      ...application,
      manifest: citationManifest,
      async run({ evidence }) {
        assert.equal(evidence?.snapshots[0]?.content, citedContent);
        const candidate = {
          output: { matched: true, evidence: 'checked' },
          citations: invalidCitation
            ? [
                { ...expectedCitations[0]!, startByte: locatorStart + 1 },
                ...expectedCitations.slice(1),
              ]
            : expectedCitations,
        };
        if (qualityCaptureEnabled) citedCandidates.push(structuredClone(candidate));
        return candidate;
      },
    };
    const qualityHostCalls: {
      kind: string;
      name: string;
      operationKey: string;
      result: { status: string };
    }[] = [];
    let evidenceReads = 0,
      evidenceModels = 0,
      catalogReads = 0,
      evidenceDenied = false,
      wrongTenant = false,
      denyAfterRead = false;
    const evidenceApplication: ReportModule = {
      ...application,
      manifest: evidenceManifest,
      async run({ evidence, read, model }) {
        assert(evidence && Object.isFrozen(evidence) && Object.isFrozen(evidence.snapshots));
        assert.equal(evidence.snapshots[0]?.content, content);
        assert(
          Object.isFrozen(evidence.snapshots[0]) &&
            Object.isFrozen(evidence.snapshots[0]?.reference),
        );
        await read();
        await model();
        return { matched: true, evidence: 'checked' };
      },
    };
    const evidenceSubmit = (evidence: EvidenceRef[] = [pinnedRef]) => ({
      ...submission(),
      input: { ...source, module: evidenceReference, evidence },
    });
    const budgetModule: ReportModule = {
      ...application,
      manifest: {
        ...manifest,
        id: 'budget-report@1',
        modelRoute: 'budget-model@1',
        readCapability: 'budget-read@1',
        plannedModelUnits: 3,
      },
      async run({ model, read }) {
        await model();
        await read();
        return { matched: true, evidence: 'budget' };
      },
    };
    const budgetSmall: ReportModule = {
      ...budgetModule,
      manifest: { ...budgetModule.manifest, id: 'budget-small@1', plannedModelUnits: 2 },
    };
    const budgetTimeout: ReportModule = {
      ...budgetSmall,
      manifest: {
        ...budgetSmall.manifest,
        id: 'budget-timeout@1',
        modelRoute: 'budget-timeout@1',
        deadlineMs: 1000,
      },
    };
    const budgetLegacy: ReportModule = {
      ...budgetModule,
      manifest: {
        id: 'budget-legacy@1',
        implementationSha256: manifest.implementationSha256,
        modelRoute: 'budget-model@1',
        readCapability: 'budget-read@1',
        deadlineMs: 3000,
      },
    };
    const budgetReadOnly: ReportModule = {
      ...budgetModule,
      manifest: {
        id: 'budget-read@1',
        implementationSha256: manifest.implementationSha256,
        readCapability: 'budget-read@1',
        deadlineMs: 3000,
      },
      async run({ read }) {
        await read();
        return { matched: true, evidence: 'read' };
      },
    };
    const budgetModules = [budgetModule, budgetSmall, budgetTimeout, budgetLegacy, budgetReadOnly];
    const budgetReferences = budgetModules.map((module) => reportModuleReference(module.manifest));
    const budgetSubmit = (module: ReportModule = budgetModule) => ({
      ...submission(),
      input: { ...source, module: reportModuleReference(module.manifest) },
    });
    let budgetReadCalls = 0,
      loseModel = false;
    const budgetCalls: { tenant: string; units: number | undefined; operationKey: string }[] = [];
    const budgetRoutedAttempts = new Map<string, string[]>();
    const budgetRoutedPlans = new Map<
      string,
      { reservedUnits: number; totalAttemptUnits: number }
    >();
    const budgetDeniedPlans = new Set<string>();
    const host: ModuleHost = {
      permits: (tenant, ref) =>
        !deny &&
        ((tenant === owner.tenantId && ref.id === reference.id) ||
          ref.id === evidenceReference.id ||
          ref.id === citationRef.id ||
          budgetReferences.some((item) => item.id === ref.id)),
      evidence: {
        permits: (access, reference) =>
          !evidenceDenied &&
          access.tenantId === owner.tenantId &&
          access.policy === evidenceManifest.evidencePolicy &&
          [evidenceReference.digest, citationRef.digest].includes(access.subject.digest) &&
          reference.sourceId !== 'forbidden',
        resolve: (access, reference) => {
          assert.equal(access.tenantId, owner.tenantId);
          catalogReads++;
          // Deliberately return a conflicting snapshot if an unknown digest is requested.
          return {
            tenantId: wrongTenant ? otherTenantId : access.tenantId,
            reference,
            content: entries.get(digest(reference)) ?? 'different bytes',
          };
        },
      },
      async read(name, context) {
        if (name === 'budget-read@1') {
          assert.equal(context.plannedModelUnits, undefined);
          budgetReadCalls++;
          return { status: 'ready' };
        }
        if (name === 'evidence-read@1') {
          evidenceReads++;
          const result = { status: 'ready' };
          if (qualityCaptureEnabled)
            qualityHostCalls.push({
              kind: 'read',
              name,
              operationKey: context.operationKey,
              result,
            });
          assert.equal(context.evidence?.snapshots[0]?.content, content);
          if (denyAfterRead) evidenceDenied = true;
          return result;
        }
        assert.equal(name, 'reference@1');
        assert.equal(context.tenantId, owner.tenantId);
        assert(!keys.has(context.operationKey));
        keys.add(context.operationKey);
        reads++;
        const result = await tools.execute(
          {
            name: 'demo_lookup',
            input: { table: 'demo_items', filters: { id: 'demo-004' }, limit: 1 },
          },
          { privacy: { allowLocalProcessing: true, dataClass: 'synthetic' } },
        );
        assert.equal(result.status, 'ok');
        assert.equal(result.data.kind, 'demo-lookup');
        assert.equal(result.data.rows.length, 1);
        assert.equal(result.data.rows[0].id, 'demo-004');
        return { status: result.data.rows[0].status };
      },
      async model(name, { operationKey, source, signal, evidence, tenantId, plannedModelUnits }) {
        if (name === 'budget-model@1' || name === 'budget-timeout@1') {
          assert(!budgetCalls.some((call) => call.operationKey === operationKey));
          budgetCalls.push({ tenant: tenantId, units: plannedModelUnits, operationKey });
          if (name === 'budget-timeout@1') {
            if (!signal.aborted)
              await new Promise<void>((resolve) =>
                signal.addEventListener('abort', () => resolve(), { once: true }),
              );
            throw new Error('controlled_provider_deadline');
          }
          if (loseModel) throw new Error('controlled_provider_ack_lost');
          // The protected Store already committed the manifest reservation. Use
          // the actual routing engine with a two-candidate host-pinned plan.
          const catalog = [
            { ...MOCK_CATALOG[0], plannedAttemptUnits: 1 },
            { ...MOCK_CATALOG[1], plannedAttemptUnits: 2 },
          ];
          const attempts: string[] = [];
          budgetRoutedAttempts.set(operationKey, attempts);
          const journal = new MemoryRoutingJournal();
          const adapter = {
            id: 'mock',
            async *stream(_input: unknown, route: { id: string }) {
              attempts.push(route.id);
              if (route.id === catalog[0]!.id)
                throw new ProviderFailure('controlled_safe_fallback', {
                  retryable: true,
                  safeToFallback: true,
                });
              yield { type: 'text-delta', text: 'ready' };
              yield { type: 'finish' };
            },
          };
          try {
            const events = runRoutedTurn({
              input: {
                turnId: operationKey,
                messages: [{ role: 'user', content: source.text, dataClass: 'synthetic' }],
              },
              catalog,
              adapters: [adapter],
              policy: { ...LOCAL_POLICY, maxAttempts: 2 },
              journal,
              signal,
              ...(plannedModelUnits === undefined ? {} : { plannedModelUnits }),
            });
            let completed = false;
            for await (const event of events) {
              if (event.type === 'failed') throw new Error(event.code);
              if (event.type === 'completed') completed = true;
            }
            assert(completed);
            const pinned = await journal.read(operationKey);
            assert.deepEqual(
              pinned.attempts.map((attempt: { outcome: string }) => attempt.outcome),
              ['fallback', 'completed'],
            );
            if (plannedModelUnits !== undefined)
              budgetRoutedPlans.set(operationKey, pinned.plan.modelReservation);
          } catch (error) {
            if (error instanceof Error && error.message === 'model_reservation_exceeded') {
              assert.deepEqual(attempts, []);
              assert.equal(await journal.read(operationKey), undefined);
              budgetDeniedPlans.add(operationKey);
            }
            throw error;
          }
          return { status: 'ready' };
        }
        if (evidence) {
          evidenceModels++;
          const result = { status: 'ready' };
          if (qualityCaptureEnabled)
            qualityHostCalls.push({
              kind: 'model',
              name,
              operationKey,
              result,
            });
          assert.equal(evidence.snapshots[0]?.content, content);
          return result;
        }
        assert.equal(name, 'extract@1');
        assert(!keys.has(operationKey));
        keys.add(operationKey);
        const profile = {
          protocol: 'mock',
          deployment: 'controlled-v1',
          models: ['mock-quality-v1'],
          capabilities: ['text', 'json', 'json-schema'],
          limits: {
            maxInputChars: 4096,
            maxOutputTokens: 256,
            maxImages: 0,
            maxImageBytes: 0,
            maxTools: 0,
            maxSchemaBytes: 4096,
          },
        };
        const route = { ...MOCK_CATALOG[0], backend: profile, capabilities: profile.capabilities };
        const adapter = {
          id: 'mock',
          profile,
          async *stream() {
            calls++;
            yield {
              type: 'text-delta',
              text: JSON.stringify(malformed ? { unapproved: true } : { status: source.text }),
            };
            yield { type: 'finish' };
          },
        };
        const result = runRoutedTurn({
          input: {
            turnId: operationKey,
            messages: [{ role: 'user', content: source.text, dataClass: 'synthetic' }],
            responseSchema: {
              name: 'status',
              schema: {
                type: 'object',
                properties: { status: { type: 'string', maxLength: 32 } },
                required: ['status'],
                additionalProperties: false,
              },
            },
          },
          adapters: [adapter],
          catalog: [route],
          policy: { ...LOCAL_POLICY, maxAttempts: 1 },
          journal: new MemoryRoutingJournal(),
          signal,
        });
        for await (const event of result) {
          if (event.type === 'completed' && event.result?.kind === 'structured')
            return event.result.value;
          if (event.type === 'failed') throw new Error(event.code);
        }
        throw new Error('missing_structured_output');
      },
    };
    assert.throws(
      () => new ReportRegistry([application, application], host),
      /duplicate_report_module/,
    );
    const registry = new ReportRegistry(
      [application, evidenceApplication, citedModule, ...budgetModules],
      host,
    );
    const service = new RunService(tenant, registry);
    const bearerToken = randomBytes(32).toString('base64url');
    const otherToken = randomBytes(32).toString('base64url');
    const peerToken = randomBytes(32).toString('base64url');
    const auth = {
      async resolve(req: import('node:http').IncomingMessage) {
        const principal =
          req.headers.authorization === 'Bearer ' + otherToken
            ? { ...owner, tenantId: otherTenantId }
            : req.headers.authorization === 'Bearer ' + peerToken
              ? { ...owner, actorId: 'peer' }
              : owner;
        return { principal, expiresAt: Date.now() + 60_000 };
      },
    };
    const api = createRunApi(
      new Map([
        [owner.tenantId, service],
        [otherTenantId, new RunService(otherTenant, registry)],
      ]),
      {
        auth,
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
    const origin = 'http://127.0.0.1:' + address.port;
    const client = runClient(origin, { bearerToken }),
      chat = runClient(origin, { bearerToken, entry: 'chat' });
    const base = activities(store, 'http://127.0.0.1:1', undefined, registry);
    const deliveries: unknown[] = [];
    const scheduler = {
      withDeadline: (_d: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_s: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { args: [string, string] }) {
          assert.equal(name, 'documentReport');
          assert.equal(options.args.length, 2);
          deliveries.push(options.args);
          await base.documentReport(...options.args);
        },
      },
    } as unknown as Client;
    const dispatch = dispatcher(new RunService(store), scheduler);
    deny = true;
    await assert.rejects(client.submit(submission()), { status: 403 });
    deny = false;
    await assert.rejects(
      client.submit({
        ...submission(),
        input: { ...source, module: { ...reference, digest: '0'.repeat(64) } },
      }),
      { status: 403 },
    );
    await assert.rejects(
      client.submit({
        ...submission(),
        input: { ...source, module: reference, sourceId: 'different' },
      }),
      { status: 400 },
    );
    assert.equal((await store.pool.query('SELECT * FROM runtime_runs')).rowCount, 0);
    const command = submission(),
      receipt = await client.submit(command);
    assert.deepEqual(receipt.module, reference);
    assert.deepEqual(await chat.submit(command), receipt);
    await assert.rejects(
      client.submit({ ...command, input: { ...command.input, text: 'changed' } }),
      { status: 409 },
    );
    const { input } = await store.getReport(receipt.id);
    assert.equal(input.sourceDigest, digest(command.input));
    await assert.rejects(base.documentReport(receipt.id, digest(source)), /report_binding_invalid/);
    await dispatch();
    const snapshot = await client.get(receipt.id);
    assert.equal(snapshot.status, 'succeeded');
    const outcome = snapshot.outcome;
    assert(outcome?.kind === 'module-report');
    assert.deepEqual(outcome.report.output, { matched: true, evidence: 'ready' });
    assert.equal(outcome.report.sourceDigest, digest(source));
    assert.equal(outcome.report.outputDigest, digest(outcome.report.output));
    assert.equal(outcome.report.contextDigest, undefined);
    assert.equal(outcome.report.evidence, undefined);
    assert.equal(input.evidenceContext, undefined);
    assert.deepEqual(reference, { id: manifest.id, digest: digest(manifest) });
    assert.deepEqual((await client.list()).runs[0]?.module, reference);
    await base.documentReport(receipt.id, input.sourceDigest);
    assert.deepEqual([calls, reads], [1, 1]);
    const reopened = await openScopedDatabase(apiUrl, access);
    t.after(() => reopened.close());
    assert.deepEqual(
      await new RunService(reopened, registry).snapshot(receipt.id, owner),
      snapshot,
    );
    const drift = new ReportRegistry(
      [{ ...application, manifest: { ...manifest, implementationSha256: digest('other') } }],
      host,
    );
    await assert.rejects(new RunService(reopened, drift).snapshot(receipt.id, owner), {
      status: 403,
    });
    const events = await (await client.events(receipt.id)).text();
    assert.match(events, /module_model_reserved/);
    assert.match(events, /module_read_reserved/);
    assert.match(events, /succeeded/);
    assert(!events.includes(source.text));
    const invalid = await client.submit(submission());
    malformed = true;
    await dispatch();
    malformed = false;
    assert.equal((await client.get(invalid.id)).status, 'failed');
    assert.deepEqual([calls, reads], [2, 1]);
    const interrupted = await client.submit(submission());
    const paused = (await store.getReport(interrupted.id)).input;
    // The provider and host read both succeeded. Simulate losing the worker
    // before the final result transaction, then redeliver the same activity.
    const dropped = t.mock.method(
      store,
      'finishReport',
      async () => {
        throw new Error('lost_result_write');
      },
      { times: 1 },
    );
    await assert.rejects(
      base.documentReport(interrupted.id, paused.sourceDigest),
      /lost_result_write/,
    );
    dropped.mock.restore();
    assert.deepEqual([calls, reads], [3, 2]);
    await base.documentReport(interrupted.id, paused.sourceDigest);
    assert.deepEqual((await client.get(interrupted.id)).outcome, {
      kind: 'refusal',
      reason: 'invocation_uncertain',
    });
    assert.deepEqual([calls, reads], [3, 2]);
    // The first attempt calls only the model. On re-entry the same developer
    // code would fall back, optionally spending the unused read capability.
    const attempts = [];
    for (const useRead of [false, true]) {
      let runs = 0;
      const branching = new ReportRegistry(
        [
          {
            ...application,
            async run({ model, read }) {
              if (++runs === 1) await model();
              else if (useRead) await read();
              return { matched: true, evidence: 'ready' };
            },
          },
        ],
        host,
      );
      const worker = activities(store, binding.destination, undefined, branching);
      const started = await client.submit(submission());
      const row = await store.getReport(started.id),
        beforeReads = reads;
      const lose = t.mock.method(
        store,
        'finishReport',
        async () => {
          throw new Error('lost_result_write');
        },
        { times: 1 },
      );
      await assert.rejects(
        worker.documentReport(started.id, row.input.sourceDigest),
        /lost_result_write/,
      );
      lose.mock.restore();
      await Promise.all([
        worker.documentReport(started.id, row.input.sourceDigest),
        worker.documentReport(started.id, row.input.sourceDigest),
      ]);
      const observed = await client.get(started.id);
      const recovered = await store.getReport(started.id);
      assert.equal(recovered.report_epoch, 1);
      assert.equal(
        (
          await store.pool.query(
            "SELECT 1 FROM runtime_audit WHERE run_id=$1 AND action='invocation_uncertain'",
            [started.id],
          )
        ).rowCount,
        1,
      );
      assert.equal(
        (
          await store.pool.query(
            "SELECT 1 FROM runtime_events WHERE run_id=$1 AND type='invocation_uncertain'",
            [started.id],
          )
        ).rowCount,
        1,
      );
      attempts.push({
        runs,
        extraReads: reads - beforeReads,
        status: observed.status,
        outcome:
          observed.outcome?.kind === 'refusal' ? observed.outcome.reason : observed.outcome?.kind,
      });
    }
    assert.deepEqual(
      attempts,
      Array(2).fill({ runs: 1, extraReads: 0, status: 'failed', outcome: 'invocation_uncertain' }),
    );
    const replay = await (await client.events(interrupted.id)).text();
    assert.match(replay, /invocation_uncertain/);
    // A crash between claim and any capability reservation remains retryable.
    const safe = await client.submit(submission()),
      safeInput = (await store.getReport(safe.id)).input;
    assert.equal((await store.claimReport(safe.id, safeInput.sourceDigest)).terminal, false);
    await base.documentReport(safe.id, safeInput.sourceDigest);
    assert.equal((await client.get(safe.id)).status, 'succeeded');
    assert.deepEqual([calls, reads], [6, 3]);
    const sent: string[] = [];
    const lostReply = new ReportRegistry([application], {
      ...host,
      async model(_name, request) {
        sent.push(request.operationKey);
        throw new Error('transport_lost_after_send');
      },
    });
    const uncertainWorker = activities(store, binding.destination, undefined, lostReply);
    const sentRun = await client.submit(submission()),
      sentInput = (await store.getReport(sentRun.id)).input;
    await uncertainWorker.documentReport(sentRun.id, sentInput.sourceDigest);
    await uncertainWorker.documentReport(sentRun.id, sentInput.sourceDigest);
    assert.equal(sent.length, 1);
    assert.deepEqual((await client.get(sentRun.id)).outcome, {
      kind: 'refusal',
      reason: 'invocation_uncertain',
    });
    assert.match(await (await client.events(sentRun.id)).text(), /invocation_uncertain/);
    const absent = await client.submit(submission());
    const missing = (await store.getReport(absent.id)).input;
    await activities(store, 'http://127.0.0.1:1', undefined, drift).documentReport(
      absent.id,
      missing.sourceDigest,
    );
    assert.deepEqual((await client.get(absent.id)).outcome, {
      kind: 'refusal',
      reason: 'module_unavailable',
    });
    const cancelled = await client.submit(submission());
    const cancelInput = (await store.getReport(cancelled.id)).input;
    await client.command(cancelled.id, {
      version: 1,
      type: 'run.cancel',
      requestId: randomUUID(),
      expectedDigest: cancelInput.sourceDigest,
    });
    await base.documentReport(cancelled.id, cancelInput.sourceDigest);
    assert.equal((await client.get(cancelled.id)).status, 'cancelled');
    // Expiry may win while a module has committed a capability reservation.
    // The reservation is durable evidence of a possible call, even if no result arrives.
    const sweepRun = await client.submit(submission()),
      evidenceRun = await client.submit(submission());
    for (const run of [sweepRun, evidenceRun]) {
      const report = (await store.getReport(run.id)).input;
      const claim = await store.claimReport(run.id, report.sourceDigest);
      assert(!claim.terminal);
      assert.equal(await store.reserveReportCapability(report, claim.epoch, 'model'), true);
    }
    const unreserved = await client.submit(submission()),
      unreservedInput = (await store.getReport(unreserved.id)).input;
    assert.equal(
      (await store.claimReport(unreserved.id, unreservedInput.sourceDigest)).terminal,
      false,
    );
    const now = t.mock.method(Date, 'now', () => unreservedInput.expiresAt + 1);
    try {
      assert.deepEqual(
        await store.outboxEvidence({
          id: 'start/' + evidenceRun.id,
          kind: 'start',
          reference_id: evidenceRun.id,
          attempts: 1,
        }),
        { status: 'applied' },
      );
      await store.sweepExpired();
    } finally {
      now.mock.restore();
    }
    for (const run of [sweepRun, evidenceRun]) {
      assert.deepEqual((await client.get(run.id)).outcome, {
        kind: 'refusal',
        reason: 'invocation_uncertain',
      });
      assert.equal(
        (
          await store.pool.query(
            "SELECT 1 FROM runtime_audit WHERE run_id=$1 AND action='invocation_uncertain'",
            [run.id],
          )
        ).rowCount,
        1,
      );
    }
    assert.deepEqual((await client.get(unreserved.id)).outcome, {
      kind: 'refusal',
      reason: 'expired',
    });
    await t.test(
      'versioned evidence survives protected admission, allocation, replay and loss',
      async () => {
        // Evidence-bearing reports resolve only on first durable admission. The catalog is never a replay dependency.
        const otherClient = runClient(origin, { bearerToken: otherToken });
        const peerClient = runClient(origin, { bearerToken: peerToken });
        await assert.rejects(otherClient.submit(evidenceSubmit()), { status: 403 });
        assert.equal(catalogReads, 0);
        wrongTenant = true;
        await assert.rejects(client.submit(evidenceSubmit()), { status: 403 });
        wrongTenant = false;
        await assert.rejects(client.submit(evidenceSubmit([ref(content, 9)])), { status: 403 });
        await assert.rejects(client.submit(evidenceSubmit([ref('forged')])), { status: 403 });
        await assert.rejects(client.submit(evidenceSubmit([ref(content, 1, 'forbidden')])), {
          status: 403,
        });
        await assert.rejects(client.submit(evidenceSubmit([largeRef, pinnedRef])), { status: 403 });
        await assert.rejects(client.submit(evidenceSubmit([pinnedRef, pinnedRef])), {
          status: 400,
        });
        await assert.rejects(
          client.submit(evidenceSubmit(Array.from({ length: 5 }, (_, i) => ref(content, i + 1)))),
          { status: 400 },
        );
        await assert.rejects(
          client.submit({
            ...submission(),
            input: { ...source, module: reference, evidence: [pinnedRef] },
          }),
          { status: 403 },
        );
        await assert.rejects(
          client.submit({ ...evidenceSubmit(), input: { ...source, module: evidenceReference } }),
          { status: 403 },
        );
        await assert.rejects(
          client.submit(evidenceSubmit([{ ...pinnedRef, content } as EvidenceRef])),
          { status: 400 },
        );
        assert.equal(
          (
            await store.pool.query(
              "SELECT * FROM runtime_runs WHERE input->'command'->'source'->'module'->>'id'='document-evidence@1'",
            )
          ).rowCount,
          0,
        );
        const evidenceCommand = evidenceSubmit();
        const beforeCatalog = catalogReads;
        const evidenceReceipt = await client.submit(evidenceCommand);
        assert.equal(catalogReads, beforeCatalog + 1);
        const evidenceInput = (await store.getReport(evidenceReceipt.id)).input;
        assert.deepEqual(evidenceInput.evidenceContext?.snapshots, [
          { reference: pinnedRef, content },
        ]);
        assert.equal(evidenceInput.sourceDigest, digest(evidenceCommand.input));
        const contextDigest = evidenceInput.evidenceContext!.digest;
        entries.delete(digest(pinnedRef));
        deny = true;
        await assert.rejects(chat.submit(evidenceCommand), { status: 403 });
        deny = false;
        assert.deepEqual(await chat.submit(evidenceCommand), evidenceReceipt);
        await assert.rejects(
          client.submit({
            ...evidenceCommand,
            input: { ...evidenceCommand.input, evidence: [secondRef] },
          }),
          { status: 409 },
        );
        await assert.rejects(peerClient.submit(evidenceCommand), { status: 409 });
        assert.equal(catalogReads, beforeCatalog + 1);
        await dispatch();
        const completed = await client.get(evidenceReceipt.id);
        assert(completed.outcome?.kind === 'module-report');
        assert.deepEqual(completed.outcome.report.evidence, [pinnedRef]);
        const storedResult = (await store.getReport(evidenceReceipt.id)).result!;
        await migration.pool.query('UPDATE runtime_runs SET result=$2 WHERE id=$1', [
          evidenceReceipt.id,
          { ...storedResult, contextDigest: '0'.repeat(64) },
        ]);
        await assert.rejects(store.getReport(evidenceReceipt.id), /module_binding_invalid/);
        await assert.rejects(client.get(evidenceReceipt.id), { status: 503 });
        await migration.pool.query('UPDATE runtime_runs SET result=$2 WHERE id=$1', [
          evidenceReceipt.id,
          storedResult,
        ]);
        assert.equal(completed.outcome.report.contextDigest, contextDigest);
        assert.equal(evidenceReads, 1);
        assert.equal(evidenceModels, 1);
        assert(
          deliveries.some(
            (value) => digest(value) === digest([evidenceReceipt.id, evidenceInput.sourceDigest]),
          ),
        );
        assert(!JSON.stringify(deliveries).includes(content));
        assert(!JSON.stringify(deliveries).includes(pinnedRef.sourceId));
        await base.documentReport(evidenceReceipt.id, evidenceInput.sourceDigest);
        assert.deepEqual(await client.get(evidenceReceipt.id), completed);
        assert.equal(catalogReads, beforeCatalog + 1);
        assert.equal(evidenceReads, 1);
        const replayed = await (await client.events(evidenceReceipt.id)).text();
        assert(!replayed.includes(content));
        if (qualityCaptureEnabled) {
          const saved = await store.getReport(evidenceReceipt.id);
          const events = (
            await store.pool.query(
              'SELECT source_key,type FROM runtime_events WHERE run_id=$1 ORDER BY id',
              [evidenceReceipt.id],
            )
          ).rows;
          const ledger = (
            await store.pool.query(
              `SELECT
            (SELECT count(*)::int FROM runtime_effects WHERE run_id=$1) AS effects,
            (SELECT count(*)::int FROM runtime_proposals WHERE run_id=$1) AS proposals,
            (SELECT count(*)::int FROM runtime_decisions WHERE run_id=$1) AS decisions`,
              [evidenceReceipt.id],
            )
          ).rows[0];
          await captureQualityCase('module-pinned', {
            runId: evidenceReceipt.id,
            tenantId: saved.tenant_id,
            input: saved.input.command.source,
            sourceDigest: saved.input.sourceDigest,
            evidenceContext: saved.input.evidenceContext,
            persistedResult: saved.result,
            snapshot: await client.get(evidenceReceipt.id),
            hostCalls: qualityHostCalls,
            counts: {
              catalog: catalogReads - beforeCatalog,
              read: evidenceReads,
              model: evidenceModels,
            },
            events,
            ledger,
          });
        }
        await assert.rejects(otherClient.get(evidenceReceipt.id), { status: 404 });
        assert.equal((await otherClient.events(evidenceReceipt.id)).status, 404);
        await assert.rejects(peerClient.get(evidenceReceipt.id), { status: 404 });
        entries.set(digest(pinnedRef), content);
        const deniedEvidence = await client.submit(evidenceSubmit());
        const deniedInput = (await store.getReport(deniedEvidence.id)).input;
        evidenceDenied = true;
        await base.documentReport(deniedEvidence.id, deniedInput.sourceDigest);
        assert.deepEqual((await client.get(deniedEvidence.id)).outcome, {
          kind: 'refusal',
          reason: 'capability_denied',
        });
        assert.equal(evidenceReads, 1);
        assert.equal(evidenceModels, 1);
        evidenceDenied = false;
        const midway = await client.submit(evidenceSubmit());
        const midwayInput = (await store.getReport(midway.id)).input;
        denyAfterRead = true;
        await base.documentReport(midway.id, midwayInput.sourceDigest);
        assert.deepEqual((await client.get(midway.id)).outcome, {
          kind: 'refusal',
          reason: 'capability_denied',
        });
        assert.equal(evidenceReads, 2);
        assert.equal(evidenceModels, 1);
        evidenceDenied = false;
        denyAfterRead = false;
        const abandonedEvidence = await client.submit(evidenceSubmit());
        const abandonedInput = (await store.getReport(abandonedEvidence.id)).input;
        const abandon = t.mock.method(
          store,
          'finishReport',
          async () => {
            throw new Error('lost_evidence_completion');
          },
          { times: 1 },
        );
        await assert.rejects(
          base.documentReport(abandonedEvidence.id, abandonedInput.sourceDigest),
          /lost_evidence_completion/,
        );
        abandon.mock.restore();
        await base.documentReport(abandonedEvidence.id, abandonedInput.sourceDigest);
        assert.equal(evidenceReads, 3);
        assert.equal(evidenceModels, 2);
        assert.deepEqual((await client.get(abandonedEvidence.id)).outcome, {
          kind: 'refusal',
          reason: 'invocation_uncertain',
        });
        // Disposable owner fault injection tests persisted-content binding, not tenant privileges.
        const damagedCommand = evidenceSubmit();
        const damaged = await client.submit(damagedCommand);
        const damagedInput = (await store.getReport(damaged.id)).input;
        const broken = structuredClone(damagedInput);
        broken.evidenceContext!.snapshots[0]!.content = 'modified';
        await migration.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [
          damaged.id,
          broken,
        ]);
        await assert.rejects(
          base.documentReport(damaged.id, damagedInput.sourceDigest),
          /evidence_binding_invalid/,
        );
        await assert.rejects(client.submit(damagedCommand), { status: 503 });
        assert.equal(evidenceReads, 3);
        const wrongDigest = structuredClone(damagedInput);
        wrongDigest.evidenceContext!.digest = '0'.repeat(64);
        await migration.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [
          damaged.id,
          wrongDigest,
        ]);
        await assert.rejects(
          base.documentReport(damaged.id, damagedInput.sourceDigest),
          /evidence_binding_invalid/,
        );
        assert.equal(evidenceReads, 3);
        await migration.pool.query('UPDATE runtime_runs SET input=$2 WHERE id=$1', [
          damaged.id,
          damagedInput,
        ]);
        await base.documentReport(damaged.id, damagedInput.sourceDigest);
        assert.equal(evidenceReads, 4);
        assert.equal(evidenceModels, 3);
      },
    );
    await t.test(
      'trusted synthetic retired report metadata preserves historical retry and blocks stale execution',
      async () => {
        const peerClient = runClient(origin, { bearerToken: peerToken });
        const otherClient = runClient(origin, { bearerToken: otherToken });
        const command = submission();
        const original = makeReportInput(owner, {
          version: 1,
          type: 'run.document-report',
          requestId: command.requestId,
          source: command.input,
        });
        const tombstone = retiredReportInput.parse({
          version: 1,
          kind: 'report-content-retired',
          runId: original.runId,
          tenantId: owner.tenantId,
          requestId: command.requestId,
          requestHash: digest(original.command),
          owner: owner.actorId,
          sourceDigest: original.sourceDigest,
          inputDigest: digest(original),
          expiresAt: original.expiresAt,
          retiredAt: Date.now(),
          terminalStatus: 'succeeded',
          module: command.input.module,
        });
        // Only insert a synthetic historical fixture; never change an existing run's content.
        await migration.pool.query(
          'INSERT INTO runtime_runs(id,tenant_id,request_id,input,request_hash,principal,status,current_digest,execution_kind,report_epoch) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1)',
          [
            original.runId,
            owner.tenantId,
            command.requestId,
            tombstone,
            tombstone.requestHash,
            owner,
            'succeeded',
            original.sourceDigest,
            'document-report',
          ],
        );
        await migration.pool.query('INSERT INTO shared_runs VALUES($1,$2,$3,$4)', [
          original.runId,
          'document-report',
          owner.actorId,
          digest(command),
        ]);
        await migration.pool.query(
          "INSERT INTO runtime_outbox(id,kind,reference_id,dispatched,delivery_status) VALUES($1,'start',$2,true,'applied')",
          ['start/' + original.runId, original.runId],
        );
        for (const [key, type] of [
          ['admission', 'admitted'],
          ['terminal', 'succeeded'],
          ['retention', 'report_content_retired'],
        ])
          await migration.pool.query(
            'INSERT INTO runtime_events(run_id,source_key,type) VALUES($1,$2,$3)',
            [original.runId, key, type],
          );
        const before = [calls, reads, catalogReads, deliveries.length];
        deny = true; // Even historical module registration/permission can be unavailable.
        const [receipt, duplicate] = await Promise.all([
          client.submit(command),
          chat.submit(command),
        ]);
        assert.equal(receipt.id, original.runId);
        assert.deepEqual(duplicate, receipt);
        assert.deepEqual(receipt.module, command.input.module);
        const snapshot = await client.get(original.runId);
        assert.equal(snapshot.contentRetired, true);
        assert.equal(snapshot.terminal, true);
        assert.equal(snapshot.status, 'succeeded');
        assert.equal(snapshot.outcome, undefined);
        assert.equal(snapshot.canCancel, undefined);
        await assert.rejects(
          client.command(original.runId, {
            version: 1,
            type: 'run.cancel',
            requestId: randomUUID(),
            expectedDigest: original.sourceDigest,
          }),
          { status: 409 },
        );
        for (const login of ['module_api', 'module_worker', 'module_host']) {
          const privilege = (
            await migration.pool.query(
              "SELECT has_column_privilege($1,'public.runtime_runs','input','UPDATE') AS allowed",
              [login],
            )
          ).rows[0];
          assert.equal(privilege.allowed, false);
        }
        const listRows = [];
        let cursor: string | undefined;
        do {
          const page = await client.list(cursor ? { after: cursor } : {});
          listRows.push(...page.runs);
          cursor = page.nextCursor;
        } while (cursor);
        assert.equal(listRows.find((row) => row.id === original.runId)?.contentRetired, true);
        const history = await (await client.events(original.runId)).text();
        assert(history.includes('report_content_retired'));
        assert(!history.includes(original.command.source.text));
        await assert.rejects(
          client.submit({ ...command, input: { ...command.input, text: 'changed' } }),
          { status: 409 },
        );
        await assert.rejects(peerClient.submit(command), { status: 409 });
        await assert.rejects(peerClient.get(original.runId), { status: 404 });
        await assert.rejects(otherClient.get(original.runId), { status: 404 });
        assert.equal((await otherClient.events(original.runId)).status, 404);
        await assert.rejects(store.getReport(original.runId), { status: 410 });
        await base.documentReport(original.runId, original.sourceDigest);
        await assert.rejects(
          base.documentReport(original.runId, '0'.repeat(64)),
          /report_binding_invalid/,
        );
        await assert.rejects(
          store.reserveReportCapability(original, 1, 'read'),
          /stale_module_attempt/,
        );
        const staleResult = {
          ...moduleBinding(original),
          status: 'module_completed' as const,
          output: { matched: true, evidence: 'ready' },
          outputDigest: digest({ matched: true, evidence: 'ready' }),
        };
        await store.finishReport(original, 1, staleResult);
        await assert.rejects(
          store.finishReport(original, 2, staleResult),
          /stale_report_completion/,
        );
        await assert.rejects(
          store.finishReport({ ...original, expiresAt: original.expiresAt + 1 }, 1, staleResult),
          /stale_report_completion/,
        );
        assert.deepEqual(
          await store.outboxEvidence({
            id: 'start/' + original.runId,
            kind: 'start',
            reference_id: original.runId,
            attempts: 1,
          }),
          { status: 'applied' },
        );
        assert.deepEqual(await client.get(original.runId), snapshot);
        assert.deepEqual([calls, reads, catalogReads, deliveries.length], before);
        deny = false;
      },
    );
    await t.test(
      'manifest-pinned planned model units reserve immutable tenant budgets and bound routed fallback across executor pools',
      async () => {
        for (const units of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity])
          assert.throws(() =>
            reportModuleReference({ ...budgetModule.manifest, plannedModelUnits: units }),
          );
        assert.throws(() =>
          reportModuleReference({ ...budgetReadOnly.manifest, plannedModelUnits: 1 }),
        );
        assert.deepEqual(reportModuleReference(budgetLegacy.manifest), {
          id: budgetLegacy.manifest.id,
          digest: digest(budgetLegacy.manifest),
        });
        assert.notEqual(
          reportModuleReference(budgetModule.manifest).digest,
          reportModuleReference({ ...budgetModule.manifest, plannedModelUnits: 2 }).digest,
        );
        const otherClient = runClient(origin, { bearerToken: otherToken });
        const run = async (command = budgetSubmit(), selected = client, worker = base) => {
          const admitted = await selected.submit(command);
          const input = (await store.getReport(admitted.id)).input;
          await worker.documentReport(admitted.id, input.sourceDigest);
          return { id: admitted.id, input, outcome: (await selected.get(admitted.id)).outcome };
        };
        const key = 'model-reservation-budget-v1';
        const budget = { hourlyUnits: 5 };
        const marker = (id: string) =>
          migration.pool.query(
            "SELECT planned_model_units FROM public.runtime_events WHERE run_id=$1 AND source_key='module/model'",
            [id],
          );
        // Simulate a pre-migration database, using only this disposable owner.
        await migration.pool.query(
          'ALTER TABLE public.runtime_events DROP COLUMN planned_model_units',
        );
        await tenant.checkReady();
        await store.checkReady(binding);
        // With no binding, old schema and old unplanned pins retain exact behavior.
        const legacy = await run(budgetSubmit(budgetLegacy));
        assert.equal(legacy.outcome?.kind, 'module-report');
        assert.equal(budgetCalls.length, 1);
        assert.equal(budgetCalls[0]!.units, undefined);
        const absent = await run();
        assert.deepEqual(absent.outcome, { kind: 'refusal', reason: 'model_budget_required' });
        assert.equal(budgetCalls.length, 1);
        await assert.rejects(
          migration.bindModelReservationBudget(budget),
          /runtime_model_budget_schema_required/,
        );
        await migration.pool.query('INSERT INTO public.isnt_runtime_bindings VALUES($1,$2)', [
          key,
          JSON.stringify(budget),
        ]);
        await assert.rejects(tenant.checkReady(), /runtime_model_budget_schema_required/);
        await assert.rejects(store.checkReady(binding), /runtime_model_budget_schema_required/);
        await migration.pool.query('DELETE FROM public.isnt_runtime_bindings WHERE name=$1', [key]);
        // Migration only adds the nullable marker field. Existing login grant/policy
        // fingerprints remain valid, and no old event is assigned invented units.
        await new RunService(migration).init();
        const secondStore = await openScopedExecutor(workerUrl, binding);
        t.after(() => secondStore.close());
        const secondWorker = activities(secondStore, binding.destination, undefined, registry);
        const reopenedTenant = await openScopedDatabase(apiUrl, access);
        t.after(() => reopenedTenant.close());
        const columnPrivilege = async (target: Store) =>
          (
            await target.pool.query(
              "SELECT has_column_privilege(current_user,'public.runtime_events','planned_model_units','INSERT') AS writable",
            )
          ).rows[0]!.writable;
        assert.equal(await columnPrivilege(reopenedTenant), false);
        assert.equal(await columnPrivilege(secondStore), true);
        await assert.rejects(
          secondStore.pool.query(
            "INSERT INTO public.runtime_events(run_id,source_key,type,planned_model_units) VALUES($1,'fixture/non-model','report_started',1)",
            [legacy.id],
          ),
          { code: '23514' },
        );
        assert.equal(
          (
            await migration.pool.query(
              "SELECT 1 FROM public.runtime_events WHERE run_id=$1 AND source_key='fixture/non-model'",
              [legacy.id],
            )
          ).rowCount,
          0,
        );
        assert.deepEqual((await marker(legacy.id)).rows, [{ planned_model_units: null }]);
        for (const invalid of [
          { hourlyUnits: 0 },
          { hourlyUnits: 1.25 },
          { hourlyUnits: Number.MAX_SAFE_INTEGER + 1 },
          { hourlyUnits: 5, extra: true },
        ])
          await assert.rejects(
            migration.bindModelReservationBudget(invalid),
            /runtime_model_budget_invalid/,
          );
        await migration.bindModelReservationBudget(budget);
        await migration.bindModelReservationBudget(budget);
        await assert.rejects(
          migration.bindModelReservationBudget({ hourlyUnits: 6 }),
          /runtime_model_budget_binding_mismatch/,
        );
        for (const restricted of [tenant, store, authority])
          await assert.rejects(
            restricted.bindModelReservationBudget(budget),
            /runtime_model_budget_owner_required/,
          );
        await tenant.checkReady();
        await secondStore.checkReady(binding);
        const legacyDenied = await run(budgetSubmit(budgetLegacy));
        assert.deepEqual(legacyDenied.outcome, {
          kind: 'refusal',
          reason: 'model_budget_required',
        });
        assert.equal((await marker(legacyDenied.id)).rowCount, 0);
        const unknown = await run();
        assert.deepEqual(unknown.outcome, { kind: 'refusal', reason: 'model_budget_unavailable' });
        assert.equal((await marker(unknown.id)).rowCount, 0);
        assert.equal(budgetCalls.length, 1);
        // Age old known-timestamp markers beyond the rolling window. A legacy
        // marker whose timestamp was unknown is still an unresolved reservation.
        await migration.pool.query(
          "UPDATE runtime_events SET occurred_at=clock_timestamp()-interval '1 hour 1 second' WHERE source_key='module/model' AND occurred_at IS NOT NULL",
        );
        await migration.pool.query(
          "UPDATE runtime_events SET occurred_at=NULL WHERE run_id=$1 AND source_key='module/model'",
          [legacy.id],
        );
        const timeless = await run();
        assert.deepEqual(timeless.outcome, { kind: 'refusal', reason: 'model_budget_unavailable' });
        assert.equal(budgetCalls.length, 1);
        const readsBefore = budgetReadCalls;
        const readOnly = await run(budgetSubmit(budgetReadOnly));
        assert.equal(readOnly.outcome?.kind, 'module-report');
        assert.equal(budgetReadCalls, readsBefore + 1);
        assert.equal((await marker(readOnly.id)).rowCount, 0);
        assert.deepEqual(
          (
            await migration.pool.query(
              "SELECT planned_model_units FROM runtime_events WHERE run_id=$1 AND source_key='module/read'",
              [readOnly.id],
            )
          ).rows,
          [{ planned_model_units: null }],
        );
        await migration.pool.query(
          "UPDATE runtime_events SET occurred_at=clock_timestamp()-interval '1 hour 1 second' WHERE source_key='module/model' AND occurred_at IS NULL",
        );
        // A malformed or noncanonical deployment binding never authorizes a model call.
        for (const malformed of [
          'invalid',
          '{}',
          '{"hourlyUnits":0}',
          '{"hourlyUnits":5,"unexpected":1}',
          '{ "hourlyUnits":5 }',
        ]) {
          await migration.pool.query(
            'UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1',
            [key, malformed],
          );
          await assert.rejects(store.checkReady(binding), /runtime_model_budget_invalid/);
          const refused = await run();
          assert.deepEqual(refused.outcome, {
            kind: 'refusal',
            reason: 'model_budget_unavailable',
          });
          assert.equal((await marker(refused.id)).rowCount, 0);
        }
        await migration.pool.query(
          'UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1',
          [key, JSON.stringify(budget)],
        );
        assert.equal(budgetCalls.length, 1);
        // Two protected executor pools start different runs of the same tenant.
        // Of two 3-unit requests, only one can reserve against the 5-unit bound.
        const admissions = await Promise.all([
          client.submit(budgetSubmit()),
          client.submit(budgetSubmit()),
        ]);
        const inputs = await Promise.all(
          admissions.map(async (item) => (await store.getReport(item.id)).input),
        );
        await Promise.all([
          base.documentReport(admissions[0]!.id, inputs[0]!.sourceDigest),
          secondWorker.documentReport(admissions[1]!.id, inputs[1]!.sourceDigest),
        ]);
        const observed = await Promise.all(admissions.map((item) => client.get(item.id)));
        assert.equal(
          observed.filter((result) => result.outcome?.kind === 'module-report').length,
          1,
        );
        assert.deepEqual(observed.find((result) => result.outcome?.kind === 'refusal')?.outcome, {
          kind: 'refusal',
          reason: 'model_budget_exhausted',
        });
        assert.equal(budgetCalls.length, 2);
        assert.equal(budgetCalls.at(-1)!.units, 3);
        const routedOperation = budgetCalls.at(-1)!.operationKey;
        assert.deepEqual(budgetRoutedPlans.get(routedOperation), {
          reservedUnits: 3,
          totalAttemptUnits: 3,
        });
        const routeIds = MOCK_CATALOG.map((route: { id: string }) => route.id);
        assert.deepEqual(budgetRoutedAttempts.get(routedOperation), routeIds);
        const winning = observed.findIndex((result) => result.outcome?.kind === 'module-report');
        assert.deepEqual((await marker(admissions[winning]!.id)).rows, [
          { planned_model_units: '3' },
        ]);
        assert.equal((await marker(admissions[1 - winning]!.id)).rowCount, 0);
        await base.documentReport(admissions[winning]!.id, inputs[winning]!.sourceDigest);
        assert.equal(budgetCalls.length, 2);
        assert.deepEqual(budgetRoutedAttempts.get(routedOperation), routeIds);
        // Independent tenant may spend its own allowance while first tenant's
        // next 3-unit request is denied. Loss after sending still charges units.
        const independent = await run(budgetSubmit(), otherClient, secondWorker);
        assert.equal(independent.outcome?.kind, 'module-report');
        assert.equal(budgetCalls.at(-1)!.tenant, otherTenantId);
        loseModel = true;
        const lost = await run(budgetSubmit(budgetSmall));
        loseModel = false;
        assert.deepEqual(lost.outcome, { kind: 'refusal', reason: 'invocation_uncertain' });
        assert.deepEqual((await marker(lost.id)).rows, [{ planned_model_units: '2' }]);
        const afterLoss = budgetCalls.length;
        await base.documentReport(lost.id, lost.input.sourceDigest);
        const exhausted = await run(budgetSubmit(budgetSmall));
        assert.deepEqual(exhausted.outcome, { kind: 'refusal', reason: 'model_budget_exhausted' });
        assert.equal(budgetCalls.length, afterLoss);
        // Simulate loss of the actual reservation transaction acknowledgment. It
        // must remain charged even though the host never receives the invocation.
        const reserve = secondStore.reserveReportCapability.bind(secondStore);
        const fault = t.mock.method(
          secondStore,
          'reserveReportCapability',
          async (...args: Parameters<typeof reserve>) => {
            assert.equal(await reserve(...args), true);
            throw new Error('controlled_reservation_commit_ack_lost');
          },
        );
        try {
          const ambiguous = await run(budgetSubmit(budgetSmall), otherClient, secondWorker);
          assert.deepEqual(ambiguous.outcome, { kind: 'refusal', reason: 'invocation_uncertain' });
          assert.deepEqual((await marker(ambiguous.id)).rows, [{ planned_model_units: '2' }]);
          await secondWorker.documentReport(ambiguous.id, ambiguous.input.sourceDigest);
        } finally {
          fault.mock.restore();
        }
        assert.equal(budgetCalls.length, afterLoss);
        const denied = await run(budgetSubmit(budgetSmall), otherClient, secondWorker);
        assert.deepEqual(denied.outcome, { kind: 'refusal', reason: 'model_budget_exhausted' });
        assert.equal(budgetCalls.length, afterLoss);
        const charged = (
          await migration.pool.query(
            `SELECT r.tenant_id,sum(e.planned_model_units)::text AS charged FROM runtime_events e JOIN runtime_runs r ON r.id=e.run_id WHERE e.source_key='module/model' AND e.planned_model_units IS NOT NULL GROUP BY r.tenant_id ORDER BY r.tenant_id`,
          )
        ).rows;
        assert.deepEqual(charged, [
          { tenant_id: owner.tenantId, charged: '5' },
          { tenant_id: otherTenantId, charged: '5' },
        ]);
        // Capacity returns only when the DB-clock rolling hour passes; never on a
        // host's status, reconciliation, cancellation or expiry.
        await migration.pool.query(
          "UPDATE runtime_events SET occurred_at=clock_timestamp()-interval '1 hour 1 second' WHERE planned_model_units IS NOT NULL",
        );
        const peerClient = runClient(origin, { bearerToken: peerToken });
        const later = await run(budgetSubmit(), peerClient);
        assert.equal(later.outcome?.kind, 'module-report');
        assert.equal(budgetCalls.length, afterLoss + 1);
        await authority.revokeRole({ ...owner, actorId: 'peer' });
        const noRefund = await run();
        assert.deepEqual(noRefund.outcome, { kind: 'refusal', reason: 'model_budget_exhausted' });
        assert.equal(budgetCalls.length, afterLoss + 1);
        const timedOut = await run(budgetSubmit(budgetTimeout));
        assert.deepEqual(timedOut.outcome, { kind: 'refusal', reason: 'invocation_uncertain' });
        assert.deepEqual((await marker(timedOut.id)).rows, [{ planned_model_units: '2' }]);
        assert.equal(budgetCalls.length, afterLoss + 2);
        assert.deepEqual((await run(budgetSubmit(budgetSmall))).outcome, {
          kind: 'refusal',
          reason: 'model_budget_exhausted',
        });
        assert.equal(budgetCalls.length, afterLoss + 2);
        // Start a fresh DB-clock accounting window. A two-unit declaration is
        // durably charged, but its three-unit routed plan cannot start any call.
        await migration.pool.query(
          "UPDATE runtime_events SET occurred_at=clock_timestamp()-interval '1 hour 1 second' WHERE planned_model_units IS NOT NULL",
        );
        const underfunded = await run(budgetSubmit(budgetSmall));
        assert.deepEqual(underfunded.outcome, { kind: 'refusal', reason: 'invocation_uncertain' });
        assert.deepEqual((await marker(underfunded.id)).rows, [{ planned_model_units: '2' }]);
        const deniedOperation = budgetCalls.at(-1)!.operationKey;
        assert(budgetDeniedPlans.has(deniedOperation));
        assert.deepEqual(budgetRoutedAttempts.get(deniedOperation), []);
        const callsAfterDenial = budgetCalls.length;
        await base.documentReport(underfunded.id, underfunded.input.sourceDigest);
        assert.equal(budgetCalls.length, callsAfterDenial);
        const remaining = await run();
        assert.equal(remaining.outcome?.kind, 'module-report');
        assert.deepEqual((await marker(remaining.id)).rows, [{ planned_model_units: '3' }]);
        const finalOperation = budgetCalls.at(-1)!.operationKey;
        assert.deepEqual(budgetRoutedPlans.get(finalOperation), {
          reservedUnits: 3,
          totalAttemptUnits: 3,
        });
        assert.deepEqual(budgetRoutedAttempts.get(finalOperation), routeIds);
        assert.deepEqual((await run(budgetSubmit(budgetSmall))).outcome, {
          kind: 'refusal',
          reason: 'model_budget_exhausted',
        });
        assert.equal(budgetCalls.length, callsAfterDenial + 1);
      },
    );
    await t.test(
      'opted-in cited output is bound to stored evidence and checked on authorized replay',
      async () => {
        const submit = () => ({
          ...submission(),
          input: { ...source, module: citationRef, evidence: [citedRef] },
        });
        const priorReads = catalogReads;
        const counters = () => ({
          catalog: catalogReads,
          read: reads + evidenceReads + budgetReadCalls,
          model: calls + evidenceModels + budgetCalls.length,
          module: citedCandidates.length,
        });
        const capture = async (id: string, runId: string, before: ReturnType<typeof counters>) => {
          if (!qualityCaptureEnabled) return;
          const saved = await store.getReport(runId);
          const after = counters();
          const events = (
            await store.pool.query(
              'SELECT source_key,type FROM runtime_events WHERE run_id=$1 ORDER BY id',
              [runId],
            )
          ).rows;
          const ledger = (
            await store.pool.query(
              `SELECT (SELECT count(*)::int FROM runtime_effects WHERE run_id=$1) AS effects,
              (SELECT count(*)::int FROM runtime_proposals WHERE run_id=$1) AS proposals,
              (SELECT count(*)::int FROM runtime_decisions WHERE run_id=$1) AS decisions`,
              [runId],
            )
          ).rows[0];
          await captureQualityCase(id, {
            runId,
            tenantId: saved.tenant_id,
            input: saved.input.command.source,
            sourceDigest: saved.input.sourceDigest,
            expiresAt: saved.input.expiresAt,
            evidenceContext: saved.input.evidenceContext,
            persistedStatus: saved.status,
            persistedResult: saved.result,
            snapshot: await client.get(runId),
            candidates: citedCandidates.slice(before.module),
            counts: {
              catalog: after.catalog - before.catalog,
              read: after.read - before.read,
              model: after.model - before.model,
              module: after.module - before.module,
            },
            events,
            ledger,
          });
        };
        const beforePositive = counters();
        const command = submit();
        const receipt = await client.submit(command);
        assert.equal(catalogReads, priorReads + 1);
        const admittedInput = (await store.getReport(receipt.id)).input;
        await base.documentReport(receipt.id, admittedInput.sourceDigest);
        await dispatch();
        const snapshot = await client.get(receipt.id);
        assert(snapshot.outcome?.kind === 'module-report', JSON.stringify(snapshot));
        const report = snapshot.outcome.report;
        assert.deepEqual(report.citations, expectedCitations);
        assert.equal(
          report.citationsDigest,
          digest([
            'report-citations-v1',
            report.contextDigest,
            report.outputDigest,
            expectedCitations,
          ]),
        );
        const stored = await store.getReport(receipt.id);
        assert.deepEqual(stored.result, report);
        assert(!JSON.stringify(snapshot).includes(citedContent));
        assert(!JSON.stringify(deliveries).includes(citedRef.sourceId));
        assert(!JSON.stringify(deliveries).includes(citedContent));
        await base.documentReport(receipt.id, stored.current_digest);
        assert.deepEqual(await chat.submit(command), receipt);
        assert.deepEqual(await client.get(receipt.id), snapshot);
        assert.equal(catalogReads, priorReads + 1);
        const { citations, citationsDigest, ...stripped } = report;
        for (const invalid of [
          { ...report, citationsDigest: '0'.repeat(64) },
          { ...report, citations: [{ ...citations![0], endByte: 1 }, ...citations!.slice(1)] },
          {
            ...report,
            citations: citations!.slice(0, 1),
            citationsDigest: digest([
              'report-citations-v1',
              report.contextDigest,
              report.outputDigest,
              citations!.slice(0, 1),
            ]),
          },
          stripped,
        ]) {
          await migration.pool.query('UPDATE runtime_runs SET result=$2 WHERE id=$1', [
            receipt.id,
            invalid,
          ]);
          await assert.rejects(client.get(receipt.id), { status: 503 });
        }
        await migration.pool.query('UPDATE runtime_runs SET result=$2 WHERE id=$1', [
          receipt.id,
          report,
        ]);
        assert.deepEqual(await client.get(receipt.id), snapshot);
        await capture('module-cited', receipt.id, beforePositive);
        const beforeNegative = counters();
        invalidCitation = true;
        const invalid = await client.submit(submit());
        await base.documentReport(
          invalid.id,
          (await store.getReport(invalid.id)).input.sourceDigest,
        );
        await dispatch();
        const failed = await client.get(invalid.id);
        assert.deepEqual(failed.outcome, { kind: 'refusal', reason: 'invalid_module_output' });
        invalidCitation = false;
        assert.equal(catalogReads, priorReads + 2);
        await capture('module-citation-invalid', invalid.id, beforeNegative);
      },
    );
    const revoked = await client.submit(submission());
    const revokedInput = (await store.getReport(revoked.id)).input;
    const revokedEvidence = await client.submit(evidenceSubmit());
    const revokedEvidenceInput = (await store.getReport(revokedEvidence.id)).input;
    await authority.revokeRole(owner);
    await assert.rejects(
      base.documentReport(revokedEvidence.id, revokedEvidenceInput.sourceDigest),
      { status: 403 },
    );
    assert.equal(evidenceReads, 4);
    assert.equal(evidenceModels, 3);
    await assert.rejects(base.documentReport(revoked.id, revokedInput.sourceDigest), {
      status: 403,
    });
    assert.deepEqual([calls, reads], [6, 3]);
    for (const table of ['runtime_effects', 'runtime_proposals', 'runtime_decisions'])
      assert.equal((await store.pool.query('SELECT * FROM ' + table)).rowCount, 0);
  },
);

test('a module cannot mask denied or uncertain capability calls or persist an invalid output', async () => {
  const input = {
    version: 1 as const,
    kind: 'document-report' as const,
    runId: randomUUID(),
    tenantId: owner.tenantId,
    command: {
      version: 1 as const,
      type: 'run.document-report' as const,
      requestId: randomUUID(),
      source: { ...source, module: reference },
    },
    sourceDigest: digest({ ...source, module: reference }),
    expiresAt: Date.now() + 60_000,
  };
  let calls = 0;
  class Host implements ModuleHost {
    permits() {
      return true;
    }
    async model() {
      calls++;
      return { status: 'ready' };
    }
    async read() {
      throw new Error('unavailable');
    }
  }
  const execute = (run: ReportModule['run'], reserved = true) =>
    new ReportRegistry([{ ...application, run }], new Host()).execute(input, async () => reserved);
  const fallback = { matched: true, evidence: 'ready' };
  const twice = await execute(async ({ model }) => {
    await model();
    await model().catch(() => {});
    return fallback;
  });
  assert(twice.status === 'module_refused');
  assert.equal(twice.reason, 'capability_denied');
  assert.equal(calls, 1);
  const unknown = await execute(async ({ model }) => {
    await model().catch(() => {});
    return fallback;
  }, false);
  assert(unknown.status === 'module_refused');
  assert.equal(unknown.reason, 'invocation_uncertain');
  assert.equal(calls, 1);
  const unavailable = await execute(async ({ read }) => {
    await read().catch(() => {});
    return fallback;
  });
  assert(unavailable.status === 'module_refused');
  assert.equal(unavailable.reason, 'invocation_uncertain');
  const timeoutManifest = { ...manifest, deadlineMs: 25 };
  const timeoutSource = { ...source, module: reportModuleReference(timeoutManifest) };
  let sends = 0;
  const slow = new ReportRegistry([{ ...application, manifest: timeoutManifest }], {
    permits: () => true,
    async read() {
      throw new Error('unexpected_read');
    },
    async model(_name, { signal }) {
      sends++;
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      );
    },
  });
  const timeout = await slow.execute(
    {
      ...input,
      command: { ...input.command, source: timeoutSource },
      sourceDigest: digest(timeoutSource),
    },
    async () => true,
  );
  assert.equal(sends, 1);
  assert(timeout.status === 'module_refused');
  assert.equal(timeout.reason, 'invocation_uncertain');
  const localFailure = await execute(async () => {
    throw new Error('validation_failed_before_dispatch');
  });
  assert(localFailure.status === 'module_refused');
  assert.equal(localFailure.reason, 'module_failed');
  for (const output of [
    {
      ...fallback,
      toJSON() {
        throw new Error('encoder_failed');
      },
    },
    { ...fallback, extra: undefined },
    { ...fallback, evidence: 'a'.repeat(8193) },
    { matched: 1 },
    { ...fallback, evidence: '\u0000' },
  ]) {
    const result = await execute(async () => output);
    assert(result.status === 'module_refused');
    assert.equal(result.reason, 'invalid_module_output');
  }
});

test('a pinned read-then-model module delivers the original bounded tool read through routing', async (t) => {
  const implementation = { ...manifest, modelReadContext: true as const, plannedModelUnits: 12 };
  const pinned = reportModuleReference(implementation);
  assert.notEqual(pinned.digest, reference.digest);
  assert.throws(() =>
    reportModuleReference({
      id: manifest.id,
      implementationSha256: manifest.implementationSha256,
      modelRoute: manifest.modelRoute,
      modelReadContext: true,
      deadlineMs: 3000,
    }),
  );
  const input = makeReportInput(owner, {
    version: 1,
    type: 'run.document-report',
    requestId: randomUUID(),
    source: { ...source, module: pinned },
  });
  const reservations: Array<[string, number | undefined]> = [];
  const calls: string[] = [];
  const tools = createLocalTools();
  t.after(() => tools.close());
  const registry = new ReportRegistry(
    [
      {
        ...application,
        manifest: implementation,
        async run({ read, model }) {
          const record = (await read()) as { status: string };
          assert.deepEqual(record, { status: 'ready' });
          record.status = 'changed by module';
          const candidate = z.strictObject({ status: z.string() }).parse(await model());
          return { matched: candidate.status === 'ready', evidence: candidate.status };
        },
      },
    ],
    {
      permits: (tenant, ref) => tenant === owner.tenantId && ref.digest === pinned.digest,
      async read(name, invocation) {
        calls.push(name);
        assert.equal(invocation.tenantId, owner.tenantId);
        const result = await tools.execute(
          {
            name: 'demo_lookup',
            input: { table: 'demo_items', filters: { id: 'demo-004' }, limit: 1 },
          },
          { privacy: { allowLocalProcessing: true, dataClass: 'synthetic' } },
        );
        assert.equal(result.status, 'ok');
        assert.equal(result.data.kind, 'demo-lookup');
        assert.equal(result.data.rows[0]?.id, 'demo-004');
        return { status: result.data.rows[0]?.status };
      },
      async model(name, invocation) {
        calls.push(name);
        assert.equal(invocation.tenantId, input.tenantId);
        assert.equal(
          invocation.operationKey,
          digest([moduleBinding(input).operationKey, 'model', name]),
        );
        assert.deepEqual(invocation.readResult, {
          capability: manifest.readCapability,
          operationKey: digest([
            moduleBinding(input).operationKey,
            'read',
            manifest.readCapability,
          ]),
          value: { status: 'ready' },
          digest: digest({ status: 'ready' }),
        });
        const content = JSON.stringify(invocation.readResult!.value);
        const profile = {
          protocol: 'mock',
          deployment: 'controlled-v1',
          models: ['mock-quality-v1'],
          capabilities: ['text', 'json', 'json-schema'],
          limits: {
            maxInputChars: 4096,
            maxOutputTokens: 256,
            maxImages: 0,
            maxImageBytes: 0,
            maxTools: 0,
            maxSchemaBytes: 4096,
          },
        };
        const route = {
          ...MOCK_CATALOG[0],
          backend: profile,
          capabilities: profile.capabilities,
          plannedAttemptUnits: 1,
        };
        const result = runRoutedTurn({
          input: {
            turnId: invocation.operationKey,
            messages: [{ role: 'user', content, dataClass: 'synthetic' }],
            responseSchema: {
              name: 'status',
              schema: {
                type: 'object',
                properties: { status: { type: 'string', maxLength: 32 } },
                required: ['status'],
                additionalProperties: false,
              },
            },
          },
          adapters: [
            {
              id: 'mock',
              profile,
              async *stream(request: { messages: Array<{ content: unknown }> }) {
                assert.equal(request.messages[0]?.content, '{"status":"ready"}');
                yield { type: 'text-delta', text: content };
                yield { type: 'finish' };
              },
            },
          ],
          catalog: [route],
          policy: { ...LOCAL_POLICY, maxAttempts: 1 },
          journal: new MemoryRoutingJournal(),
          signal: invocation.signal,
          plannedModelUnits: invocation.plannedModelUnits,
        });
        for await (const event of result) {
          if (event.type === 'completed' && event.result?.kind === 'structured')
            return event.result.value;
          if (event.type === 'failed') throw new Error(event.code);
        }
        throw new Error('missing_structured_output');
      },
    },
  );
  const result = await registry.execute(input, async (kind, units) => {
    reservations.push([kind, units]);
    return true;
  });
  assert.equal(result.status, 'module_completed');
  if (result.status === 'module_completed')
    assert.deepEqual(result.output, { matched: true, evidence: 'ready' });
  assert.deepEqual(calls, ['reference@1', 'extract@1']);
  assert.deepEqual(reservations, [
    ['read', undefined],
    ['model', 12],
  ]);
  // Durable reservation refusal on replay prevents a second read or model call.
  const replay = await registry.execute(input, async () => false);
  assert.equal(replay.status, 'module_refused');
  assert.deepEqual(calls, ['reference@1', 'extract@1']);
  const other = makeReportInput({ ...owner, tenantId: 'another' }, input.command);
  const denied = await registry.execute(other, async () => {
    throw new Error('unexpected reservation');
  });
  assert.equal(denied.status, 'module_refused');
  assert.deepEqual(calls, ['reference@1', 'extract@1']);
});

test('model read context requires an acknowledged valid read before reserving a model call', async () => {
  const implementation = { ...manifest, modelReadContext: true as const };
  const input = makeReportInput(owner, {
    version: 1,
    type: 'run.document-report',
    requestId: randomUUID(),
    source: { ...source, module: reportModuleReference(implementation) },
  });
  for (const [run, response, expected] of [
    [async ({ model }: Parameters<ReportModule['run']>[0]) => model(), { status: 'ready' }, []],
    [
      async ({ read, model }: Parameters<ReportModule['run']>[0]) => {
        await read();
        return model();
      },
      { status: 'x'.repeat(8193) },
      ['read'],
    ],
    [
      async ({ read, model }: Parameters<ReportModule['run']>[0]) => {
        await read();
        return model();
      },
      { status: undefined },
      ['read'],
    ],
  ] as const) {
    const reservations: string[] = [];
    const registry = new ReportRegistry([{ ...application, manifest: implementation, run }], {
      permits: () => true,
      async read() {
        return response;
      },
      async model() {
        assert.fail('model must not be invoked');
      },
    });
    const outcome = await registry.execute(input, async (kind) => {
      reservations.push(kind);
      return true;
    });
    assert.equal(outcome.status, 'module_refused');
    assert.deepEqual(reservations, expected);
  }
});

test('versioned context validates exact UTF-8 JSON bytes, binding and bounded aggregate', () => {
  const binding = { tenantId: owner.tenantId, runId: randomUUID(), sourceDigest: digest('source') };
  const access = { tenantId: owner.tenantId, policy: 'json@1', subject: reference };
  const raw = '{ "region": "北" }';
  const makeRef = (content: string, revision = 1): EvidenceRef => ({
    version: 1,
    sourceId: 'json-doc',
    revision,
    mediaType: 'application/json',
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
  });
  const ref = makeRef(raw);
  const catalog = {
    permits: () => true,
    resolve: () => ({ tenantId: owner.tenantId, reference: ref, content: raw }),
  };
  const context = resolveEvidence(catalog, access, binding, [ref]);
  assert.deepEqual(context.snapshots, [{ reference: ref, content: raw }]);
  assert.deepEqual(checkEvidenceContext(binding, [ref], context), context);
  assert.throws(
    () => checkEvidenceContext({ ...binding, runId: randomUUID() }, [ref], context),
    /evidence_binding_invalid/,
  );
  assert.throws(
    () => checkEvidenceContext(binding, undefined, context),
    /evidence_binding_invalid/,
  );
  assert.throws(() => checkEvidenceContext(binding, [ref], undefined), /evidence_binding_invalid/);
  const invalid = '{ not JSON }';
  const malformed = makeRef(invalid);
  assert.throws(
    () =>
      resolveEvidence(
        {
          ...catalog,
          resolve: () => ({ tenantId: owner.tenantId, reference: malformed, content: invalid }),
        },
        access,
        binding,
        [malformed],
      ),
    /report_evidence_denied/,
  );
  const normalized = '{"region":"北"}';
  assert.throws(
    () =>
      resolveEvidence(
        {
          ...catalog,
          resolve: () => ({ tenantId: owner.tenantId, reference: ref, content: normalized }),
        },
        access,
        binding,
        [ref],
      ),
    /report_evidence_denied/,
  );
  const multibyte = '"' + '北'.repeat(6000) + '"';
  const oversized = makeRef(multibyte);
  assert.throws(
    () =>
      resolveEvidence(
        {
          ...catalog,
          resolve: () => ({ tenantId: owner.tenantId, reference: oversized, content: multibyte }),
        },
        access,
        binding,
        [oversized],
      ),
    /report_evidence_denied/,
  );
});

test('citation locator verifies exact UTF-8 ranges, fields and immutable versions', () => {
  const content = 'Aé北Z';
  const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
  const reference: EvidenceRef = {
    version: 1,
    sourceId: 'utf8-example',
    revision: 3,
    mediaType: 'text/plain',
    sha256: sha(content),
  };
  const binding = { tenantId: owner.tenantId, runId: randomUUID(), sourceDigest: digest('source') };
  const access = {
    tenantId: owner.tenantId,
    subject: { id: 'citation-test@1', digest: digest('pin') },
    policy: 'evidence@1',
  };
  const context = resolveEvidence(
    { permits: () => true, resolve: () => ({ tenantId: owner.tenantId, reference, content }) },
    access,
    binding,
    [reference],
  );
  const output = { status: 'ready' };
  const citation = { field: 'status', reference, startByte: 1, endByte: 3, sha256: sha('é') };
  const second = { ...citation, startByte: 3, endByte: 6, sha256: sha('北') };
  assert.deepEqual(checkEvidenceCitations(context, output, ['status'], [citation, second]), [
    citation,
    second,
  ]);
  for (const invalid of [
    [],
    [citation, citation],
    [{ ...citation, field: 'other' }],
    [{ ...citation, reference: { ...reference, revision: 4 } }],
    [{ ...citation, startByte: 2 }],
    [{ ...citation, endByte: 4 }],
    [{ ...citation, endByte: 99 }],
    [{ ...citation, startByte: 3, endByte: 3 }],
    [{ ...citation, sha256: sha('wrong') }],
    Array.from({ length: 17 }, () => citation),
  ])
    assert.throws(() => checkEvidenceCitations(context, output, ['status'], invalid));
  assert.throws(() => checkEvidenceCitations(context, {}, ['status'], [citation]));
  assert.throws(() =>
    checkEvidenceCitations(
      context,
      { ...output, second: 'ready' },
      ['status', 'second'],
      [citation],
    ),
  );
  assert.throws(() => checkEvidenceCitations(undefined, output, ['status'], [citation]));
  assert.throws(() => reportModuleReference({ ...manifest, citedOutputFields: ['status'] }));
  assert.throws(() =>
    reportModuleReference({
      ...manifest,
      evidencePolicy: 'policy@1',
      citedOutputFields: ['status', 'status'],
    }),
  );
});
