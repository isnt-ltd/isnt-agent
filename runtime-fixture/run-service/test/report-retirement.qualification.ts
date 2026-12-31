import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ReportRegistry, reportModuleReference } from '../../src/report-modules';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, open, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import {
  Store,
  scopedDatabaseOptions,
  reportRetirementJournalBindingName,
  scopedProductionPolicyName,
  type ScopedProductionPolicy,
} from '../../src/store';
import {
  PostgresRetirementJournal,
  provisionPostgresRetirementJournal,
} from '../../src/retirement-journal-postgres';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import { type Principal, digest } from '../../src/contracts';
import {
  bindRetirementJournal,
  bindProductionPolicy,
  retirementAnchor,
  retireReport,
  retireReportBatch,
  runReportRetirementSchedule,
  type RetirementScheduleObservation,
  reconcileRetirementJournal,
  type RetirementJournal,
  type FrozenRetirementJournal,
  type RetirementSnapshot,
  type RetirementAnchor,
  type RetirementRecord,
} from '../../src/report-retirement';
import { RunService } from '../src/service';

const sourceUrl = process.env.SCOPED_RESTORE_SOURCE_URL,
  targetUrl = process.env.SCOPED_RESTORE_TARGET_URL,
  journalUrl = process.env.SCOPED_RESTORE_JOURNAL_URL;
const runner: Principal = { tenantId: 'retirement-north', actorId: 'report-owner', role: 'runner' };
const reviewer: Principal = { ...runner, actorId: 'report-reviewer', role: 'reviewer' };
const other: Principal = { ...runner, tenantId: 'retirement-south' };
const mapping = {
  tenants: [
    { tenantId: runner.tenantId, role: 'north_api' },
    { tenantId: other.tenantId, role: 'south_api' },
  ],
  executorRole: 'worker_login',
  authorityRole: 'identity_login',
};
const roles = [...mapping.tenants.map((x) => x.role), mapping.executorRole, mapping.authorityRole];
async function logins(owner: Store, url: string) {
  const entries = new Map<string, string>();
  for (const role of roles) {
    const login = new URL(url);
    login.username = role;
    login.password = randomBytes(32).toString('hex');
    await owner.pool.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + login.password + "'");
    entries.set(role, login.href);
  }
  return entries;
}
function pgTool(binary: string, database: string, args: string[]) {
  const url = new URL(database),
    bindir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  execFileSync(
    join(bindir, binary),
    [
      '-h',
      '127.0.0.1',
      '-p',
      url.port,
      '-U',
      decodeURIComponent(url.username),
      '-d',
      url.pathname.slice(1),
      ...args,
    ],
    {
      env: { PATH: process.env.PATH, PGPASSWORD: decodeURIComponent(url.password) },
      stdio: 'pipe',
      timeout: 60000,
    },
  );
}
class FileJournal implements RetirementJournal {
  failAck = false;
  ignoreAppend = false;
  private frozen = false;
  constructor(
    readonly directory: string,
    readonly path: string,
  ) {}
  async readLatest(): Promise<RetirementSnapshot> {
    return JSON.parse(await readFile(this.path, 'utf8'));
  }
  async durable(snapshot: RetirementSnapshot) {
    const temporary = this.path + '.new';
    const fd = await open(temporary, 'wx', 0o600);
    try {
      await fd.writeFile(JSON.stringify(snapshot));
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(temporary, this.path);
    const parent = await open(this.directory, 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }
  async append(expected: RetirementAnchor, record: RetirementRecord) {
    if (this.frozen) throw new Error('journal_writers_frozen');
    const existing = await this.readLatest();
    assert.deepEqual(retirementAnchor(existing), expected);
    if (this.ignoreAppend) return;
    await this.durable({ ...existing, records: [...existing.records, record] });
    if (this.failAck) {
      this.failAck = false;
      throw Error('injected_ack_loss');
    }
  }
  async freeze(expected: RetirementAnchor) {
    assert(!this.frozen);
    assert.deepEqual(retirementAnchor(await this.readLatest()), expected);
    this.frozen = true;
    let active = true;
    const lease: FrozenRetirementJournal = {
      readLatest: () => this.readLatest(),
      assertFrozen: async (anchor) => {
        if (!active || !this.frozen) throw Error('journal_freeze_required');
        assert.deepEqual(retirementAnchor(await this.readLatest()), anchor);
      },
    };
    return {
      lease,
      release: () => {
        active = false;
        this.frozen = false;
      },
    };
  }
}
// Faults are applied at the actual independent journal adapter's acknowledgment
// boundary; deliberately malformed restore controls still use the test file journal.
class JournalFaults implements RetirementJournal {
  failAck = false;
  ignoreAppend = false;
  private readonly leases = new Set<() => Promise<void>>();
  constructor(private readonly backend: PostgresRetirementJournal) {}

  readLatest() {
    return this.backend.readLatest();
  }
  async freeze(expected: RetirementAnchor) {
    const { lease, release } = await this.backend.freeze(expected);
    const done = async () => {
      try {
        await release();
      } finally {
        this.leases.delete(done);
      }
    };
    this.leases.add(done);
    return { lease, release: done };
  }
  async releaseAll() {
    const outcomes = await Promise.allSettled([...this.leases].map((release) => release()));
    const failures = outcomes.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'journal_fixture_release_failed');
  }
  async append(expected: RetirementAnchor, record: RetirementRecord) {
    if (this.ignoreAppend) return;
    await this.backend.append(expected, record);
    if (this.failAck) {
      this.failAck = false;
      throw Error('injected_ack_loss');
    }
  }
}
test(
  'owner retires a real terminal report with durable independent intent and restores a stale terminal backup without replay',
  { skip: !sourceUrl || !targetUrl, timeout: 120000 },
  async (t) => {
    assert(journalUrl, 'The independent journal database is required');
    const directory = await mkdtemp(join(tmpdir(), 'report-retirement-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = new Store(sourceUrl!, 'scoped'),
      target = new Store(targetUrl!, 'scoped');
    t.after(async () => {
      await Promise.all([source.close(), target.close()]);
    });
    await new RunService(source).init();
    const sink = destination(join(directory, 'destination.sqlite'), [
      runner.tenantId,
      other.tenantId,
    ]);
    sink.server.listen(0, '127.0.0.1');
    await once(sink.server, 'listening');
    const address = sink.server.address();
    assert(address && typeof address !== 'string');
    const origin = 'http://127.0.0.1:' + address.port;
    t.after(async () => {
      sink.server.closeAllConnections();
      await new Promise<void>((done) => sink.server.close(() => done()));
      sink.close();
    });
    const expected = {
      address: '127.0.0.1:1',
      namespace: 'retirement-fixture',
      destination: origin,
    };
    await source.bindExecutor(expected.address, expected.namespace, expected.destination);
    const sourceLogins = await logins(source, sourceUrl!),
      targetLogins = await logins(target, targetUrl!);
    await installScopedDatabaseBoundary(source, mapping);
    const binding = await bindRetirementJournal(source, randomUUID());
    await assert.rejects(
      bindRetirementJournal(source, randomUUID()),
      /retirement_journal_binding_mismatch/,
    );
    // The launcher provisions a third disposable cluster. Keep it independent of
    // the application source and target and reopen its head with a separate pool.
    assert.equal(
      new Set([sourceUrl, targetUrl, journalUrl].map((value) => new URL(value!).port)).size,
      3,
    );
    const journalPool = new Pool({ ...scopedDatabaseOptions(journalUrl!), max: 4 });
    const journalPeerPool = new Pool({ ...scopedDatabaseOptions(journalUrl!), max: 2 });
    const journal = new JournalFaults(new PostgresRetirementJournal(journalPool, binding));
    const journalPeer = new PostgresRetirementJournal(journalPeerPool, binding);
    t.after(async () => {
      try {
        await journal.releaseAll();
      } finally {
        await Promise.all([journalPool.end(), journalPeerPool.end()]);
      }
    });
    await provisionPostgresRetirementJournal(journalPool, binding);
    const tenant = await openScopedDatabase(sourceLogins.get('north_api')!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    const executor = await openScopedExecutor(sourceLogins.get(mapping.executorRole)!, expected);
    const authority = await openScopedDatabase(sourceLogins.get(mapping.authorityRole)!, {
      kind: 'authority',
    });
    const unverifiedTenant = new Store(sourceLogins.get('north_api')!, 'scoped');
    t.after(async () => {
      await Promise.all([
        tenant.close(),
        executor.close(),
        authority.close(),
        unverifiedTenant.close(),
      ]);
    });
    const service = new RunService(tenant),
      worker = activities(executor, origin);
    const effectCommand = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'synthetic-update' as const,
      input: { value: 'retirement-independent-effect', scenario: 'normal' as const },
    };
    const effect = (await service.submit(runner, effectCommand)).receipt;
    const effectRow = await executor.get(effect.id);
    await worker.prepare(effectRow.input);
    const approval = await service.command(effect.id, reviewer, {
      version: 1,
      type: 'review.decide',
      requestId: randomUUID(),
      proposalDigest: effectRow.input.proposalDigest,
      decision: 'approve',
    });
    await worker.decide(effectRow.input, approval.receipt.commandId);
    const outcome = await worker.write(effectRow.input);
    assert.equal(outcome.status, 'succeeded');
    await worker.transition(effectRow.input, outcome.status, outcome);
    const effectSnapshot = await service.snapshot(effect.id, runner);
    const stats = async () =>
      await (
        await fetch(origin + '/stats/' + runner.tenantId + '/' + effectRow.input.operationId)
      ).json();
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });
    const marker = 'PRIVATE_SYNTHETIC_REPORT_CONTENT';
    const command = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'document-report' as const,
      input: { sourceId: 'retirement-test', text: 'Record: record-001\nObserved value: ' + marker },
    };
    const admitted = await service.submit(runner, command);
    const reportId = admitted.receipt.id,
      live = await executor.getReport(reportId);
    await worker.documentReport(reportId, live.input.sourceDigest);
    await executor.dispatched('start/' + reportId);
    const report = await service.snapshot(reportId, runner);
    assert.equal(report.status, 'succeeded');
    assert(JSON.stringify(report).includes(marker));
    const eventRows = async (store: Store) =>
      (
        await store.pool.query(
          'SELECT id::text,source_key,type,occurred_at FROM public.runtime_events WHERE run_id=$1 ORDER BY runtime_events.id',
          [reportId],
        )
      ).rows;
    const originalEvents = await eventRows(source);
    const raw = async (store: Store) =>
      (
        await store.pool.query('SELECT input,result FROM public.runtime_runs WHERE id=$1', [
          reportId,
        ])
      ).rows[0];
    assert(JSON.stringify(await raw(source)).includes(marker));
    // A second, independently completed report is included in the same older backup.
    // Its retirement is exercised after the original native report's full control matrix.
    const citationMarker = 'PRIVATE_SYNTHETIC_CITATION_CONTENT';
    const citedManifest = {
      id: 'retirement-citations@1',
      implementationSha256: digest('retirement citation fixture'),
      evidencePolicy: 'retirement-evidence@1',
      citedOutputFields: ['statement'],
      deadlineMs: 1000,
    };
    const citedModule = reportModuleReference(citedManifest);
    const citedReference = {
      version: 1 as const,
      sourceId: 'retirement-evidence',
      revision: 1,
      mediaType: 'text/plain' as const,
      sha256: createHash('sha256').update(citationMarker).digest('hex'),
    };
    const citations = [
      {
        field: 'statement',
        reference: citedReference,
        startByte: 0,
        endByte: Buffer.byteLength(citationMarker),
        sha256: citedReference.sha256,
      },
    ];
    const citedRegistry = new ReportRegistry(
      [
        {
          manifest: citedManifest,
          input: z.strictObject({
            sourceId: z.literal('retirement-citation-test'),
            text: z.literal(citationMarker),
          }),
          output: z.strictObject({ statement: z.literal(citationMarker) }),
          async run({ evidence }) {
            assert.equal(evidence?.snapshots[0]?.content, citationMarker);
            return { output: { statement: citationMarker }, citations };
          },
        },
      ],
      {
        permits: (tenantId, pin) =>
          tenantId === runner.tenantId && digest(pin) === digest(citedModule),
        evidence: {
          permits: (access, ref) =>
            access.tenantId === runner.tenantId &&
            digest(access.subject) === digest(citedModule) &&
            digest(ref) === digest(citedReference),
          resolve: (access, ref) => ({
            tenantId: access.tenantId,
            reference: ref,
            content: citationMarker,
          }),
        },
      },
    );
    const citedService = new RunService(tenant, citedRegistry);
    const citedWorker = activities(executor, origin, undefined, citedRegistry);
    const citedCommand = {
      version: 1 as const,
      requestId: randomUUID(),
      workflow: 'document-report' as const,
      input: {
        sourceId: 'retirement-citation-test',
        text: citationMarker,
        module: citedModule,
        evidence: [citedReference],
      },
    };
    const citedAdmission = await citedService.submit(runner, citedCommand);
    const citedId = citedAdmission.receipt.id;
    const citedLive = await executor.getReport(citedId);
    await citedWorker.documentReport(citedId, citedLive.input.sourceDigest);
    await executor.dispatched('start/' + citedId);
    const citedSnapshot = await citedService.snapshot(citedId, runner);
    assert.equal(citedSnapshot.status, 'succeeded');
    assert.equal(citedSnapshot.outcome?.kind, 'module-report');
    const citedRaw = async (store: Store) =>
      (
        await store.pool.query('SELECT input,result FROM public.runtime_runs WHERE id=$1', [
          citedId,
        ])
      ).rows[0];
    const citedOriginal = await citedRaw(source);
    assert.equal(citedOriginal.result.citations.length, 1);
    assert.deepEqual(citedOriginal.result.citations, citations);
    assert.equal(
      citedOriginal.result.citationsDigest,
      digest([
        'report-citations-v1',
        citedOriginal.result.contextDigest,
        citedOriginal.result.outputDigest,
        citations,
      ]),
    );
    assert(JSON.stringify(citedOriginal).includes(citationMarker));
    const archive = join(directory, 'old-terminal.dump');
    pgTool('pg_dump', sourceUrl!, ['--format=custom', '--file', archive]);
    const selection = { tenantId: runner.tenantId, runId: reportId, terminalBefore: Date.now() };
    for (const deniedStore of [tenant, executor, authority, unverifiedTenant]) {
      await assert.rejects(
        retireReport(deniedStore, journal, selection),
        /retirement_owner_required/,
      );
    }
    await assert.rejects(
      retireReport(source, journal, { ...selection, tenantId: other.tenantId }),
      /run_not_found/,
    );
    await assert.rejects(
      retireReport(source, journal, { ...selection, terminalBefore: Date.now() - 60000 }),
      /retirement_not_eligible/,
    );
    journal.ignoreAppend = true;
    await assert.rejects(retireReport(source, journal, selection), /retirement_intent_unconfirmed/);
    journal.ignoreAppend = false;
    assert(JSON.stringify(await raw(source)).includes(marker));
    journal.failAck = true;
    await assert.rejects(retireReport(source, journal, selection), /injected_ack_loss/);
    const durable = await journalPeer.readLatest(),
      head = retirementAnchor(durable);
    assert.equal(durable.records.length, 1);
    assert(!JSON.stringify(durable).includes(marker));
    assert(JSON.stringify(await raw(source)).includes(marker));
    // Force an audit insert failure after the update/event. The entire transaction must roll back.
    await source.pool
      .query(`CREATE FUNCTION public.fixture_retirement_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.source_key='retention' THEN RAISE EXCEPTION 'injected_retirement_audit_failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fixture_retirement_audit_failure BEFORE INSERT ON public.runtime_audit FOR EACH ROW EXECUTE FUNCTION public.fixture_retirement_audit_failure()`);
    await assert.rejects(
      retireReport(source, journal, selection),
      /injected_retirement_audit_failure/,
    );
    assert(JSON.stringify(await raw(source)).includes(marker));
    assert.deepEqual(await eventRows(source), originalEvents);
    await source.pool.query(
      'DROP TRIGGER fixture_retirement_audit_failure ON public.runtime_audit; DROP FUNCTION public.fixture_retirement_audit_failure()',
    );
    const originalTx = source.tx.bind(source);
    let commitLost = false;
    source.tx = (async (...args: Parameters<typeof source.tx>) => {
      const value = await originalTx(...args);
      if (value === true && !commitLost) {
        commitLost = true;
        throw Error('injected_commit_ack_loss');
      }
      return value;
    }) as typeof source.tx;
    try {
      await assert.rejects(retireReport(source, journal, selection), /injected_commit_ack_loss/);
    } finally {
      source.tx = originalTx;
    }
    assert(commitLost);
    const retired = await retireReport(source, journal, selection);
    assert(!retired.applied);
    assert.deepEqual(retired.anchor, head);
    assert.equal((await retireReport(source, journal, selection)).applied, false);
    const retiredSnapshot = await service.snapshot(reportId, runner);
    assert.equal((retiredSnapshot as { contentRetired?: boolean }).contentRetired, true);
    assert.deepEqual(await service.submit(runner, command), {
      created: false,
      receipt: admitted.receipt,
    });
    assert(!JSON.stringify(await raw(source)).includes(marker));
    assert.equal((await raw(source)).result, null);
    const events = await eventRows(source);
    assert.deepEqual(events.slice(0, -1), originalEvents);
    assert.equal(events.at(-1)?.type, 'report_content_retired');
    const audit = (
      await source.pool.query(
        "SELECT principal,action FROM public.runtime_audit WHERE run_id=$1 AND source_key='retention'",
        [reportId],
      )
    ).rows;
    assert.deepEqual(audit, [
      { principal: durable.records[0]!.actor, action: 'report_content_retired' },
    ]);
    assert.equal(audit[0]!.principal.kind, 'maintenance-database-owner');
    assert.notEqual(audit[0]!.principal.databaseLogin, runner.actorId);
    // Restore the old live-content backup before opening target tenant or executor.
    pgTool('pg_restore', targetUrl!, ['--no-owner', '--exit-on-error', archive]);
    assert(JSON.stringify(await raw(target)).includes(marker));
    await assert.rejects(
      reconcileRetirementJournal(
        target,
        {
          readLatest: () => journal.readLatest(),
          assertFrozen: async () => {
            throw Error('journal_freeze_required');
          },
        },
        head,
      ),
      /journal_freeze_required/,
    );
    const freeze = await journal.freeze(head);
    t.after(() => freeze.release());
    await assert.rejects(journalPeer.append(head, durable.records[0]!), /journal_writers_frozen/);
    const incomplete: FrozenRetirementJournal = {
      ...freeze.lease,
      readLatest: async () => ({ ...binding, records: [] }),
    };
    await assert.rejects(
      reconcileRetirementJournal(target, incomplete, head),
      /retirement_journal_head_mismatch/,
    );
    const altered = structuredClone(durable);
    altered.records[0]!.tombstone.inputDigest = '0'.repeat(64);
    await assert.rejects(
      reconcileRetirementJournal(
        target,
        {
          readLatest: async () => altered,
          assertFrozen: async () => freeze.lease.assertFrozen(head),
        },
        retirementAnchor(altered),
      ),
      /retirement_binding_mismatch/,
    );
    assert(JSON.stringify(await raw(target)).includes(marker));
    const oldRow = await raw(target);
    await target.pool.query(
      "UPDATE public.runtime_runs SET status='processing',result=NULL WHERE id=$1",
      [reportId],
    );
    await assert.rejects(
      reconcileRetirementJournal(target, freeze.lease, head),
      /retirement_binding_mismatch/,
    );
    assert(JSON.stringify(await raw(target)).includes(marker));
    await target.pool.query(
      "UPDATE public.runtime_runs SET status='succeeded',result=$2 WHERE id=$1",
      [reportId, oldRow.result],
    );
    const targetState = async () => ({
      content: await raw(target),
      events: await eventRows(target),
      audit: (
        await target.pool.query('SELECT * FROM public.runtime_audit WHERE run_id=$1 ORDER BY id', [
          reportId,
        ])
      ).rows,
    });
    const beforeNegative = await targetState();
    // A synthetic complete journal has a second intent absent from this older
    // backup. The first valid intent is applied inside the transaction before
    // the missing row is encountered; both content replacement and audit/event
    // insertion must roll back. Use a separate durable fixture and frozen head,
    // not a substituted SQL authority or an unfrozen read.
    const missingRecord = structuredClone(durable.records[0]!);
    missingRecord.tombstone.runId = randomUUID();
    missingRecord.tombstone.requestId = randomUUID();
    missingRecord.eventId = (BigInt(missingRecord.eventId) + 1n).toString();
    const missingJournal = new FileJournal(
      directory,
      join(directory, 'missing-target-journal.json'),
    );
    const missingSnapshot = { ...binding, records: [durable.records[0]!, missingRecord] };
    await missingJournal.durable(missingSnapshot);
    const missingHead = retirementAnchor(missingSnapshot),
      missingFreeze = await missingJournal.freeze(missingHead);
    try {
      await assert.rejects(
        reconcileRetirementJournal(target, missingFreeze.lease, missingHead),
        /retirement_report_not_found/,
      );
      assert.deepEqual(await targetState(), beforeNegative);
    } finally {
      missingFreeze.release();
    }
    // The real reserved cursor is occupied by an unrelated target event.
    // Failure must occur at the actual retirement INSERT after UPDATE.
    const reserved = durable.records[0]!.eventId;
    await target.pool.query(
      "INSERT INTO public.runtime_events(id,run_id,source_key,type) VALUES($1,$2,'fixture/cursor-collision','fixture-cursor-collision')",
      [reserved, effect.id],
    );
    const collision = async () =>
      (await target.pool.query('SELECT * FROM public.runtime_events WHERE id=$1', [reserved])).rows;
    const collisionBefore = await collision();
    await assert.rejects(reconcileRetirementJournal(target, freeze.lease, head), {
      code: '23505',
      constraint: 'runtime_events_pkey',
    });
    assert.deepEqual(await targetState(), beforeNegative);
    assert.deepEqual(await collision(), collisionBefore);
    await target.pool.query(
      "DELETE FROM public.runtime_events WHERE id=$1 AND run_id=$2 AND source_key='fixture/cursor-collision'",
      [reserved, effect.id],
    );
    assert.equal((await reconcileRetirementJournal(target, freeze.lease, head)).applied, 1);
    assert.equal((await reconcileRetirementJournal(target, freeze.lease, head)).applied, 0);
    assert(!JSON.stringify(await raw(target)).includes(marker));
    // Even an internally self-consistent frozen stale prefix is insufficient
    // if the target already holds a retirement marker not covered by it.
    const retiredTargetState = await targetState();
    const emptyJournal = new FileJournal(directory, join(directory, 'empty-prefix-journal.json'));
    const emptySnapshot = { ...binding, records: [] };
    await emptyJournal.durable(emptySnapshot);
    const emptyHead = retirementAnchor(emptySnapshot),
      emptyFreeze = await emptyJournal.freeze(emptyHead);
    try {
      await assert.rejects(
        reconcileRetirementJournal(target, emptyFreeze.lease, emptyHead),
        /retirement_journal_missing_intent/,
      );
      assert.deepEqual(await targetState(), retiredTargetState);
    } finally {
      emptyFreeze.release();
    }
    const restoredTenant = await openScopedDatabase(targetLogins.get('north_api')!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    const restoredOther = await openScopedDatabase(targetLogins.get('south_api')!, {
      kind: 'tenant',
      tenantId: other.tenantId,
    });
    const restoredExecutor = await openScopedExecutor(
      targetLogins.get(mapping.executorRole)!,
      expected,
    );
    t.after(async () => {
      await Promise.all([restoredTenant.close(), restoredOther.close(), restoredExecutor.close()]);
    });
    const restoredService = new RunService(restoredTenant);
    assert.deepEqual(await restoredService.snapshot(reportId, runner), retiredSnapshot);
    assert.deepEqual(await restoredService.submit(runner, command), {
      created: false,
      receipt: admitted.receipt,
    });
    await assert.rejects(new RunService(restoredOther).snapshot(reportId, other), { status: 404 });
    await assert.rejects(
      restoredService.submit(runner, { ...command, input: { ...command.input, text: 'changed' } }),
      { status: 409 },
    );
    const restoredEvents = await eventRows(target);
    assert.deepEqual(restoredEvents, events);
    const stale = activities(restoredExecutor, 'http://127.0.0.1:1');
    await stale.documentReport(reportId, live.input.sourceDigest);
    await restoredExecutor.finishReport(live.input, 1, {} as never);
    assert(!JSON.stringify(await raw(target)).includes(marker));
    assert.equal((await raw(target)).result, null);
    assert.deepEqual(await restoredService.snapshot(effect.id, runner), effectSnapshot);
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });
    const next = (
      await target.pool.query<{ id: string }>(
        "SELECT nextval('public.runtime_events_id_seq')::text AS id",
      )
    ).rows[0]!.id;
    assert(BigInt(next) > BigInt(durable.records[0]!.eventId));
    await assert.rejects(
      reconcileRetirementJournal(target, freeze.lease, head),
      /retirement_restore_requires_offline_runtime/,
    );
    await freeze.release();
    await assert.rejects(
      reconcileRetirementJournal(target, freeze.lease, head),
      /journal_freeze_required/,
    );
    // The first restore deliberately left the second report live in the old backup.
    assert.deepEqual(await citedRaw(target), citedOriginal);
    const citedRetirement = await retireReport(source, journal, {
      tenantId: runner.tenantId,
      runId: citedId,
      terminalBefore: Date.now(),
    });
    assert(citedRetirement.applied);
    const citedHead = retirementAnchor(await journal.readLatest());
    assert.equal(citedHead.count, 2);
    assert.equal(
      (
        await retireReport(source, journal, {
          tenantId: runner.tenantId,
          runId: citedId,
          terminalBefore: Date.now(),
        })
      ).applied,
      false,
    );
    const citedRetiredSnapshot = await citedService.snapshot(citedId, runner);
    assert.equal((citedRetiredSnapshot as { contentRetired?: boolean }).contentRetired, true);
    assert.equal(citedRetiredSnapshot.outcome, undefined);
    assert(!JSON.stringify(citedRetiredSnapshot).includes('citationsDigest'));
    assert(!JSON.stringify(await citedRaw(source)).includes(citationMarker));
    assert.equal((await citedRaw(source)).result, null);
    assert.deepEqual(await new RunService(tenant).submit(runner, citedCommand), {
      created: false,
      receipt: citedAdmission.receipt,
    });
    // Close only the restored runtime connections; reuse the still-old second report
    // and the independently appended journal while the target is offline.
    await Promise.all([restoredTenant.close(), restoredOther.close(), restoredExecutor.close()]);
    const citedFreeze = await journal.freeze(citedHead);
    try {
      assert.equal(
        (await reconcileRetirementJournal(target, citedFreeze.lease, citedHead)).applied,
        1,
      );
      assert.equal(
        (await reconcileRetirementJournal(target, citedFreeze.lease, citedHead)).applied,
        0,
      );
    } finally {
      await citedFreeze.release();
    }
    const citedRestoredTenant = await openScopedDatabase(targetLogins.get('north_api')!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    const citedRestoredExecutor = await openScopedExecutor(
      targetLogins.get(mapping.executorRole)!,
      expected,
    );
    t.after(async () => {
      await Promise.all([citedRestoredTenant.close(), citedRestoredExecutor.close()]);
    });
    const citedRestoredService = new RunService(citedRestoredTenant);
    assert.deepEqual(await citedRestoredService.snapshot(citedId, runner), citedRetiredSnapshot);
    assert.deepEqual(await citedRestoredService.submit(runner, citedCommand), {
      created: false,
      receipt: citedAdmission.receipt,
    });
    assert.equal((await citedRaw(target)).result, null);
    assert(!JSON.stringify(await citedRaw(target)).includes(citationMarker));
    await activities(citedRestoredExecutor, 'http://127.0.0.1:1').documentReport(
      citedId,
      citedLive.input.sourceDigest,
    );
    await citedRestoredExecutor.finishReport(citedLive.input, 1, {} as never);
    assert.equal((await citedRaw(target)).result, null);
    assert.deepEqual(await citedRestoredService.snapshot(reportId, runner), retiredSnapshot);
    assert.deepEqual(await citedRestoredService.snapshot(effect.id, runner), effectSnapshot);
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });
    // Bounded TTL pages operate on the same protected stores and journal.
    // Preserve an older terminal-content image before the host invokes them.
    const south = await openScopedDatabase(sourceLogins.get('south_api')!, {
      kind: 'tenant',
      tenantId: other.tenantId,
    });
    t.after(() => south.close());
    const southService = new RunService(south);
    const batchMarker = 'PRIVATE_BATCH_REPORT_CONTENT';
    async function makeReport(p: Principal, api: RunService, complete = true, settle = true) {
      const request = {
        ...command,
        requestId: randomUUID(),
        input: { ...command.input, text: 'Record: record-001\nObserved value: ' + batchMarker },
      };
      const receipt = (await api.submit(p, request)).receipt;
      if (complete) {
        const row = await executor.getReport(receipt.id);
        await worker.documentReport(receipt.id, row.input.sourceDigest);
        if (settle) await executor.dispatched('start/' + receipt.id);
      }
      return { receipt, request };
    }
    const bad = await makeReport(runner, service);
    const eligible = [];
    for (let j = 0; j < 5; j++) eligible.push(await makeReport(runner, service));
    const active = await makeReport(runner, service, false);
    const unsettled = await makeReport(runner, service, true, false);
    const future = await makeReport(runner, service);
    const recent = await makeReport(runner, service);
    const noTime = await makeReport(runner, service);
    const peer = await makeReport(other, southService);
    const idOf = (entry: typeof bad) => entry.receipt.id;
    const ids = [bad, ...eligible, unsettled, peer].map(idOf);
    const tied = (
      await source.pool.query<{ at: Date }>(
        "SELECT date_trunc('second',clock_timestamp()-interval '2 hours') AS at",
      )
    ).rows[0]!.at;
    await source.pool.query(
      "UPDATE public.runtime_events SET occurred_at=$2 WHERE run_id=ANY($1::uuid[]) AND source_key='terminal'",
      [ids, tied],
    );
    await source.pool.query(
      "UPDATE public.runtime_events SET occurred_at=clock_timestamp()+interval '1 hour' WHERE run_id=$1 AND source_key='terminal'",
      [idOf(future)],
    );
    await source.pool.query(
      "UPDATE public.runtime_events SET occurred_at=NULL WHERE run_id=$1 AND source_key='terminal'",
      [idOf(noTime)],
    );
    // A malformed terminal report is discovered but fails locked validation.
    await source.pool.query("UPDATE public.runtime_runs SET result='{}'::jsonb WHERE id=$1", [
      idOf(bad),
    ]);
    const batchRaw = async (store: Store, runId: string) =>
      (
        await store.pool.query('SELECT input,result,status FROM public.runtime_runs WHERE id=$1', [
          runId,
        ])
      ).rows[0];
    const excluded = [bad, active, unsettled, future, recent, noTime, peer];
    const originals = new Map<string, unknown>();
    for (const entry of excluded) originals.set(idOf(entry), await batchRaw(source, idOf(entry)));
    const batchArchive = join(directory, 'batch-before.dump');
    pgTool('pg_dump', sourceUrl!, ['--format=custom', '--file', batchArchive]);
    const policy = { tenantId: runner.tenantId, retentionMs: 3600000, limit: 2 };
    for (const denied of [tenant, executor, authority, unverifiedTenant]) {
      await assert.rejects(retireReportBatch(denied, journal, policy), /retirement_owner_required/);
    }
    for (const invalid of [
      { limit: 0 },
      { limit: 21 },
      { retentionMs: 0 },
      { retentionMs: Infinity },
    ]) {
      await assert.rejects(
        retireReportBatch(source, journal, { ...policy, ...invalid }),
        /retirement_batch_selection_invalid/,
      );
    }
    const dbNow = async () =>
      Number(
        (
          await source.pool.query(
            'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS now',
          )
        ).rows[0]!.now,
      );
    const beforeCutoff = (await dbNow()) - policy.retentionMs;
    const hostClock = t.mock.method(Date, 'now', () => 1);
    let page;
    try {
      page = await retireReportBatch(source, journal, policy);
    } finally {
      hostClock.mock.restore();
    }
    assert(
      page.terminalBefore >= beforeCutoff &&
        page.terminalBefore <= (await dbNow()) - policy.retentionMs,
    );
    assert.deepEqual(page.outcomes, [
      { runId: idOf(bad), outcome: 'deferred' },
      { runId: idOf(eligible[0]!), outcome: 'retired' },
    ]);
    const cursor = page.nextCursor!;
    assert(cursor && cursor.after?.at === tied.getTime());
    assert.equal(cursor.terminalBefore, page.terminalBefore);
    for (const altered of [
      { ...cursor, tenantId: other.tenantId },
      { ...cursor, journalId: randomUUID() },
      { ...cursor, scope: '0'.repeat(64) },
      { ...cursor, retentionMs: 1 },
      { ...cursor, terminalBefore: await dbNow() },
      { ...cursor, after: { at: tied.getTime(), eventId: 'bad' } },
    ])
      await assert.rejects(
        retireReportBatch(source, journal, { ...policy, cursor: altered }),
        /retirement_batch_(cursor|selection)_invalid/,
      );
    for (const entry of excluded)
      assert.deepEqual(await batchRaw(source, idOf(entry)), originals.get(idOf(entry)));
    const originalHead = retirementAnchor(await journal.readLatest());
    // Durable append acknowledgement is lost. The next page must not append
    // for any later run; a longer host TTL still reconciles the committed intent.
    journal.ignoreAppend = true;
    await assert.rejects(
      retireReportBatch(source, journal, { ...policy, cursor }),
      /retirement_batch_blocked/,
    );
    journal.ignoreAppend = false;
    assert.deepEqual(retirementAnchor(await journal.readLatest()), originalHead);
    assert(JSON.stringify(await batchRaw(source, idOf(eligible[1]!))).includes(batchMarker));
    // Adapter errors must not masquerade as an ordinary row defect.
    await assert.rejects(
      retireReportBatch(
        source,
        {
          readLatest: () => journal.readLatest(),
          append: async () => {
            throw Error('retirement_binding_mismatch');
          },
        },
        { ...policy, cursor },
      ),
      /retirement_batch_blocked/,
    );
    assert.deepEqual(retirementAnchor(await journal.readLatest()), originalHead);
    journal.failAck = true;
    await assert.rejects(
      retireReportBatch(source, journal, { ...policy, cursor }),
      /retirement_batch_blocked/,
    );
    let lost = await journal.readLatest();
    assert.equal(lost.records.length, originalHead.count + 1);
    assert.equal(lost.records.at(-1)?.tombstone.runId, idOf(eligible[1]!));
    assert(JSON.stringify(await batchRaw(source, idOf(eligible[1]!))).includes(batchMarker));
    const longer = await retireReportBatch(source, journal, {
      ...policy,
      retentionMs: 3 * 3600000,
    });
    assert.deepEqual(longer.outcomes, [{ runId: idOf(eligible[1]!), outcome: 'retired' }]);
    assert.deepEqual(retirementAnchor(await journal.readLatest()), retirementAnchor(lost));
    assert(longer.nextCursor);
    assert.deepEqual(
      (
        await retireReportBatch(source, journal, {
          ...policy,
          retentionMs: 3 * 3600000,
          cursor: longer.nextCursor,
        })
      ).outcomes,
      [],
    );
    // Commit acknowledgement is lost after applying the next exact intent.
    let batchCommitLost = false;
    source.tx = (async (...args: Parameters<typeof source.tx>) => {
      const value = await originalTx(...args);
      if (value === true && !batchCommitLost) {
        batchCommitLost = true;
        throw Error('injected_batch_commit_ack_loss');
      }
      return value;
    }) as typeof source.tx;
    try {
      await assert.rejects(
        retireReportBatch(source, journal, { ...policy, cursor }),
        /retirement_batch_blocked/,
      );
    } finally {
      source.tx = originalTx;
    }
    assert(batchCommitLost);
    lost = await journal.readLatest();
    assert.equal(lost.records.at(-1)?.tombstone.runId, idOf(eligible[2]!));
    assert.equal((await batchRaw(source, idOf(eligible[2]!))).result, null);
    // Reconcile a real unapplied intent against a synthetic full-size journal
    // snapshot. The filler is from another synthetic tenant and never applied.
    journal.failAck = true;
    await assert.rejects(
      retireReportBatch(source, journal, { ...policy, cursor }),
      /retirement_batch_blocked/,
    );
    lost = await journal.readLatest();
    assert.equal(lost.records.at(-1)?.tombstone.runId, idOf(eligible[3]!));
    const fullRecords = [...lost.records];
    const exemplar = lost.records.at(-1)!;
    for (let j = fullRecords.length; j < 1000; j++) {
      const n = String(100000000 + j * 2);
      fullRecords.push({
        ...exemplar,
        tombstone: { ...exemplar.tombstone, runId: randomUUID(), tenantId: other.tenantId },
        actor: { ...exemplar.actor, tenantId: other.tenantId },
        terminal: { ...exemplar.terminal, id: n },
        eventId: String(Number(n) + 1),
      });
    }
    const full = { ...lost, records: fullRecords };
    assert.equal(retirementAnchor(full).count, 1000);
    let appendCalls = 0;
    const fullJournal: RetirementJournal = {
      readLatest: async () => full,
      append: async () => {
        appendCalls++;
        throw Error('unexpected_append');
      },
    };
    const recoveredAtCap = await retireReportBatch(source, fullJournal, { ...policy, cursor });
    assert.deepEqual(recoveredAtCap.outcomes, [{ runId: idOf(eligible[3]!), outcome: 'retired' }]);
    assert.equal(appendCalls, 0);
    assert(recoveredAtCap.nextCursor);
    await assert.rejects(
      retireReportBatch(source, fullJournal, { ...policy, cursor: recoveredAtCap.nextCursor }),
      /retirement_journal_capacity/,
    );
    assert.equal(appendCalls, 0);
    assert(JSON.stringify(await batchRaw(source, idOf(eligible[4]!))).includes(batchMarker));
    assert.deepEqual(retirementAnchor(await journal.readLatest()), retirementAnchor(lost));
    const tail = await retireReportBatch(source, journal, { ...policy, cursor });
    assert.deepEqual(tail.outcomes, [{ runId: idOf(eligible[4]!), outcome: 'retired' }]);
    assert.equal(tail.nextCursor, null);
    assert.deepEqual((await retireReportBatch(source, journal, policy)).outcomes, [
      { runId: idOf(bad), outcome: 'deferred' },
    ]);
    for (const entry of excluded)
      assert.deepEqual(await batchRaw(source, idOf(entry)), originals.get(idOf(entry)));
    const otherPage = await retireReportBatch(source, journal, {
      ...policy,
      tenantId: other.tenantId,
    });
    assert.deepEqual(otherPage.outcomes, [{ runId: idOf(peer), outcome: 'retired' }]);
    const batchHead = retirementAnchor(await journal.readLatest());
    assert.equal(batchHead.count, citedHead.count + 6);
    const retiredEntries = [...eligible, peer];
    for (const entry of retiredEntries) {
      assert.equal((await batchRaw(source, idOf(entry))).result, null);
      const p = entry === peer ? other : runner;
      const api = entry === peer ? southService : service;
      assert.deepEqual(await api.submit(p, entry.request), {
        created: false,
        receipt: entry.receipt,
      });
      const event = (
        await source.pool.query(
          "SELECT id::text FROM public.runtime_events WHERE run_id=$1 AND source_key='retention'",
          [idOf(entry)],
        )
      ).rows;
      assert.deepEqual(event, [
        {
          id: (await journal.readLatest()).records.find((r) => r.tombstone.runId === idOf(entry))!
            .eventId,
        },
      ]);
    }
    // Replace only our disposable target database contents with the new older
    // terminal checkpoint, after closing the only remaining target runtime pools.
    await Promise.all([citedRestoredTenant.close(), citedRestoredExecutor.close()]);
    pgTool('pg_restore', targetUrl!, [
      '--clean',
      '--if-exists',
      '--no-owner',
      '--exit-on-error',
      batchArchive,
    ]);
    const batchFreeze = await journal.freeze(batchHead);
    try {
      assert.equal(
        (await reconcileRetirementJournal(target, batchFreeze.lease, batchHead)).applied,
        6,
      );
      assert.equal(
        (await reconcileRetirementJournal(target, batchFreeze.lease, batchHead)).applied,
        0,
      );
    } finally {
      await batchFreeze.release();
    }
    const finalNorth = await openScopedDatabase(targetLogins.get('north_api')!, {
      kind: 'tenant',
      tenantId: runner.tenantId,
    });
    const finalSouth = await openScopedDatabase(targetLogins.get('south_api')!, {
      kind: 'tenant',
      tenantId: other.tenantId,
    });
    t.after(async () => {
      await Promise.all([finalNorth.close(), finalSouth.close()]);
    });
    const finalNorthService = new RunService(finalNorth);
    const finalSouthService = new RunService(finalSouth);
    assert.deepEqual(await finalNorthService.snapshot(effect.id, runner), effectSnapshot);
    assert.deepEqual(await service.snapshot(effect.id, runner), effectSnapshot);
    for (const entry of retiredEntries) {
      const runId = idOf(entry);
      const p = entry === peer ? other : runner;
      const api = entry === peer ? finalSouthService : finalNorthService;
      const originalApi = entry === peer ? southService : service;
      assert.deepEqual(await api.submit(p, entry.request), {
        created: false,
        receipt: entry.receipt,
      });
      assert.deepEqual(await api.snapshot(runId, p), await originalApi.snapshot(runId, p));
      assert.deepEqual(await batchRaw(target, runId), await batchRaw(source, runId));
      const eventRows = (store: Store) =>
        store.pool.query(
          'SELECT id::text,source_key,type,occurred_at FROM public.runtime_events WHERE run_id=$1 ORDER BY id',
          [runId],
        );
      assert.deepEqual((await eventRows(target)).rows, (await eventRows(source)).rows);
    }
    for (const entry of excluded.filter((x) => x !== peer))
      assert.deepEqual(await batchRaw(target, idOf(entry)), originals.get(idOf(entry)));
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });

    // Bind an explicit policy only after the legacy restore scenarios. The
    // actual independent journal keeps a committed intent from before binding.
    const pendingBeforePolicy = await makeReport(runner, service);
    const pendingSelection = {
      tenantId: runner.tenantId,
      runId: idOf(pendingBeforePolicy),
      terminalBefore: await dbNow(),
    };
    const beforePolicyHead = retirementAnchor(await journalPeer.readLatest());
    journal.failAck = true;
    await assert.rejects(retireReport(source, journal, pendingSelection), /injected_ack_loss/);
    assert.equal(
      retirementAnchor(await journalPeer.readLatest()).count,
      beforePolicyHead.count + 1,
    );
    assert.notEqual((await batchRaw(source, idOf(pendingBeforePolicy))).result, null);
    const productionPolicy: ScopedProductionPolicy = {
      version: 1,
      admission: { outstanding: 64, hourly: 120 },
      reconciliation: { hourly: 120 },
      model: { hourlyUnits: 25 },
      retention: { ...binding, retentionMs: policy.retentionMs },
    };
    await source.bindAdmissionLimits(productionPolicy.admission);
    await source.bindReconciliationLimits(productionPolicy.reconciliation);
    await source.bindModelReservationBudget(productionPolicy.model);
    await bindProductionPolicy(source, productionPolicy);
    // Recovery honors the independent old intent even though the new cutoff is
    // now earlier than the recent report's terminal event.
    const currentCutoff = () => dbNow().then((now) => now - productionPolicy.retention.retentionMs);
    const pendingRecovered = await retireReport(source, journal, {
      ...pendingSelection,
      terminalBefore: await currentCutoff(),
    });
    assert(pendingRecovered.applied);
    assert.equal((await batchRaw(source, idOf(pendingBeforePolicy))).result, null);
    const fresh = await makeReport(runner, service);
    const freshSelection = {
      tenantId: runner.tenantId,
      runId: idOf(fresh),
      terminalBefore: await dbNow(),
    };
    await assert.rejects(retireReport(source, journal, freshSelection), /retirement_not_eligible/);
    assert.notEqual((await batchRaw(source, idOf(fresh))).result, null);
    assert.equal(
      retirementAnchor(await journalPeer.readLatest()).count,
      beforePolicyHead.count + 1,
    );
    await assert.rejects(
      retireReportBatch(source, journal, { ...policy, retentionMs: policy.retentionMs - 1 }),
      /retirement_batch_policy_mismatch/,
    );
    await source.pool.query(
      "UPDATE public.runtime_events SET occurred_at=clock_timestamp()-interval '2 hours' WHERE run_id=$1 AND source_key='terminal'",
      [idOf(fresh)],
    );
    const freshApplied = await retireReport(source, journal, {
      ...freshSelection,
      terminalBefore: await currentCutoff(),
    });
    assert(freshApplied.applied);
    assert.equal((await batchRaw(source, idOf(fresh))).result, null);
    assert.equal(
      retirementAnchor(await journalPeer.readLatest()).count,
      beforePolicyHead.count + 2,
    );
    assert.deepEqual(await service.submit(runner, fresh.request), {
      created: false,
      receipt: fresh.receipt,
    });
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });

    // Exercise the actual optional host schedule against the bound owner policy
    // and independent journal. All reports, database connections and clocks
    // belong to the existing three disposable qualification clusters.
    const scheduledNorth = [await makeReport(runner, service), await makeReport(runner, service)];
    const scheduledSouth = await makeReport(other, southService);
    const scheduleIds = [...scheduledNorth, scheduledSouth].map(idOf);
    const unexpiredScheduleReport = await makeReport(runner, service);
    await source.pool.query(
      "UPDATE public.runtime_events SET occurred_at=clock_timestamp()-interval '2 hours' WHERE run_id=ANY($1::uuid[]) AND source_key='terminal'",
      [scheduleIds],
    );
    const schedule = {
      tenants: [{ tenantId: runner.tenantId }, { tenantId: other.tenantId }],
      retentionMs: productionPolicy.retention.retentionMs,
      pageLimit: 1,
      rounds: 12,
      intervalMs: 100,
    };
    const neverObserved = () => assert.fail('denied schedule reached a page');
    await assert.rejects(
      runReportRetirementSchedule(
        tenant,
        journal,
        schedule,
        new AbortController().signal,
        neverObserved,
      ),
      /retirement_owner_required/,
    );
    await assert.rejects(
      runReportRetirementSchedule(
        source,
        journal,
        { ...schedule, retentionMs: schedule.retentionMs - 1 },
        new AbortController().signal,
        neverObserved,
      ),
      /retirement_schedule_policy_required/,
    );
    await assert.rejects(
      runReportRetirementSchedule(
        source,
        journal,
        { ...schedule, tenants: [schedule.tenants[0]!, schedule.tenants[0]!] },
        new AbortController().signal,
        neverObserved,
      ),
      /retirement_schedule_invalid/,
    );

    const scheduleHead = retirementAnchor(await journalPeer.readLatest());
    journal.failAck = true;
    const stopSchedule = new AbortController();
    const observedPages: RetirementScheduleObservation[] = [];
    let competingWindowDenied = false;
    const scheduledOutcome = await runReportRetirementSchedule(
      source,
      journal,
      schedule,
      stopSchedule.signal,
      async (page) => {
        observedPages.push(page);
        if (observedPages.length === 1) {
          await assert.rejects(
            runReportRetirementSchedule(
              source,
              journal,
              schedule,
              new AbortController().signal,
              neverObserved,
            ),
            /retirement_schedule_already_running/,
          );
          competingWindowDenied = true;
        }
        if (page.status === 'failed') {
          assert.equal(page.completion, 'uncertain');
          assert.equal(page.restartPass, true);
          assert.equal(page.code, 'retirement_batch_blocked');
          assert(!Object.hasOwn(page, 'retired'));
        }
        const stored = await Promise.all(scheduleIds.map((runId) => batchRaw(source, runId)));
        if (
          stored.every((row) => row.result === null) &&
          observedPages.some((page) => page.status === 'failed')
        )
          stopSchedule.abort();
      },
    );
    assert(scheduledOutcome.stopped && competingWindowDenied);
    assert.deepEqual(
      observedPages.slice(0, 2).map((page) => page.tenantId),
      [runner.tenantId, other.tenantId],
    );
    for (let index = 0; index < observedPages.length; index++)
      assert.equal(
        observedPages[index]!.tenantId,
        schedule.tenants[index % schedule.tenants.length]!.tenantId,
      );
    assert(observedPages.some((page) => page.round >= 2));
    assert(observedPages.some((page) => page.status === 'failed'));
    for (const runId of scheduleIds) assert.equal((await batchRaw(source, runId)).result, null);
    assert.notEqual((await batchRaw(source, idOf(unexpiredScheduleReport))).result, null);
    const scheduledHead = retirementAnchor(await journalPeer.readLatest());
    assert.equal(scheduledHead.count, scheduleHead.count + scheduleIds.length);

    // Terminate only the single schedule lease connection in this disposable
    // source database, after observing its first completed page. The old
    // window must stop before another tenant page. This does not touch any
    // external database or business worker.
    let leaseLossPages = 0;
    await assert.rejects(
      runReportRetirementSchedule(
        source,
        journal,
        { ...schedule, tenants: scheduledOutcome.tenants, rounds: 2 },
        new AbortController().signal,
        async () => {
          leaseLossPages++;
          assert.equal(leaseLossPages, 1);
          const leases = await source.pool.query<{ pid: number }>(
            `SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON l.pid=a.pid
          WHERE l.locktype='advisory' AND l.granted AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND l.classid=((hashtextextended('isnt-report-retirement-schedule-v1',0)>>32)&4294967295)::oid
          AND l.objid=(hashtextextended('isnt-report-retirement-schedule-v1',0)&4294967295)::oid
          AND l.objsubid=1 AND a.usename=current_user AND l.pid<>pg_backend_pid()`,
          );
          assert.equal(leases.rows.length, 1);
          const terminated = await source.pool.query('SELECT pg_terminate_backend($1) AS stopped', [
            leases.rows[0]!.pid,
          ]);
          assert.equal(terminated.rows[0]?.stopped, true);
        },
      ),
      /retirement_schedule_lease_lost/,
    );
    assert.equal(leaseLossPages, 1);
    const afterRestartPages: RetirementScheduleObservation[] = [];
    const resumed = await runReportRetirementSchedule(
      source,
      journal,
      { ...schedule, tenants: scheduledOutcome.tenants, rounds: 1 },
      new AbortController().signal,
      (page) => {
        afterRestartPages.push(page);
      },
    );
    assert.equal(resumed.completedRounds, 1);
    assert.equal(afterRestartPages.length, 2);
    assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);
    assert.deepEqual(await stats(), { effects: 1, dispatches: 1 });

    // The session may remain usable even if the advisory lock disappears. Use
    // only the exact checked-out fixture backend observed in the private
    // runtime database. A subsequent page must not begin on that session.
    const acquiredClients = new Set<PoolClient>();
    const captureClient = (client: PoolClient) => acquiredClients.add(client);
    source.pool.on('acquire', captureClient);
    let unlockedPages = 0;
    try {
      await assert.rejects(
        runReportRetirementSchedule(
          source,
          journal,
          { ...schedule, rounds: 1 },
          new AbortController().signal,
          async () => {
            unlockedPages++;
            if (unlockedPages !== 1) return;
            const leases = await source.pool.query<{ pid: number }>(
              `SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON l.pid=a.pid
              WHERE l.locktype='advisory' AND l.granted AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
              AND l.classid=((hashtextextended('isnt-report-retirement-schedule-v1',0)>>32)&4294967295)::oid
              AND l.objid=(hashtextextended('isnt-report-retirement-schedule-v1',0)&4294967295)::oid
              AND l.objsubid=1 AND a.usename=current_user AND l.pid<>pg_backend_pid()`,
            );
            assert.equal(leases.rows.length, 1);
            const session = [...acquiredClients].filter(
              (client) =>
                (client as PoolClient & { processID?: number }).processID === leases.rows[0]!.pid,
            );
            assert.equal(session.length, 1);
            const unlocked = await session[0]!.query<{ unlocked: boolean }>(
              "SELECT pg_advisory_unlock(hashtextextended('isnt-report-retirement-schedule-v1',0)) AS unlocked",
            );
            assert.equal(unlocked.rows[0]?.unlocked, true);
            assert.equal((await session[0]!.query('SELECT 1')).rowCount, 1);
          },
        ),
        /retirement_schedule_lease_lost/,
      );
      assert.equal(unlockedPages, 1);
    } finally {
      source.pool.off('acquire', captureClient);
    }
    assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);

    // A partial window returns the unserved tenant first, so repeated short
    // host windows cannot continually start at the same tenant.
    const partialStop = new AbortController();
    const partial = await runReportRetirementSchedule(
      source,
      journal,
      { ...schedule, rounds: 1 },
      partialStop.signal,
      () => partialStop.abort(),
    );
    assert(partial.stopped && partial.completedRounds === 0);
    assert.deepEqual(
      partial.tenants.map((tenant) => tenant.tenantId),
      [other.tenantId, runner.tenantId],
    );
    const continuationOrder: string[] = [];
    await runReportRetirementSchedule(
      source,
      journal,
      { ...schedule, rounds: 1, tenants: partial.tenants },
      new AbortController().signal,
      (page) => {
        continuationOrder.push(page.tenantId);
      },
    );
    assert.deepEqual(continuationOrder, [other.tenantId, runner.tenantId]);
    assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);

    // Simulate owner-side policy drift only in this disposable source database.
    // A schedule bound to production must fail closed, never fall back to legacy
    // maintenance on a subsequent tenant page after a marker disappears.
    const driftPages: RetirementScheduleObservation[] = [];
    try {
      await assert.rejects(
        runReportRetirementSchedule(
          source,
          journal,
          { ...schedule, rounds: 1 },
          new AbortController().signal,
          async (page) => {
            driftPages.push(page);
            if (driftPages.length === 1) {
              const removed = await source.pool.query(
                'DELETE FROM public.isnt_runtime_bindings WHERE name=$1',
                [scopedProductionPolicyName],
              );
              assert.equal(removed.rowCount, 1);
              await assert.rejects(
                runReportRetirementSchedule(
                  source,
                  journal,
                  schedule,
                  new AbortController().signal,
                  neverObserved,
                ),
                /retirement_schedule_policy_required/,
              );
            }
          },
        ),
        /retirement_schedule_authority_lost/,
      );
      assert.equal(driftPages.length, 2);
      assert.equal(driftPages[1]!.status, 'failed');
      if (driftPages[1]!.status === 'failed')
        assert.equal(driftPages[1]!.code, 'retirement_journal_binding_mismatch');
      assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);
    } finally {
      await bindProductionPolicy(source, productionPolicy);
    }

    // A persisted binding can disappear or become malformed during a window.
    // These are authority failures, not retryable database transport errors.
    for (const [name, replacement] of [
      ['destination', null],
      ['temporal', null],
      [reportRetirementJournalBindingName, '{'],
      [reportRetirementJournalBindingName, '{}'],
    ] as const) {
      const {
        rows: [original],
      } = await source.pool.query<{ value: string }>(
        'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
        [name],
      );
      assert(original);
      const pages: RetirementScheduleObservation[] = [];
      try {
        await assert.rejects(
          runReportRetirementSchedule(
            source,
            journal,
            { ...schedule, rounds: 2 },
            new AbortController().signal,
            async (page) => {
              pages.push(page);
              if (pages.length !== 1) return;
              const changed =
                replacement === null
                  ? await source.pool.query(
                      'DELETE FROM public.isnt_runtime_bindings WHERE name=$1',
                      [name],
                    )
                  : await source.pool.query(
                      'UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1',
                      [name, replacement],
                    );
              assert.equal(changed.rowCount, 1);
            },
          ),
          /retirement_schedule_authority_lost/,
          name + ': ' + replacement,
        );
        assert.equal(pages.length, 2);
        assert.equal(pages[0]!.status, 'completed');
        assert.deepEqual(pages[1], {
          tenantId: other.tenantId,
          round: 1,
          status: 'failed',
          completion: 'uncertain',
          restartPass: true,
          code: 'retirement_journal_binding_mismatch',
        });
        assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);
      } finally {
        await source.pool.query(
          'INSERT INTO public.isnt_runtime_bindings(name,value) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value',
          [name, original.value],
        );
      }
      const recoveredPages: RetirementScheduleObservation[] = [];
      await runReportRetirementSchedule(
        source,
        journal,
        { ...schedule, rounds: 1 },
        new AbortController().signal,
        (page) => {
          recoveredPages.push(page);
        },
      );
      assert.deepEqual(
        recoveredPages.map(({ tenantId, status }) => [tenantId, status]),
        [
          [runner.tenantId, 'completed'],
          [other.tenantId, 'completed'],
        ],
      );
      assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);
    }

    // A transport error while reading the deployment proof is still an
    // uncertain page. It must not be misclassified as corrupt authority.
    const transientPages: RetirementScheduleObservation[] = [];
    let injectedTransportFailure = false;
    try {
      const outcome = await runReportRetirementSchedule(
        source,
        journal,
        { ...schedule, rounds: 2 },
        new AbortController().signal,
        (page) => {
          transientPages.push(page);
          if (transientPages.length !== 1) return;
          source.tx = (async (fn, lockTimeoutMs) =>
            originalTx(async (client) => {
              const connection = new Proxy(client, {
                get(target, property) {
                  if (property !== 'query') return Reflect.get(target, property);
                  return (...args: Parameters<PoolClient['query']>) => {
                    if (
                      !injectedTransportFailure &&
                      typeof args[0] === 'string' &&
                      args[0].includes("name IN ('temporal','destination')")
                    ) {
                      injectedTransportFailure = true;
                      throw Object.assign(new Error('injected_deployment_read_transport_failure'), {
                        code: 'ECONNRESET',
                      });
                    }
                    return Reflect.apply(target.query, target, args);
                  };
                },
              });
              return fn(connection);
            }, lockTimeoutMs)) as typeof source.tx;
        },
      );
      assert(injectedTransportFailure);
      assert.equal(outcome.completedRounds, 2);
      assert.deepEqual(
        transientPages.map(({ tenantId, round, status }) => [tenantId, round, status]),
        [
          [runner.tenantId, 1, 'completed'],
          [other.tenantId, 1, 'failed'],
          [runner.tenantId, 2, 'completed'],
          [other.tenantId, 2, 'completed'],
        ],
      );
      assert.deepEqual(transientPages[1], {
        tenantId: other.tenantId,
        round: 1,
        status: 'failed',
        completion: 'uncertain',
        restartPass: true,
        code: 'retirement_batch_blocked',
      });
      assert.deepEqual(retirementAnchor(await journalPeer.readLatest()), scheduledHead);
    } finally {
      source.tx = originalTx;
    }

    if (process.env.SCOPED_RESTORE_REPORT)
      await writeFile(
        process.env.SCOPED_RESTORE_REPORT,
        JSON.stringify(
          {
            version: 1,
            scope: 'synthetic-offline-report-retirement',
            passed: true,
            authenticatedMaintenance: 'database-owner-login',
            journalIntentConfirmed: true,
            appendAckLoss: true,
            atomicRollback: true,
            commitAckLoss: true,
            exactDuplicate: true,
            olderTerminalBackup: true,
            missingTargetAtomicRollback: true,
            cursorCollisionAtomicRollback: true,
            incompleteRetiredTargetJournalDenied: true,
            independentFrozenJournal: true,
            referencePostgresJournal: {
              version: 1,
              separateCluster: true,
              committedIntentReopened: true,
              competingWriterDeniedWhileFrozen: true,
              exactOlderBackupReconciled: true,
            },
            unchangedReceipt: true,
            exactCursorIds: true,
            staleCompletionNoRevival: true,
            builtinReportRetirement: true,
            citationReportRetirementAndOldBackup: true,
            citationRetiredResultNull: true,
            tenantDenial: true,
            maintenanceRoleDenial: true,
            independentEffectCount: 1,
            independentDispatchCount: 1,
            retirementBatch: {
              version: 1,
              boundedDiscovery: true,
              databaseClockCutoff: true,
              explicitTenantIsolation: true,
              cursorScopeAndFairProgress: true,
              pendingIntentRecovery: true,
              journalCapacityFailsClosed: true,
              exactRetry: true,
              restoreReconciled: true,
              retiredReports: 6,
              deferredReports: 1,
              excludedReports: 5,
              recoveredIntents: 2,
              pageLimit: 2,
            },
            productionRetentionPolicy: {
              version: 1,
              pendingIntentRecovered: true,
              freshCutoffDenied: true,
              wrongBatchDurationDenied: true,
              eligibleFreshRetired: true,
              independentJournalIntents: 2,
            },
            retirementSchedule: {
              version: 1,
              boundPolicyRequired: true,
              duplicateWindowDenied: true,
              fairTenantPages: true,
              uncertainIntentRecovered: true,
              freshReportPreserved: true,
              leaseLossStopsNewPages: true,
              missingSessionLockStopsNewPages: true,
              partialWindowContinuation: true,
              absentPolicyRejected: true,
              bindingDriftStopsPages: true,
              restartNoAdditionalIntents: true,
              retiredReports: scheduleIds.length,
            },
            physicalErasure: false,
            externalJournalQualified: false,
            automaticRestoreGate: false,
          },
          null,
          2,
        ) + '\n',
        { flag: 'wx', mode: 0o600 },
      );
  },
);
