import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { digest, type Principal } from '../../src/contracts';
import { makeReportInput, retiredReportInput } from '../../src/document-report';
import { ReportRegistry, reportModuleReference, type ReportModule } from '../../src/report-modules';
import type { Client } from '@temporalio/client';
import { z } from 'zod';
import { dispatcher } from '../src/dispatch';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { Store } from '../../src/store';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import { RunService } from '../src/service';

const sourceUrl = process.env.SCOPED_RESTORE_SOURCE_URL;
const targetUrl = process.env.SCOPED_RESTORE_TARGET_URL;
const reportPath = process.env.SCOPED_RESTORE_REPORT;
const runner: Principal = { tenantId: 'restore-north', actorId: 'originator', role: 'runner' };
const reviewer: Principal = { ...runner, actorId: 'reviewer', role: 'reviewer' };
const denied: Principal = { ...runner, actorId: 'withdrawn-reviewer', role: 'reviewer' };
const other: Principal = { ...runner, tenantId: 'restore-east' };
const peer: Principal = { ...runner, actorId: 'peer-runner' };
const otherReviewer: Principal = { ...other, role: 'reviewer' };
const mapping = {
  tenants: [
    { tenantId: runner.tenantId, role: 'north_api' },
    { tenantId: other.tenantId, role: 'east_api' },
  ],
  executorRole: 'execution_worker',
  authorityRole: 'identity_host',
};
const roles = [
  ...mapping.tenants.map((entry) => entry.role),
  mapping.executorRole,
  mapping.authorityRole,
];
async function logins(owner: Store, database: string) {
  const urls = new Map<string, string>();
  for (const role of roles) {
    const url = new URL(database);
    url.username = role;
    url.password = randomBytes(32).toString('hex');
    await owner.pool.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + url.password + "'");
    urls.set(role, url.href);
  }
  return urls;
}
async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
async function close(server: Server) {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((done) => server.close(() => done()));
}
function pgTool(binary: string, database: string, args: string[]) {
  const url = new URL(database);
  const bindir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  execFileSync(
    join(bindir, binary),
    [
      '-h',
      url.hostname,
      '-p',
      url.port,
      '-U',
      decodeURIComponent(url.username),
      '-d',
      url.pathname.slice(1),
      ...args,
    ],
    {
      env: {
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        LC_ALL: process.env.LC_ALL,
        PGPASSWORD: decodeURIComponent(url.password),
      },
      stdio: 'pipe',
      timeout: 60_000,
    },
  );
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test(
  'a logical backup restores scoped data, independent destination receipt and role bindings in another cluster',
  {
    skip: !sourceUrl || !targetUrl || !reportPath,
    timeout: 120_000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'restore-fixture-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const sourceOwner = new Store(sourceUrl!, 'scoped');
    const targetOwner = new Store(targetUrl!, 'scoped');
    t.after(async () => {
      await Promise.all([sourceOwner.close(), targetOwner.close()]);
    });
    await new RunService(sourceOwner).init();
    const firstFile = join(directory, 'source.sqlite');
    let sink = destination(firstFile, [runner.tenantId, other.tenantId]);
    let sinkOpen = true;
    const port = await listen(sink.server);
    t.after(async () => {
      if (sinkOpen) {
        sink.close();
        await close(sink.server);
      }
    });
    const origin = 'http://127.0.0.1:' + port;
    const expected = { address: '127.0.0.1:1', namespace: 'restore-fixture', destination: origin };
    await sourceOwner.bindExecutor(expected.address, expected.namespace, expected.destination);
    const sourceLogins = await logins(sourceOwner, sourceUrl!);
    await installScopedDatabaseBoundary(sourceOwner, mapping);
    // Shift target role OIDs without changing any named role or membership policy.
    await targetOwner.pool.query('CREATE ROLE disposable_oid_padding');
    const targetLogins = await logins(targetOwner, targetUrl!);
    const roleIds = async (store: Store) =>
      (
        await store.pool.query<{ oid: string }>('SELECT oid FROM pg_roles WHERE rolname=$1', [
          'north_api',
        ])
      ).rows[0]!.oid;
    assert.notEqual(await roleIds(sourceOwner), await roleIds(targetOwner));
    const sourceTenant = await openScopedDatabase(sourceLogins.get('north_api')!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    const sourceExecutor = await openScopedExecutor(
      sourceLogins.get(mapping.executorRole)!,
      expected,
    );
    const sourceAuthority = await openScopedDatabase(sourceLogins.get(mapping.authorityRole)!, {
      kind: 'authority',
    });
    t.after(async () => {
      await Promise.all([sourceTenant.close(), sourceExecutor.close(), sourceAuthority.close()]);
    });
    const service = new RunService(sourceTenant);
    const command = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'synthetic-update' as const,
      input: { value: 'restore approved value', scenario: 'normal' as const },
    };
    const admitted = await service.submit(runner, command);
    const run = await sourceExecutor.get(admitted.receipt.id);
    const worker = activities(sourceExecutor, origin);
    await worker.prepare(run.input);
    const review = {
      version: 1 as const,
      type: 'review.decide' as const,
      requestId: randomUUID(),
      proposalDigest: run.input.proposalDigest,
      decision: 'approve' as const,
    };
    const decision = await service.command(run.id, reviewer, review);
    await worker.decide(run.input, decision.receipt.commandId);
    const outcome = await worker.write(run.input);
    assert.equal(outcome.status, 'succeeded');
    await worker.transition(run.input, outcome.status, outcome);
    const snapshot = await service.snapshot(run.id, runner);
    assert.equal(snapshot.status, 'succeeded');
    assert.equal(await sourceAuthority.revokeRole(denied), true);
    // A distinct synthetic historical fixture already represented exclusively by
    // metadata before this backup. No live report is retired, replaced, or purged.
    const retiredManifest = {
      id: 'retired-fixture@1',
      implementationSha256: digest('synthetic retired fixture'),
      readCapability: 'retired-read@1',
      modelRoute: 'retired-model@1',
      deadlineMs: 1000,
    };
    const retiredModule = reportModuleReference(retiredManifest);
    const omittedText = 'synthetic historical report content never persisted in restore fixture';
    const retiredCommand = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'document-report' as const,
      input: { sourceId: 'retired-source', text: omittedText, module: retiredModule },
    };
    const historical = {
      ...makeReportInput(runner, {
        version: 1,
        type: 'run.document-report',
        requestId: retiredCommand.requestId,
        source: retiredCommand.input,
      }),
      expiresAt: Date.now() - 7_200_000,
    };
    const tombstone = retiredReportInput.parse({
      version: 1,
      kind: 'report-content-retired',
      runId: historical.runId,
      tenantId: runner.tenantId,
      requestId: retiredCommand.requestId,
      requestHash: digest(historical.command),
      owner: runner.actorId,
      sourceDigest: historical.sourceDigest,
      inputDigest: digest(historical),
      expiresAt: historical.expiresAt,
      retiredAt: Date.now() - 3_600_000,
      terminalStatus: 'succeeded',
      module: retiredModule,
    });
    const retiredId = historical.runId;
    await sourceOwner.pool.query(
      'INSERT INTO runtime_runs(id,tenant_id,request_id,input,request_hash,principal,status,current_digest,execution_kind,report_epoch,admitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10)',
      [
        retiredId,
        runner.tenantId,
        retiredCommand.requestId,
        tombstone,
        tombstone.requestHash,
        runner,
        'succeeded',
        tombstone.sourceDigest,
        'document-report',
        new Date(historical.expiresAt - 600_000),
      ],
    );
    await sourceOwner.pool.query('INSERT INTO shared_runs VALUES($1,$2,$3,$4)', [
      retiredId,
      'document-report',
      runner.actorId,
      digest(retiredCommand),
    ]);
    const retiredStart = 'start/' + retiredId;
    await sourceOwner.pool.query(
      "INSERT INTO runtime_outbox(id,kind,reference_id,dispatched,delivery_status) VALUES($1,'start',$2,true,'applied')",
      [retiredStart, retiredId],
    );
    for (const [key, type, at] of [
      ['admission', 'admitted', historical.expiresAt - 600_000],
      ['terminal', 'succeeded', historical.expiresAt - 300_000],
      ['retention', 'report_content_retired', tombstone.retiredAt],
    ] as const) {
      await sourceOwner.pool.query(
        'INSERT INTO runtime_events(run_id,source_key,type,occurred_at) VALUES($1,$2,$3,$4)',
        [retiredId, key, type, new Date(at)],
      );
      await sourceOwner.pool.query(
        'INSERT INTO runtime_audit(run_id,source_key,principal,action) VALUES($1,$2,$3,$4)',
        [retiredId, key, runner, type],
      );
    }
    async function metadataState(owner: Store) {
      return {
        run: (await owner.pool.query('SELECT * FROM runtime_runs WHERE id=$1', [retiredId])).rows,
        shared: (await owner.pool.query('SELECT * FROM shared_runs WHERE run_id=$1', [retiredId]))
          .rows,
        outbox: (await owner.pool.query('SELECT * FROM runtime_outbox WHERE id=$1', [retiredStart]))
          .rows,
        events: (
          await owner.pool.query('SELECT * FROM runtime_events WHERE run_id=$1 ORDER BY id', [
            retiredId,
          ])
        ).rows,
        audit: (
          await owner.pool.query('SELECT * FROM runtime_audit WHERE run_id=$1 ORDER BY id', [
            retiredId,
          ])
        ).rows,
        effects: (
          await owner.pool.query('SELECT * FROM runtime_effects WHERE run_id=$1', [retiredId])
        ).rows,
        proposals: (
          await owner.pool.query('SELECT * FROM runtime_proposals WHERE run_id=$1', [retiredId])
        ).rows,
        decisions: (
          await owner.pool.query('SELECT * FROM runtime_decisions WHERE run_id=$1', [retiredId])
        ).rows,
        cancellations: (
          await owner.pool.query('SELECT * FROM runtime_cancellations WHERE run_id=$1', [retiredId])
        ).rows,
      };
    }
    // The same synthetic credentials authorize the source and restored API.
    // Only their digests enter the trusted host registry, never the backup data.
    const principals = [runner, reviewer, peer, other, otherReviewer, denied];
    const tokens = new Map(
      principals.map((principal) => [principal, randomBytes(32).toString('base64url')]),
    );
    const auth = createBearerAuth(
      JSON.stringify(
        principals.map((principal) => ({
          ...principal,
          tokenSha256: createHash('sha256').update(tokens.get(principal)!).digest('hex'),
          expiresAt: Date.now() + 240_000,
        })),
      ),
    );
    const retiredPath = '/v1/runs/' + retiredId;
    async function request(
      apiPort: number,
      principal: Principal | undefined,
      path: string,
      status: number,
      options: { body?: unknown; lastEventId?: string } = {},
    ) {
      const response = await fetch('http://127.0.0.1:' + apiPort + path, {
        ...(options.body !== undefined
          ? { method: 'POST', body: JSON.stringify(options.body) }
          : {}),
        headers: {
          ...(principal ? { authorization: 'Bearer ' + tokens.get(principal)! } : {}),
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.lastEventId !== undefined ? { 'last-event-id': options.lastEventId } : {}),
        },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      assert.equal(response.status, status, path);
      return response;
    }
    async function verifyMetadataApi(apiPort: number) {
      const json = async (...args: Parameters<typeof request>) => (await request(...args)).json();
      const receipt = await json(apiPort, runner, '/v1/runs', 200, { body: retiredCommand });
      assert.deepEqual(receipt, {
        version: 1,
        id: retiredId,
        definition: 'document-report@1',
        module: retiredModule,
        links: {
          self: retiredPath,
          events: retiredPath + '/events',
          commands: retiredPath + '/commands',
        },
      });
      assert.deepEqual(
        await json(apiPort, runner, '/v1/chat/commands', 200, { body: retiredCommand }),
        receipt,
      );
      const snapshot = await json(apiPort, runner, retiredPath, 200);
      assert.deepEqual(snapshot, {
        version: 1,
        id: retiredId,
        definition: 'document-report@1',
        status: 'succeeded',
        terminal: true,
        contentRetired: true,
        module: retiredModule,
        expiresAt: historical.expiresAt,
      });
      assert.deepEqual(await json(apiPort, reviewer, retiredPath, 200), snapshot);
      for (const principal of [runner, reviewer]) {
        const list = await json(apiPort, principal, '/v1/runs', 200);
        assert.equal(
          list.runs.find((entry: { id: string }) => entry.id === retiredId)?.contentRetired,
          true,
        );
      }
      const full = await (await request(apiPort, runner, retiredPath + '/events', 200)).text();
      const frames = full.trimEnd().split(/\r?\n\r?\n/);
      assert.equal(frames.length, 3);
      const ids = frames.map((frame) => {
        const found = /^id: (\d+)$/m.exec(frame);
        assert(found);
        return found[1]!;
      });
      const types = frames.map((frame) => {
        const found = /^data: (.+)$/m.exec(frame);
        assert(found);
        return JSON.parse(found[1]!).type;
      });
      assert.deepEqual(types, ['admitted', 'succeeded', 'report_content_retired']);
      assert(!full.includes(omittedText));
      const resumed = await (
        await request(apiPort, reviewer, retiredPath + '/events?after=' + ids[0], 200)
      ).text();
      assert.deepEqual(resumed.trimEnd().split(/\r?\n\r?\n/), frames.slice(1));
      assert.equal(
        await (
          await request(apiPort, runner, retiredPath + '/events', 200, { lastEventId: ids[0]! })
        ).text(),
        resumed,
      );
      await json(apiPort, runner, '/v1/runs', 409, {
        body: { ...retiredCommand, input: { ...retiredCommand.input, text: 'changed' } },
      });
      await json(apiPort, peer, '/v1/runs', 409, { body: retiredCommand });
      await json(apiPort, reviewer, '/v1/runs', 403, { body: retiredCommand });
      for (const principal of [peer, other, otherReviewer, denied]) {
        const status = principal === denied ? 403 : 404;
        await json(apiPort, principal, retiredPath, status);
        await json(apiPort, principal, retiredPath + '/events', status);
      }
      await json(apiPort, undefined, retiredPath, 401);
      await json(apiPort, runner, retiredPath + '/commands', 409, {
        body: {
          version: 1,
          type: 'run.cancel',
          requestId: randomUUID(),
          expectedDigest: historical.sourceDigest,
        },
      });
      return { receipt, snapshot, full, resumed, ids };
    }
    const sourceOther = await openScopedDatabase(sourceLogins.get('east_api')!, {
      kind: 'tenant',
      tenantId: other.tenantId,
    });
    t.after(() => sourceOther.close());
    const sourceApi = createRunApi(
      new Map([
        [runner.tenantId, service],
        [other.tenantId, new RunService(sourceOther)],
      ]),
      { auth, deliveryRuntime: 'controlled' },
    );
    t.after(() => close(sourceApi));
    const beforeApi = await verifyMetadataApi(await listen(sourceApi));
    await close(sourceApi);
    const beforeState = await metadataState(sourceOwner);
    assert.equal(beforeState.run.length, 1);
    assert.deepEqual(beforeState.run[0]!.input, tombstone);
    assert.equal(beforeState.run[0]!.result, null);
    assert.equal(beforeState.outbox.length, 1);
    assert.equal(beforeState.outbox[0]!.delivery_status, 'applied');
    assert.equal(beforeState.outbox[0]!.dispatched, true);
    assert.deepEqual(
      [
        beforeState.effects,
        beforeState.proposals,
        beforeState.decisions,
        beforeState.cancellations,
      ],
      [[], [], [], []],
    );
    assert(!JSON.stringify(beforeState).includes(omittedText));
    const stats = async () =>
      await (
        await fetch(origin + '/stats/' + runner.tenantId + '/' + run.input.operationId)
      ).json();
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });
    const archive = join(directory, 'database.dump');
    pgTool('pg_dump', sourceUrl!, ['--format=custom', '--file', archive]);
    sink.close();
    await close(sink.server);
    sinkOpen = false;
    const backupFile = join(directory, 'backup.sqlite');
    const secondFile = join(directory, 'restored.sqlite');
    await copyFile(firstFile, backupFile);
    await copyFile(backupFile, secondFile);
    pgTool('pg_restore', targetUrl!, ['--no-owner', '--exit-on-error', archive]);
    sink = destination(secondFile, [runner.tenantId, other.tenantId]);
    sinkOpen = true;
    assert.equal(await listen(sink.server, port), port);
    const independentlyRestored = await fetch(
      origin + '/effects/' + runner.tenantId + '/' + run.input.operationId,
    );
    assert.equal(independentlyRestored.status, 200);
    assert.deepEqual(await independentlyRestored.json(), outcome.receipt);
    const restoredTenant = await openScopedDatabase(targetLogins.get('north_api')!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    t.after(() => restoredTenant.close());
    const restoredOther = await openScopedDatabase(targetLogins.get('east_api')!, {
      kind: 'tenant',
      tenantId: other.tenantId,
    });
    t.after(() => restoredOther.close());
    const restoredExecutor = await openScopedExecutor(
      targetLogins.get(mapping.executorRole)!,
      expected,
    );
    t.after(() => restoredExecutor.close());
    const restored = new RunService(restoredTenant);
    assert.deepEqual(await restored.snapshot(run.id, runner), snapshot);
    assert.deepEqual(await restored.submit(runner, command), {
      created: false,
      receipt: admitted.receipt,
    });
    assert.deepEqual(await restored.command(run.id, reviewer, review), {
      created: false,
      receipt: decision.receipt,
    });
    await assert.rejects(restoredTenant.requireActiveRole(denied), { status: 403 });
    await assert.rejects(new RunService(restoredOther).snapshot(run.id, other), { status: 404 });
    assert.equal((await restoredTenant.pool.query('SELECT * FROM runtime_runs')).rowCount, 0);
    const restoredWorker = activities(restoredExecutor, origin);
    assert.deepEqual(await restoredWorker.write(run.input), outcome);
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });
    // Authenticate at the restored service with a matching descriptor present,
    // but ensure even the descriptor's authorization/capabilities are not run.
    let moduleCalls = 0,
      schedulerCalls = 0;
    const unexpected = () => {
      moduleCalls++;
      throw new Error('retired_module_reexecution');
    };
    const module: ReportModule = {
      manifest: retiredManifest,
      input: z.strictObject({ sourceId: z.string(), text: z.string() }),
      output: z.strictObject({ verified: z.boolean() }),
      async run() {
        return unexpected();
      },
    };
    const registry = new ReportRegistry([module], {
      permits: unexpected,
      read: async () => unexpected(),
      model: async () => unexpected(),
    });
    const restoredHistoricalService = new RunService(restoredTenant, registry);
    const restoredApi = createRunApi(
      new Map([
        [runner.tenantId, restoredHistoricalService],
        [other.tenantId, new RunService(restoredOther, registry)],
      ]),
      { auth, deliveryRuntime: 'controlled' },
    );
    t.after(() => close(restoredApi));
    const restoredPort = await listen(restoredApi);
    assert.deepEqual(await verifyMetadataApi(restoredPort), beforeApi);
    assert.deepEqual(await metadataState(targetOwner), beforeState);
    const retiredWorker = activities(restoredExecutor, origin, undefined, registry);
    // Exercise stale native delivery and the real dispatcher against persisted
    // state. A completed report carries no eligible start, no module invocation,
    // and no effect/approval to allocate. Any scheduler call would fail this test.
    await retiredWorker.documentReport(retiredId, historical.sourceDigest);
    await retiredWorker.documentReport(retiredId, historical.sourceDigest);
    await assert.rejects(
      retiredWorker.documentReport(retiredId, '0'.repeat(64)),
      /report_binding_invalid/,
    );
    await assert.rejects(restoredExecutor.getReport(retiredId), { status: 410 });
    await assert.rejects(
      restoredExecutor.reserveReportCapability(historical, 1, 'read'),
      /stale_module_attempt/,
    );
    assert.deepEqual(
      await restoredExecutor.outboxEvidence({
        id: retiredStart,
        kind: 'start',
        reference_id: retiredId,
        attempts: 1,
      }),
      { status: 'applied' },
    );
    const noScheduler = {
      withDeadline: (_d: number, f: () => Promise<unknown>) => f(),
      withAbortSignal: (_s: AbortSignal, f: () => Promise<unknown>) => f(),
      workflow: {
        start: async () => {
          schedulerCalls++;
          throw new Error('unexpected_start');
        },
        getHandle: () => {
          schedulerCalls++;
          throw new Error('unexpected_handle');
        },
      },
    } as unknown as Client;
    const flush = dispatcher(new RunService(restoredExecutor, registry), noScheduler);
    await flush();
    await flush();
    assert.deepEqual(await verifyMetadataApi(restoredPort), beforeApi);
    assert.deepEqual(await metadataState(targetOwner), beforeState);
    assert.equal(moduleCalls, 0);
    assert.equal(schedulerCalls, 0);
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });
    const events = await restoredExecutor.db.query(
      'SELECT type,source_key FROM runtime_events WHERE run_id=$1 ORDER BY id',
      [run.id],
    );
    assert(events.rows.some((entry) => entry.type === 'succeeded'));
    await writeFile(
      reportPath!,
      JSON.stringify(
        {
          version: 1,
          scope: 'synthetic-postgresql-logical-and-fixture-destination-restore',
          passed: true,
          backupSha256: sha(await readFile(archive)),
          destinationSha256: sha(await readFile(backupFile)),
          independentRoleIds: true,
          restoredEvents: events.rowCount,
          effectCount: 1,
          dispatchCount: 1,
          repeatedAdmission: true,
          repeatedReview: true,
          independentReceiptVerified: true,
          tenantDenial: true,
          revocationRestored: true,
          temporalHistoryRestored: false,
          retiredReport: {
            scope: 'backup-taken-after-synthetic-historical-metadata-already-exists',
            beforeAfterReceiptDigest: digest(beforeApi.receipt),
            terminalContentRetired: true,
            ownerReviewerAuthenticated: true,
            peerCrossScopeAndRevocationDenied: true,
            exactCursorReplay: true,
            events: beforeApi.ids.length,
            stateUnchanged: true,
            moduleCalls,
            schedulerCalls,
            effects: 0,
            staleBackupAntiResurrectionVerified: false,
            physicalRetentionVerified: false,
          },
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
  },
);
