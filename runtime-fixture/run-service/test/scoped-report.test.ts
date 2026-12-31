import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import type { Client } from '@temporalio/client';
import { Store } from '../../src/store';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import { digest, workflowId, type Principal } from '../../src/contracts';
import { buildReport } from '../../src/document-report';
import { RunService } from '../src/service';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';
import { dispatcher } from '../src/dispatch';
import { captureQualityCase, qualityCaptureEnabled } from './scoped-quality-observation';

const database = process.env.SCOPED_REPORT_TEST_DATABASE_URL;
const { runClient }: typeof import('../client.mjs') = createRequire(resolve('package.json'))(
  '@isnt/contracts/shared-run',
);
async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}
function principal(tenantId: Principal['tenantId'], actorId: string, role: Principal['role']) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    entry: {
      tenantId,
      actorId,
      role,
      expiresAt: Date.now() + 180000,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
    },
  };
}
const submission = (text = 'Record: record-001\nObserved value: synthetic original') => ({
  version: 1 as const,
  requestId: randomUUID(),
  workflow: 'document-report' as const,
  input: { sourceId: 'inspection-note-1', text },
});

test(
  'a background document report shares admission, scoped replay and recovery without an effect ledger',
  { skip: !database, timeout: 30000 },
  async (t) => {
    const store = new Store(database!, 'scoped');
    t.after(() => store.close());
    const service = new RunService(store);
    await service.init();
    const owner = principal('document-unit_41', 'report-owner', 'runner'),
      reviewer = principal('document-unit_41', 'report-reviewer', 'reviewer'),
      peer = principal('document-unit_41', 'report-peer', 'runner'),
      outside = principal('west-customer-9', 'report-outside', 'reviewer');
    const auth = createBearerAuth(
      JSON.stringify([owner, reviewer, peer, outside].map((person) => person.entry)),
    );
    const api = createRunApi(service, { auth });
    const origin = await listen(api);
    t.after(() => close(api));
    const headless = runClient(origin, { bearerToken: owner.token }),
      chat = runClient(origin, { bearerToken: owner.token, entry: 'chat' }),
      review = runClient(origin, { bearerToken: reviewer.token });
    const directory = await mkdtemp(join(tmpdir(), 'isnt-report-'));
    const db = join(directory, 'destination.sqlite');
    const target = destination(db, ['document-unit_41', 'west-customer-9']);
    const targetUrl = await listen(target.server);
    t.after(async () => {
      target.close();
      await close(target.server);
      await rm(directory, { recursive: true, force: true });
    });
    const methods: string[] = [];
    let qualityRun: string | undefined;
    const qualityReads: {
      runId: string;
      method: string;
      path: string;
      status: number;
      record: unknown;
    }[] = [];
    const recordRead = (
      req: import('node:http').IncomingMessage,
      status: number,
      record: unknown,
    ) => {
      if (qualityCaptureEnabled && qualityRun)
        qualityReads.push({
          runId: qualityRun,
          method: req.method ?? '',
          path: req.url ?? '',
          status,
          record,
        });
    };
    let unavailable = false;
    const gate = createServer((req, res) => {
      void (async () => {
        methods.push(req.method + ' ' + req.url);
        if (req.method !== 'GET' || req.url !== '/records/document-unit_41/record-001') {
          res.writeHead(403).end();
          return;
        }
        if (unavailable) {
          recordRead(req, 503, null);
          res.writeHead(503).end();
          return;
        }
        const response = await fetch(targetUrl + req.url, {
          redirect: 'error',
          signal: AbortSignal.timeout(2000),
        });
        const body = await response.text();
        if (qualityCaptureEnabled) recordRead(req, response.status, JSON.parse(body));
        res.writeHead(response.status, { 'content-type': 'application/json' }).end(body);
      })().catch(() => res.destroy());
    });
    const gateUrl = await listen(gate);
    t.after(() => close(gate));
    await store.bindExecutor('127.0.0.1:7233', 'report-qualification', gateUrl);
    const base = activities(store, gateUrl);
    let hold = false;
    const starts: string[] = [];
    const temporal = {
      withDeadline: (_deadline: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_signal: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { workflowId: string; args: [string, string] }) {
          assert.equal(name, 'documentReport');
          const [id, sourceDigest] = options.args;
          const { input } = await store.getReport(id);
          assert.equal(options.workflowId, workflowId(input));
          assert.equal(sourceDigest, input.sourceDigest);
          // Only the run ID and digest cross the scheduling boundary; source text stays in Postgres.
          assert.equal(options.args.length, 2);
          assert.equal(JSON.stringify(options.args).includes(input.command.source.text), false);
          starts.push(id);
          if (hold) return;
          if (qualityCaptureEnabled && qualityRun)
            throw new Error('quality_capture_concurrent_report');
          qualityRun = id;
          try {
            await base.documentReport(id, sourceDigest);
          } finally {
            qualityRun = undefined;
          }
          throw new Error('lost controlled scheduling acknowledgment');
        },
      },
    } as unknown as Client;
    const dispatch = dispatcher(service, temporal);
    const original = submission(),
      receipt = await headless.submit(original);
    assert(!Object.hasOwn(receipt, 'operationId'));
    assert.equal(receipt.links.commands, `/v1/runs/${receipt.id}/commands`);
    assert.deepEqual(await chat.submit(original), receipt);
    await assert.rejects(
      headless.submit({ ...original, input: { ...original.input, text: 'different' } }),
      { status: 409 },
    );
    await assert.rejects(
      headless.submit({
        version: 1,
        requestId: original.requestId,
        workflow: 'synthetic-update',
        input: { value: 'different workload', scenario: 'normal' },
      }),
      { status: 409 },
    );
    await assert.rejects(review.submit(submission()), { status: 403 });
    for (const person of [peer, outside]) {
      const denied = runClient(origin, { bearerToken: person.token });
      await assert.rejects(denied.get(receipt.id), { status: 404 });
      assert.equal((await denied.events(receipt.id)).status, 404);
      assert.deepEqual((await denied.list()).runs, []);
    }
    assert.equal((await headless.get(receipt.id)).status, 'queued');
    assert.equal((await review.list()).runs[0]?.definition, 'document-report@1');
    await assert.rejects(
      review.command(receipt.id, {
        version: 1,
        type: 'review.decide',
        requestId: randomUUID(),
        proposalDigest: 'a'.repeat(64),
        decision: 'approve',
      }),
      { status: 403 },
    );
    await dispatch();
    const complete = await headless.get(receipt.id);
    assert.equal(complete.status, 'succeeded');
    assert.equal(complete.terminal, true);
    assert.equal(complete.review, undefined);
    assert.equal(complete.operationId, undefined);
    assert.equal(complete.outcome?.kind, 'document-report');
    if (complete.outcome?.kind !== 'document-report') assert.fail('missing report');
    assert.equal(complete.outcome.report.status, 'matched');
    assert.equal(complete.outcome.report.sourceDigest, digest(original.input));
    assert.deepEqual(await review.get(receipt.id), complete);
    assert.deepEqual(methods, ['GET /records/document-unit_41/record-001']);
    const { input } = await store.getReport(receipt.id);
    await base.documentReport(receipt.id, input.sourceDigest);
    assert.equal(methods.length, 1);
    assert.equal(
      (
        await store.pool.query('SELECT delivery_status FROM runtime_outbox WHERE reference_id=$1', [
          receipt.id,
        ])
      ).rows[0].delivery_status,
      'applied',
    );
    const stream = await (await review.events(receipt.id)).text();
    assert.match(stream, /report_started/);
    assert.match(stream, /succeeded/);
    const last = Number([...stream.matchAll(/^id: (\d+)$/gm)].at(-1)![1]);
    assert.equal(await (await review.events(receipt.id, { after: last })).text(), '');
    const changed = await headless.submit(submission('Record: record-001\nObserved value: other'));
    const bad = await headless.submit(
      submission('Record: record-002\nObserved value: synthetic original'),
    );
    await dispatch();
    for (const [run, status] of [
      [changed, 'difference'],
      [bad, 'needs_evidence'],
    ] as const) {
      const result = (await headless.get(run.id)).outcome;
      assert.equal(result?.kind, 'document-report');
      if (result?.kind === 'document-report') assert.equal(result.report.status, status);
    }
    assert.equal(methods.length, 2, 'ambiguous input must not cause a lookup');
    for (const text of ['文'.repeat(4096), '\u0001'.repeat(4096)]) {
      const bounded = await headless.submit(submission(text));
      await dispatch();
      const outcome = (await headless.get(bounded.id)).outcome;
      assert.equal(outcome?.kind, 'document-report');
      if (outcome?.kind === 'document-report')
        assert.equal(outcome.report.status, 'needs_evidence');
    }
    for (const text of ['invalid\u0000text', 'invalid\ud800text'])
      await assert.rejects(headless.submit(submission(text)), { status: 400 });
    assert.equal(methods.length, 2);
    unavailable = true;
    const missing = await headless.submit(submission());
    await dispatch();
    const missingOutcome = (await headless.get(missing.id)).outcome;
    assert.equal(missingOutcome?.kind, 'document-report');
    if (missingOutcome?.kind === 'document-report')
      assert.equal(missingOutcome.report.status, 'record_unavailable');
    unavailable = false;
    const recover = await headless.submit(submission());
    const recoverInput = (await store.getReport(recover.id)).input;
    await assert.rejects(store.claimReport(recover.id, '0'.repeat(64)), /report_binding_invalid/);
    const stale = await store.claimReport(recover.id, recoverInput.sourceDigest);
    const fresh = await store.claimReport(recover.id, recoverInput.sourceDigest);
    assert(!stale.terminal && !fresh.terminal);
    await assert.rejects(
      store.finishReport(
        stale.input,
        stale.epoch,
        buildReport(stale.input, { recordId: 'record-001', value: 'stale' }),
      ),
      /stale_report_completion/,
    );
    await store.finishReport(
      fresh.input,
      fresh.epoch,
      buildReport(fresh.input, { recordId: 'record-001', value: 'synthetic original' }),
    );
    await dispatch();
    assert.equal((await headless.get(recover.id)).status, 'succeeded');
    const expired = await headless.submit(submission());
    hold = true;
    await dispatch();
    await store.pool.query(
      "UPDATE runtime_runs SET input=jsonb_set(input,'{expiresAt}',to_jsonb($2::bigint)) WHERE id=$1",
      [expired.id, Date.now() - 1],
    );
    await store.pool.query(
      'UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE reference_id=$1',
      [expired.id],
    );
    await dispatch();
    assert.equal((await headless.get(expired.id)).status, 'refused');
    assert.equal(starts.filter((id) => id === expired.id).length, 1);
    const reopened = new Store(database!, 'scoped');
    t.after(() => reopened.close());
    const freshService = new RunService(reopened);
    await freshService.init();
    assert.deepEqual(await freshService.snapshot(receipt.id, owner.entry), complete);
    const count = await store.pool.query(
      `SELECT (SELECT count(*)::int FROM runtime_runs) AS runs,(SELECT count(*)::int FROM runtime_effects) AS effects,(SELECT count(*)::int FROM runtime_proposals) AS proposals,(SELECT count(*)::int FROM runtime_decisions) AS decisions`,
    );
    assert.deepEqual(count.rows[0], { runs: 8, effects: 0, proposals: 0, decisions: 0 });
    const sqlite = new DatabaseSync(db, { readOnly: true });
    try {
      assert.equal(sqlite.prepare('SELECT count(*) AS n FROM writes').get()!.n, 0);
      assert.equal(sqlite.prepare('SELECT count(*) AS n FROM dispatches').get()!.n, 0);
      if (qualityCaptureEnabled) {
        for (const [caseId, run] of [
          ['report-matched', receipt],
          ['report-difference', changed],
          ['report-ambiguous', bad],
          ['report-unavailable', missing],
        ] as const) {
          const saved = await store.getReport(run.id),
            snapshot = await headless.get(run.id);
          const ledger = (
            await store.pool.query(
              `SELECT
            (SELECT count(*)::int FROM runtime_effects WHERE run_id=$1) AS effects,
            (SELECT count(*)::int FROM runtime_proposals WHERE run_id=$1) AS proposals,
            (SELECT count(*)::int FROM runtime_decisions WHERE run_id=$1) AS decisions`,
              [run.id],
            )
          ).rows[0];
          await captureQualityCase(caseId, {
            runId: run.id,
            input: saved.input.command.source,
            sourceDigest: saved.input.sourceDigest,
            persistedResult: saved.result,
            snapshot,
            reads: qualityReads.filter((r) => r.runId === run.id),
            ledger,
            destination: {
              writes: sqlite.prepare('SELECT count(*) AS n FROM writes').get()!.n,
              dispatches: sqlite.prepare('SELECT count(*) AS n FROM dispatches').get()!.n,
            },
          });
        }
      }
    } finally {
      sqlite.close();
    }
    assert(methods.every((method) => method === 'GET /records/document-unit_41/record-001'));
  },
);
