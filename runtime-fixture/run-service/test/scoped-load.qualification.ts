import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import type { Server } from 'node:http';
import { test } from 'node:test';
import type { Client } from '@temporalio/client';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import { workflowId, type WorkflowInput } from '../../src/contracts';
import { Store } from '../../src/store';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';
import { dispatcher } from '../src/dispatch';
import { RunService } from '../src/service';
import type { ScopedRunSnapshot, RunReceipt, ReportReceipt } from '../client.mjs';

const parallelReady = 50;
const batches = 20;
const tenants = Array.from({ length: 10 }, (_, i) => `load-${i}`);
const database = process.env.SCOPED_LOAD_DATABASE_URL;
const reportPath = process.env.SCOPED_LOAD_REPORT;
const accessMode = process.env.SCOPED_LOAD_ACCESS ?? 'reference';
const workload = process.env.SCOPED_LOAD_WORKLOAD ?? 'mixed';

function credential(tenantId: string, role: 'runner' | 'reviewer') {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    entry: {
      tenantId,
      role,
      actorId: `${role}-${tenantId}`,
      expiresAt: Date.now() + 15 * 60_000,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
    },
  };
}
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
function summarize(samples: number[], limit: number, target: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  const good = sorted.filter((value) => value <= limit).length;
  return {
    good,
    total: sorted.length,
    limitMs: limit,
    target,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    maxMs: sorted.at(-1),
    meetsObservedTarget: sorted.length > 0 && good / sorted.length >= target,
  };
}

test(
  'controlled-scheduler load records bounded admission, dispatch, review, completion and cursor results',
  { skip: !database || !reportPath, timeout: 600_000 },
  async (t) => {
    assert(['reference', 'tenant-map'].includes(accessMode));
    assert(['mixed', 'reviewed'].includes(workload));
    const owner = new Store(database!, 'scoped');
    t.after(() => owner.close());
    const reference = new RunService(owner);
    await reference.init();
    const directory = await mkdtemp(join(tmpdir(), 'scoped-load-destination-'));
    const destinationPath = join(directory, 'destination.sqlite');
    const target = destination(destinationPath, tenants);
    const targetUrl = await listen(target.server);
    t.after(async () => {
      target.close();
      await close(target.server);
      await rm(directory, { recursive: true, force: true });
    });
    let store = owner;
    let tenantServices: RunService | Map<string, RunService> = reference;
    if (accessMode === 'tenant-map') {
      // Provision only inside the disposable cluster created by this verifier.
      const expected = {
        address: '127.0.0.1:1',
        namespace: 'controlled-load',
        destination: targetUrl,
      };
      await owner.bindExecutor(expected.address, expected.namespace, expected.destination);
      const mappings = tenants.map((tenantId, index) => ({
        tenantId,
        role: `load_tenant_${index}`,
      }));
      const roles = [...mappings.map((item) => item.role), 'load_executor', 'load_authority'];
      const urls = new Map<string, string>();
      for (const role of roles) {
        const connection = new URL(database!);
        connection.username = role;
        connection.password = randomBytes(32).toString('hex');
        await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${connection.password}'`);
        urls.set(role, connection.href);
      }
      await installScopedDatabaseBoundary(owner, {
        tenants: mappings,
        executorRole: 'load_executor',
        authorityRole: 'load_authority',
      });
      const services = new Map<string, RunService>();
      for (const { tenantId, role } of mappings) {
        const tenantStore = await openScopedDatabase(urls.get(role)!, { kind: 'tenant', tenantId });
        t.after(() => tenantStore.close());
        services.set(tenantId, new RunService(tenantStore));
      }
      const executor = await openScopedExecutor(urls.get('load_executor')!, expected);
      t.after(() => executor.close());
      store = executor;
      tenantServices = services;
    }
    const service = new RunService(store);
    const activity = activities(store, targetUrl);
    const credentials = tenants.map((tenant) => ({
      runner: credential(tenant, 'runner'),
      reviewer: credential(tenant, 'reviewer'),
    }));
    const auth = createBearerAuth(
      JSON.stringify(credentials.flatMap((pair) => [pair.runner.entry, pair.reviewer.entry])),
    );
    const api = createRunApi(tenantServices, { auth, deliveryRuntime: 'controlled' });
    const url = await listen(api);
    t.after(() => close(api));
    const timing = {
      admission: [] as number[],
      dispatch: [] as number[],
      segment: [] as number[],
      review: [] as number[],
      visible: [] as number[],
    };
    const tenantPools = (
      tenantServices instanceof Map ? [...tenantServices.values()] : [tenantServices]
    ).map((entry) => entry.store.pool);
    const poolState = () => ({
      connections: tenantPools.reduce((sum, pool) => sum + pool.totalCount, 0),
      idle: tenantPools.reduce((sum, pool) => sum + pool.idleCount, 0),
      waiting: tenantPools.reduce((sum, pool) => sum + pool.waitingCount, 0),
    });
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
    function observeBatch(samples: number[], batch: number) {
      const offset = samples.length;
      const started = performance.now();
      const startCpu = process.cpuUsage();
      const startLoop = performance.eventLoopUtilization();
      const poolsBefore = poolState();
      eventLoopDelay.reset();
      eventLoopDelay.enable();
      return () => {
        eventLoopDelay.disable();
        const cpu = process.cpuUsage(startCpu);
        return {
          batch,
          sample: summarize(samples.slice(offset), 1000, 0.999),
          elapsedMs: performance.now() - started,
          cpuMs: (cpu.user + cpu.system) / 1000,
          eventLoopUtilization: performance.eventLoopUtilization(startLoop).utilization,
          eventLoopDelayP95Ms: eventLoopDelay.count ? eventLoopDelay.percentile(95) / 1e6 : null,
          eventLoopDelayMaxMs: eventLoopDelay.count ? eventLoopDelay.max / 1e6 : null,
          poolsBefore,
          poolsAfter: poolState(),
        };
      };
    }
    type BatchDiagnostic = ReturnType<ReturnType<typeof observeBatch>>;
    const admissionBatches: BatchDiagnostic[] = [];
    const reviewBatches: Array<
      BatchDiagnostic & { snapshotReads: { total: number; p95Ms?: number; maxMs?: number } }
    > = [];
    const admitted = new Map<string, number>();
    const reviews = new Map<string, number>();
    const completed = new Map<string, number>();
    const current = new Map<string, WorkflowInput>();
    const started = new Set<string>();
    const measured = {
      runs: 0,
      reviewed: 0,
      reports: 0,
      replay: 0,
      effects: 0,
      dispatches: 0,
      duplicateOperations: 0,
    };
    let pass = false;
    async function request<T>(
      path: string,
      token: string,
      command?: object,
      expected = 200,
    ): Promise<T> {
      const response = await fetch(url + path, {
        method: command ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          ...(command ? { 'content-type': 'application/json' } : {}),
        },
        ...(command ? { body: JSON.stringify(command) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, expected, `${path} returned ${response.status}`);
      return (await response.json()) as T;
    }
    const temporal = {
      withDeadline: (_: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(
          name: string,
          options: { workflowId: string; args: [WorkflowInput] | [string, string] },
        ) {
          const start = performance.now();
          assert(!started.has(options.workflowId), 'duplicate logical start');
          started.add(options.workflowId);
          if (name === 'documentReport') {
            const [id, digest] = options.args as [string, string];
            timing.dispatch.push(start - admitted.get(id)!);
            await activity.documentReport(id, digest);
            completed.set(id, performance.now());
            timing.segment.push(completed.get(id)! - start);
          } else {
            assert.equal(name, 'reviewedUpdate');
            const [input] = options.args as [WorkflowInput];
            assert.equal(options.workflowId, workflowId(input));
            current.set(options.workflowId, input);
            timing.dispatch.push(start - admitted.get(input.runId)!);
            await activity.prepare(input);
            timing.segment.push(performance.now() - start);
          }
        },
        getHandle(id: string) {
          const input = current.get(id);
          assert(input);
          return {
            async executeUpdate(name: string, options: { args: [string]; updateId: string }) {
              assert.equal(name, 'reviewDecision');
              assert.equal(options.updateId, options.args[0]);
              const start = performance.now();
              const approved = await activity.decide(input, options.args[0]);
              assert.equal(approved, 'approve');
              const result = await activity.write(input);
              assert.equal(result.status, 'succeeded');
              await activity.transition(input, result.status, result);
              completed.set(input.runId, performance.now());
              timing.segment.push(completed.get(input.runId)! - reviews.get(input.runId)!);
              assert(completed.get(input.runId)! >= start);
              return approved;
            },
          };
        },
      },
    } as unknown as Client;
    const dispatch = dispatcher(service, temporal);
    try {
      for (let batch = 0; batch < batches; batch++) {
        // Every batch releases 50 concurrent ready HTTP admissions across ten tenants.
        const finishAdmission = observeBatch(timing.admission, batch + 1);
        const runs = await Promise.all(
          Array.from({ length: parallelReady }, async (_, index) => {
            const tenantIndex = index % tenants.length;
            const pair = credentials[tenantIndex]!;
            const report = workload === 'mixed' && (batch + index) % 2 === 0;
            const command = report
              ? {
                  version: 1,
                  requestId: randomUUID(),
                  workflow: 'document-report',
                  input: {
                    sourceId: `load-${batch}-${index}`,
                    text: 'Record: record-001\nObserved value: synthetic original',
                  },
                }
              : {
                  version: 1,
                  requestId: randomUUID(),
                  workflow: 'synthetic-update',
                  input: { value: `value-${batch}-${index}`, scenario: 'normal' },
                };
            const start = performance.now();
            const receipt = await request<RunReceipt | ReportReceipt>(
              '/v1/runs',
              pair.runner.token,
              command,
              202,
            );
            timing.admission.push(performance.now() - start);
            admitted.set(receipt.id, performance.now());
            return { receipt, pair, report };
          }),
        ).finally(() => admissionBatches.push(finishAdmission()));
        // The real dispatcher performs fair persisted delivery; the fake client
        // invokes the same native activities without claiming Temporal qualification.
        for (let i = 0; i < 3; i++) await dispatch();
        const snapshotReads: number[] = [];
        const finishReview = observeBatch(timing.review, batch + 1);
        await Promise.all(
          runs
            .filter((item) => !item.report)
            .map(async ({ receipt, pair }) => {
              const snapshotStart = performance.now();
              const snapshot = await request<ScopedRunSnapshot>(
                `/v1/runs/${receipt.id}`,
                pair.reviewer.token,
              );
              snapshotReads.push(performance.now() - snapshotStart);
              assert(snapshot.review);
              assert.equal(snapshot.status, 'awaiting_review');
              const command = {
                version: 1,
                type: 'review.decide',
                requestId: randomUUID(),
                proposalDigest: snapshot.review.proposalDigest,
                decision: 'approve',
              };
              const start = performance.now();
              await request(`/v1/runs/${receipt.id}/commands`, pair.reviewer.token, command, 202);
              timing.review.push(performance.now() - start);
              reviews.set(receipt.id, performance.now());
            }),
        ).finally(() => {
          const snapshotMetrics = summarize(snapshotReads, Infinity, 1);
          reviewBatches.push({
            ...finishReview(),
            snapshotReads: {
              total: snapshotMetrics.total,
              ...(snapshotMetrics.p95Ms === undefined ? {} : { p95Ms: snapshotMetrics.p95Ms }),
              ...(snapshotMetrics.maxMs === undefined ? {} : { maxMs: snapshotMetrics.maxMs }),
            },
          });
        });
        // Each dispatch pass delivers at most 20 commands. The reviewed-only
        // workload admits 50 reviews in a batch and therefore needs three passes.
        for (let i = 0; i < (workload === 'reviewed' ? 3 : 2); i++) await dispatch();
        await Promise.all(
          runs.map(async ({ receipt, pair, report }) => {
            const snapshot = await request<ScopedRunSnapshot>(
              `/v1/runs/${receipt.id}`,
              pair.runner.token,
            );
            assert(snapshot.terminal);
            assert.equal(snapshot.status, 'succeeded');
            assert.equal(snapshot.outcome?.kind, report ? 'document-report' : 'effect-receipt');
            timing.visible.push(performance.now() - completed.get(receipt.id)!);
            measured.runs++;
            if (report) measured.reports++;
            else measured.reviewed++;
          }),
        );
        // Reconnect every run, in groups below the server's concurrent stream cap.
        for (let offset = 0; offset < runs.length; offset += 10)
          await Promise.all(
            runs.slice(offset, offset + 10).map(async ({ receipt, pair }) => {
              const response = await fetch(`${url}/v1/runs/${receipt.id}/events`, {
                headers: { authorization: `Bearer ${pair.runner.token}` },
                signal: AbortSignal.timeout(5000),
              });
              assert.equal(response.status, 200);
              const events = await response.text();
              assert(events.includes('"type":"succeeded"'));
              measured.replay++;
            }),
          );
      }
      const db = new DatabaseSync(destinationPath, { readOnly: true });
      try {
        measured.effects = Number(db.prepare('SELECT count(*) AS count FROM writes').get()!.count);
        measured.dispatches = Number(
          db.prepare('SELECT count(*) AS count FROM dispatches').get()!.count,
        );
        measured.duplicateOperations = Number(
          db
            .prepare(
              'SELECT count(*) AS count FROM (SELECT tenant,operation FROM writes GROUP BY tenant,operation HAVING count(*)<>1)',
            )
            .get()!.count,
        );
      } finally {
        db.close();
      }
      assert.equal(measured.runs, parallelReady * batches);
      assert.equal(measured.reviewed, workload === 'reviewed' ? measured.runs : measured.runs / 2);
      assert.deepEqual(
        [measured.effects, measured.dispatches, measured.duplicateOperations],
        [measured.reviewed, measured.reviewed, 0],
      );
      assert.equal(measured.replay, measured.runs);
      assert.equal(started.size, measured.runs);
      assert.equal(timing.visible.length, measured.runs);
      assert.equal(timing.admission.length, measured.runs);
      assert.equal(admissionBatches.length, batches);
      assert(admissionBatches.every((batch) => batch.sample.total === parallelReady));
      assert.equal(reviewBatches.length, batches);
      const reviewsPerBatch = workload === 'reviewed' ? parallelReady : parallelReady / 2;
      assert(
        reviewBatches.every(
          (batch) =>
            batch.sample.total === reviewsPerBatch && batch.snapshotReads.total === reviewsPerBatch,
        ),
      );
      assert.equal(timing.dispatch.length, measured.runs);
      assert.equal(timing.segment.length, measured.runs + measured.reviewed);
      assert.equal(timing.review.length, measured.reviewed);
      for (const metric of [
        summarize(timing.admission, 1000, 0.999),
        summarize(timing.dispatch, 5000, 0.99),
        summarize(timing.segment, 120000, 0.995),
        summarize(timing.review, 1000, 0.999),
        summarize(timing.visible, 5000, 0.95),
      ]) {
        assert(
          metric.meetsObservedTarget,
          'controlled load timing target failed: ' + JSON.stringify(metric),
        );
      }
      pass = true;
    } finally {
      const results = {
        version: 1,
        scope: 'controlled-scheduler-postgres-http-load',
        databaseAccess: accessMode,
        workload,
        pass,
        parallelReady,
        batches,
        measured,
        admission: summarize(timing.admission, 1000, 0.999),
        admissionBatches,
        dispatch: summarize(timing.dispatch, 5000, 0.99),
        activeSegment: summarize(timing.segment, 120000, 0.995),
        reviewCommit: summarize(timing.review, 1000, 0.999),
        reviewBatches,
        visibleOutput: summarize(timing.visible, 5000, 0.95),
        limits: [
          'Synthetic inputs and destination',
          'Controlled scheduler; no real Temporal worker or collector',
          'Review denominator is the reviewed subset',
          'Visible latency measures terminal snapshot fetch after completion, not SSE delivery latency',
          'Per-batch admission and review CPU/event loop/pool measurements are diagnostic correlations, not a latency attribution',
          'Review batch wall time includes snapshot reads; review commit samples time only the complete HTTP POST',
        ],
      };
      await writeFile(reportPath!, JSON.stringify(results, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
    }
  },
);
