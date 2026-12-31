import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import type { Client } from '@temporalio/client';
import { activities } from '../../src/activities';
import { destination } from '../../src/destination';
import { Store } from '../../src/store';
import { workflowId, type Principal, type WorkflowInput } from '../../src/contracts';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';
import { dispatcher } from '../src/dispatch';
import { RunService } from '../src/service';

const scopedUrl = process.env.SCOPED_RUN_TEST_DATABASE_URL;
const fixtureUrl = process.env.FIXTURE_RUN_TEST_DATABASE_URL;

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
function credential(tenantId: Principal['tenantId'], actorId: string, role: Principal['role']) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    entry: {
      tenantId,
      actorId,
      role,
      expiresAt: Date.now() + 120_000,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
    },
  };
}

test(
  'scoped HTTP admission, revision, independent review and duplicate writes use one durable effect',
  { skip: !scopedUrl, timeout: 30_000 },
  async (t) => {
    const store = new Store(scopedUrl!, 'scoped');
    t.after(() => store.close());
    const service = new RunService(store);
    await service.init();
    const otherProfile = new Store(scopedUrl!);
    try {
      await assert.rejects(otherProfile.init(), /runtime_database_profile_mismatch/);
    } finally {
      await otherProfile.close();
    }

    const directory = await mkdtemp(join(tmpdir(), 'scoped-run-effect-'));
    const target = destination(join(directory, 'destination.sqlite'), [
      'enterprise-north_17',
      'customer-2',
    ]);
    const targetUrl = await listen(target.server);
    t.after(async () => {
      target.close();
      await close(target.server);
      await rm(directory, { recursive: true, force: true });
    });
    const base = activities(store, targetUrl);

    // Controlled Temporal delivery: the real dispatcher calls a fake workflow client,
    // which invokes the actual native activities. No Temporal server/history is tested here.
    let current: WorkflowInput | undefined;
    const deliveries: string[] = [];
    const temporal = {
      withDeadline: (_: number, fn: () => Promise<unknown>) => fn(),
      withAbortSignal: (_: AbortSignal, fn: () => Promise<unknown>) => fn(),
      workflow: {
        async start(name: string, options: { workflowId: string; args: [WorkflowInput] }) {
          assert.equal(name, 'reviewedUpdate');
          assert.equal(options.workflowId, workflowId(options.args[0]));
          assert.equal(current, undefined);
          current = options.args[0];
          await base.prepare(current);
          deliveries.push('start');
        },
        getHandle(id: string) {
          assert(current);
          assert.equal(id, workflowId(current));
          return {
            async executeUpdate(name: string, options: { args: [string]; updateId: string }) {
              assert(current);
              const [commandId] = options.args;
              assert.equal(options.updateId, commandId);
              deliveries.push(name);
              if (name === 'reviseProposal') {
                current = await base.revise(current, commandId);
                return current.proposalDigest;
              }
              assert.equal(name, 'reviewDecision');
              return base.decide(current, commandId);
            },
          };
        },
      },
    } as unknown as Client;
    const dispatch = dispatcher(service, temporal);
    const runner = credential('enterprise-north_17', 'alice', 'runner');
    const reviewer = credential('enterprise-north_17', 'bob', 'reviewer');
    const otherRunner = credential('enterprise-north_17', 'dana', 'runner');
    const otherReviewer = credential('enterprise-north_17', 'eve', 'reviewer');
    const crossTenant = credential('customer-2', 'chris', 'reviewer');
    const selfReviewer = credential('enterprise-north_17', 'alice', 'reviewer');
    const auth = createBearerAuth(
      JSON.stringify(
        [runner, reviewer, otherRunner, otherReviewer, crossTenant, selfReviewer].map(
          (value) => value.entry,
        ),
      ),
    );
    const server = createRunApi(service, { auth });
    const url = await listen(server);
    t.after(() => close(server));
    const request = (
      path: string,
      token?: string,
      body?: object,
      extraHeaders?: Record<string, string>,
    ) =>
      fetch(url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      });
    const json = async (path: string, token: string, expected: number, body?: object) => {
      const response = await request(path, token, body);
      assert.equal(response.status, expected, `${response.status} for ${path}`);
      return response.json();
    };
    const command = {
      version: 1,
      requestId: randomUUID(),
      workflow: 'synthetic-update',
      input: { value: 'original proposal', scenario: 'commit_then_hold' },
    } as const;
    assert.equal((await request('/v1/runs', undefined, command)).status, 401);
    assert.equal(
      (await request('/v1/runs', runner.token, command, { 'x-fixture-identity': 'runner-a' }))
        .status,
      403,
    );
    await json('/v1/runs', reviewer.token, 403, command);
    await json('/v1/runs', runner.token, 403, {
      version: 1,
      requestId: randomUUID(),
      workflow: 'document-review',
      input: { fixture: 'ready' },
    });
    const { runClient }: typeof import('../client.mjs') = createRequire(resolve('package.json'))(
      '@isnt/contracts/shared-run',
    );
    const ownerClient = runClient(url, { bearerToken: runner.token });
    const admitted = await json('/v1/chat/commands', runner.token, 202, command);
    assert.deepEqual(await ownerClient.submit(command), admitted);
    await json('/v1/runs', otherRunner.token, 409, command);
    await json('/v1/runs', runner.token, 409, {
      ...command,
      input: { ...command.input, value: 'changed payload' },
    });
    const runPath = `/v1/runs/${admitted.id}`;
    await dispatch();
    assert.deepEqual(deliveries, ['start']);
    assert(current);
    const original = current;
    for (const denied of [otherRunner, crossTenant]) {
      await json(runPath, denied.token, 404);
      await json(`${runPath}/events?after=0`, denied.token, 404);
    }
    const before = await json(runPath, reviewer.token, 200);
    assert.equal(before.status, 'awaiting_review');
    assert.equal(before.review.proposalRevision, 1);
    assert.equal(before.review.value, command.input.value);
    assert.equal(before.review.operationId, admitted.operationId);
    assert.equal(before.review.proposalDigest, original.proposalDigest);
    await assert.rejects(base.write(original), /effect_not_authorized/);
    const revision = {
      version: 1,
      type: 'proposal.revise',
      requestId: randomUUID(),
      expectedDigest: before.review.proposalDigest,
      nextValue: 'reviewed replacement',
    };
    const commandsPath = `${runPath}/commands`;
    await json(commandsPath, reviewer.token, 403, revision);
    await json(commandsPath, otherRunner.token, 404, revision);
    const revised = await json(commandsPath, runner.token, 202, revision);
    assert.deepEqual(await json(commandsPath, runner.token, 200, revision), revised);
    await json(commandsPath, runner.token, 409, {
      ...revision,
      nextValue: 'unapproved replacement',
    });
    const staleApproval = {
      version: 1,
      type: 'review.decide',
      requestId: randomUUID(),
      proposalDigest: before.review.proposalDigest,
      decision: 'approve',
    };
    await json(commandsPath, reviewer.token, 409, staleApproval);
    const pendingRevision = await json(runPath, reviewer.token, 200);
    await json(commandsPath, reviewer.token, 409, {
      ...staleApproval,
      requestId: randomUUID(),
      proposalDigest: pendingRevision.review.proposalDigest,
    });
    await dispatch();
    assert.deepEqual(deliveries, ['start', 'reviseProposal']);
    assert(current);
    const amended = current;
    const after = await json(runPath, reviewer.token, 200);
    assert.equal(after.review.tenantId, 'enterprise-north_17');
    assert.equal(after.review.proposalRevision, 2);
    assert.equal(after.review.value, revision.nextValue);
    assert.equal(after.review.recordId, 'record-001');
    assert.equal(after.review.safety, 'idempotent');
    assert.equal(after.review.scenario, 'commit_then_hold');
    assert.equal(after.review.proposalDigest, amended.proposalDigest);
    assert.notEqual(after.review.proposalDigest, before.review.proposalDigest);
    assert.notEqual(after.review.operationId, before.review.operationId);
    await json(commandsPath, reviewer.token, 409, staleApproval);
    await assert.rejects(base.write(original), /input_mismatch/);
    await assert.rejects(base.write(amended), /effect_not_authorized/);
    assert.deepEqual(await json(`${commandsPath}/${revised.commandId}`, runner.token, 200), {
      version: 1,
      commandId: revised.commandId,
      result: { status: 'applied' },
      delivery: { status: 'applied', attempts: 1 },
    });
    const approval = {
      ...staleApproval,
      requestId: randomUUID(),
      proposalDigest: after.review.proposalDigest,
    };
    await json(commandsPath, selfReviewer.token, 403, approval);
    await json(commandsPath, runner.token, 403, approval);
    const approved = await json(commandsPath, reviewer.token, 202, approval);
    assert.deepEqual(await json(commandsPath, reviewer.token, 200, approval), approved);
    await json(commandsPath, otherReviewer.token, 409, approval);
    await json(`${commandsPath}/${approved.commandId}`, crossTenant.token, 404);
    await dispatch();
    assert.deepEqual(deliveries, ['start', 'reviseProposal', 'reviewDecision']);
    assert.deepEqual(await store.pending(), []);
    assert.deepEqual(await json(`${commandsPath}/${approved.commandId}`, reviewer.token, 200), {
      version: 1,
      commandId: approved.commandId,
      result: { status: 'applied' },
      delivery: { status: 'applied', attempts: 1 },
    });

    // Destination commits before acknowledgment, so the real activity times out and recovers
    // by reading the bound receipt. A second execution must use that persisted result.
    const first = await base.write(amended);
    assert.equal(first.status, 'succeeded');
    if (first.status !== 'succeeded') assert.fail('missing independent destination receipt');
    assert.equal(first.receipt.value, revision.nextValue);
    assert.equal(first.receipt.tenantId, 'enterprise-north_17');
    assert.equal(first.receipt.operationId, after.review.operationId);
    const projectionRows = async () =>
      (
        await store.pool.query<{ id: string; source_key: string; type: string }>(
          'SELECT id,source_key,type FROM runtime_events WHERE run_id=$1 ORDER BY id',
          [amended.runId],
        )
      ).rows;
    const persistedBeforeFailure = await projectionRows();
    assert.equal(persistedBeforeFailure.at(-1)?.source_key, 'effect/result');
    const priorCursor = persistedBeforeFailure.at(-1)!.id;
    const interrupted = await request(`${runPath}/events?after=0`, runner.token);
    assert.equal(interrupted.status, 200);
    const stream = interrupted.body!.getReader();
    let prefix = '';
    const decoder = new TextDecoder();
    try {
      while (
        !prefix.includes(`id: ${priorCursor}\nevent: run_event\n`) ||
        !prefix.endsWith('\n\n')
      ) {
        const chunk = await stream.read();
        assert(!chunk.done, 'stream closed before committed effect event');
        prefix += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await stream.cancel();
    }
    assert.deepEqual(
      [...prefix.matchAll(/^id: (\d+)$/gm)].map((m) => m[1]),
      persistedBeforeFailure.map((row) => row.id),
    );
    const lastData = JSON.parse(prefix.trimEnd().split('\n').at(-1)!.slice('data: '.length));
    assert.equal(persistedBeforeFailure.at(-1)?.type, 'effect_reconciled');
    assert.equal(lastData.type, 'effect_reconciled');
    assert.equal(lastData.subject, undefined);

    // Inject a real PostgreSQL projection insertion error in this disposable
    // fixture. An independent sequence advances despite transaction rollback,
    // so only the first exact terminal insertion fails. No runtime timing or
    // destination semantics are altered.
    assert.match(amended.runId, /^[a-f0-9-]{36}$/);
    await store.pool.query(`CREATE SEQUENCE fixture_terminal_projection_attempt;
      CREATE FUNCTION fixture_terminal_projection_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
      IF nextval('fixture_terminal_projection_attempt') = 1 THEN
        RAISE EXCEPTION 'fixture_terminal_projection_failure';
      END IF;
      RETURN NEW;
      END $$;
      CREATE TRIGGER fixture_terminal_projection_failure BEFORE INSERT ON runtime_events
      FOR EACH ROW WHEN (NEW.run_id='${amended.runId}'::uuid AND NEW.source_key='terminal')
      EXECUTE FUNCTION fixture_terminal_projection_failure();`);
    try {
      await assert.rejects(
        base.transition(amended, first.status, first),
        /fixture_terminal_projection_failure/,
      );
      assert.deepEqual(await projectionRows(), persistedBeforeFailure);
      const rolledBack = await store.get(amended.runId);
      assert.equal(rolledBack.status, 'approved');
      assert.equal(rolledBack.current_digest, amended.proposalDigest);
      assert.equal(rolledBack.result, null);
      assert.equal((await ownerClient.get(amended.runId)).terminal, false);
      assert.deepEqual(await base.write(amended), first);
      await base.transition(amended, first.status, first);
      await base.transition(amended, first.status, first);
      const projectionAttempts = await store.pool.query(
        'SELECT last_value::text FROM fixture_terminal_projection_attempt',
      );
      assert.equal(projectionAttempts.rows[0].last_value, '2');
    } finally {
      await store.pool.query(`DROP TRIGGER fixture_terminal_projection_failure ON runtime_events;
        DROP FUNCTION fixture_terminal_projection_failure(); DROP SEQUENCE fixture_terminal_projection_attempt;`);
    }
    const persistedAfterRetry = await projectionRows();
    assert.deepEqual(persistedAfterRetry.slice(0, -1), persistedBeforeFailure);
    assert.equal(persistedAfterRetry.at(-1)?.source_key, 'terminal');
    assert.equal(persistedAfterRetry.at(-1)?.type, 'succeeded');
    const replay = await request(`${runPath}/events`, runner.token, undefined, {
      'Last-Event-ID': priorCursor,
    });
    assert.equal(replay.status, 200);
    const replayed = await replay.text();
    assert.deepEqual(
      [...replayed.matchAll(/^id: (\d+)$/gm)].map((m) => m[1]),
      [persistedAfterRetry.at(-1)!.id],
    );
    const data = JSON.parse(replayed.trimEnd().split('\n').at(-1)!.slice('data: '.length));
    assert.equal(data.type, 'succeeded');
    assert.equal(data.subject, 'run');
    assert.equal(data.runId, amended.runId);
    assert.deepEqual(await base.write(amended), first);
    const stats = async (id: string) => {
      const response = await fetch(`${targetUrl}/stats/enterprise-north_17/${id}`);
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual(await stats(original.operationId), { effects: 0, dispatches: 0 });
    assert.deepEqual(await stats(amended.operationId), { effects: 1, dispatches: 1 });
    const persisted = await store.pool.query(
      'SELECT principal, action FROM runtime_audit WHERE run_id=$1 ORDER BY id',
      [amended.runId],
    );
    assert.deepEqual(
      persisted.rows.filter((row) => row.action === 'admit').map((row) => row.principal.actorId),
      ['alice'],
    );
    assert.deepEqual(
      persisted.rows.filter((row) => row.action === 'revise').map((row) => row.principal.actorId),
      ['alice'],
    );
    assert.deepEqual(
      persisted.rows.filter((row) => row.action === 'approve').map((row) => row.principal.actorId),
      ['bob'],
    );
    const recorded = await fetch(`${targetUrl}/effects/enterprise-north_17/${amended.operationId}`);
    assert.equal(recorded.status, 200);
    assert.deepEqual(await recorded.json(), first.receipt);
    assert.equal(
      (await fetch(`${targetUrl}/effects/customer-2/${amended.operationId}`)).status,
      404,
    );
    assert.deepEqual(
      await (await fetch(`${targetUrl}/stats/customer-2/${amended.operationId}`)).json(),
      { effects: 0, dispatches: 0 },
    );
    assert.equal((await fetch(`${targetUrl}/records/not-enrolled/record-001`)).status, 404);
    const reopened = new Store(scopedUrl!, 'scoped');
    t.after(() => reopened.close());
    const replacement = new RunService(reopened);
    await replacement.init();
    const reader = createRunApi(replacement, { auth });
    const readUrl = await listen(reader);
    t.after(() => close(reader));
    const resumed = runClient(readUrl, { bearerToken: runner.token });
    const complete = await resumed.get(admitted.id);
    assert.equal(complete.status, 'succeeded');
    assert.equal(complete.terminal, true);
    assert.equal(complete.review, undefined);
    assert.deepEqual(complete.outcome, { kind: 'effect-receipt', receipt: first.receipt });
    const events = async (afterId = 0) => {
      const response = await resumed.events(admitted.id, {
        after: afterId,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      return [...(await response.text()).matchAll(/^id: (\d+)$/gm)].map((match) =>
        Number(match[1]),
      );
    };
    const cursor = await events();
    assert(cursor.length >= 5);
    assert.deepEqual(await events(cursor[0]), cursor.slice(1));
    assert.deepEqual(await events(cursor.at(-1)), []);
    await dispatch();
    assert.deepEqual(deliveries, ['start', 'reviseProposal', 'reviewDecision']);
    assert.deepEqual(await stats(amended.operationId), { effects: 1, dispatches: 1 });

    current = undefined;
    const additional = await resumed.submit({ ...command, requestId: randomUUID() });
    await dispatch();
    const reviewing = runClient(readUrl, { bearerToken: reviewer.token });
    const proposal = (await reviewing.get(additional.id)).review;
    assert(proposal);
    await reviewing.command(additional.id, {
      version: 1,
      type: 'review.decide',
      requestId: randomUUID(),
      proposalDigest: proposal.proposalDigest,
      decision: 'reject',
    });
    await dispatch();
    const refused = await resumed.get(additional.id);
    assert.equal(refused.terminal, true);
    assert.deepEqual(refused.outcome, { kind: 'refusal', reason: 'review_rejected' });
    assert.deepEqual(await stats(proposal.operationId), { effects: 0, dispatches: 0 });
  },
);

test('initializing a fixture database as scoped fails closed', { skip: !fixtureUrl }, async (t) => {
  const fixture = new Store(fixtureUrl!);
  const scoped = new Store(fixtureUrl!, 'scoped');
  t.after(() => fixture.close());
  t.after(() => scoped.close());
  await fixture.init();
  await assert.rejects(scoped.init(), /runtime_database_profile_mismatch/);
});
