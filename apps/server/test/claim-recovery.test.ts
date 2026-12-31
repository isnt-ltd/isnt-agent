import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
import { createApi } from '../src/http.js';
import { MemoryStore } from '../src/memory-store.js';
import { PostgresStore } from '../src/postgres-store.js';
import { localDatabaseUrl, migrate } from '../src/migrate.js';
import { loadPublicModelProfile } from '../src/public-model-profile.js';
import { TurnRunner } from '../src/runner.js';
import type { Store } from '../src/types.js';
import { createLocalTools } from '@isnt/tools';

const databaseUrl = process.env.TEST_DATABASE_URL;
for (const backend of ['memory', 'postgres'] as const) {
  test(backend + ': HTTP claim fault recovery and terminal settlement', {skip: backend === 'postgres' && !databaseUrl}, async () => {
    let store: Store;
    let cleanup = async () => {};
    if (backend === 'postgres') {
      const connectionString = localDatabaseUrl(databaseUrl);
      const admin = new pg.Pool({connectionString});
      const schema = 'claim_test_' + randomUUID().replaceAll('-', '');
      await admin.query('CREATE SCHEMA ' + schema);
      const postgres = new PostgresStore({connectionString, options: '-c search_path=' + schema, max: 8});
      cleanup = async () => {await postgres.close(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();};
      await migrate(postgres.pool); await postgres.acquireOwnership();
      store = postgres;
    } else store = new MemoryStore();
    const claim = store.claimTurn.bind(store);
    const settle = store.failUnstartedTurn.bind(store);
    const create = store.createTurn.bind(store);
    const attempts = new Map<string, number>();
    const executions = new Map<string, number>();
    let toolExecutions = 0;
    let releaseClaim: () => void = () => {};
    const claimGate = new Promise<void>(resolve => {releaseClaim = resolve;});
    let settlementAttempts = 0;
    store.createTurn = async (...args) => {
      const result = await create(...args);
      if (args[1] === 'orphan' && result.created) throw new Error('controlled lost admission acknowledgement');
      return result;
    };
    store.failUnstartedTurn = async id => {
      if ((await store.getTurn(id)).message === 'persistent') {
        settlementAttempts++;
        if (settlementAttempts === 1) throw new Error('controlled settlement fault');
        if (settlementAttempts === 2) {
          await settle(id);
          throw new Error('controlled lost settlement acknowledgement');
        }
      }
      await settle(id);
    };
    store.claimTurn = async id => {
      const turn = await store.getTurn(id);
      const attempt = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, attempt);
      if (turn.message === 'pre-claim' && attempt === 1) throw new Error('controlled pre-claim fault');
      if (turn.message === 'lost-ack' && attempt === 1) {
        assert(await claim(id));
        throw new Error('controlled lost claim acknowledgement');
      }
      if (turn.message === 'cancel-inflight' && attempt === 1) {
        const claimed = await claim(id);
        await claimGate;
        return claimed;
      }
      if (turn.message === '/tool ocr_document' && turn.review?.status === 'approved' && attempt === 2) {
        assert(await claim(id));
        throw new Error('controlled lost approved tool claim acknowledgement');
      }
      if (turn.message === 'persistent' || turn.message === 'cancel') throw new Error('controlled repeated claim fault');
      return claim(id);
    };
    const tools = createLocalTools({ocrAdapter: {id: 'claim-fixture', offline: true, recognizePng: async () => 'fixture'}});
    const runner = new TurnRunner(store, {maxConcurrent: 1,
      toolExecutor: {...tools, execute: async (...args) => {toolExecutions++; return tools.execute(...args);}},
      reviewEnabled: true, run: async ({turn, emit}) => {
      executions.set(turn.id, (executions.get(turn.id) ?? 0) + 1);
      await emit('once');
    }});
    assert.deepEqual(await store.recover(), []);
    runner.startQueueRecovery();
    const server = createApi({store, runner, pollMs: 2});
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const address = server.address(); assert(address && typeof address !== 'string');
      const base = 'http://127.0.0.1:' + address.port;
      const post = (path: string, value: unknown) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)});
      async function admit(message: string, duplicates = 1) {
        const s = await post('/api/sessions', {}); assert.equal(s.status, 201);
        const {id: session} = await s.json() as {id: string};
        const payload = {message, requestId: 'same-key'};
        const responses = await Promise.all(Array.from({length: duplicates}, () => post('/api/sessions/' + session + '/turns', payload)));
        assert.equal(responses.filter(r => r.status === 202).length, 1);
        const ids = await Promise.all(responses.map(async r => (await r.json() as {id: string}).id));
        assert.equal(new Set(ids).size, 1);
        return ids[0]!;
      }
      async function final(id: string) {
        for (let i = 0; i < 350; i++) {
          const turn = await store.getTurn(id);
          if (['completed', 'failed', 'cancelled'].includes(turn.status)) return turn;
          await pause(10);
        }
        assert.fail('Turn stuck in ' + (await store.getTurn(id)).status + ' after ' + attempts.get(id) + ' claim attempts');
      }
      const before = await admit('pre-claim');
      assert.equal((await final(before)).status, 'completed');
      assert.equal(executions.get(before), 1);
      const lost = await admit('lost-ack', 8);
      assert.equal((await final(lost)).status, 'failed');
      assert.equal(executions.get(lost), undefined);
      const persistent = await admit('persistent');
      const healthy = await admit('healthy');
      assert.equal((await final(healthy)).status, 'completed');
      assert.equal((await store.getTurn(persistent)).status, 'queued', 'backoff gives healthy turns access to capacity');
      assert.equal((await final(persistent)).status, 'failed');
      assert.equal(executions.get(persistent), undefined);
      assert.equal(attempts.get(persistent), 3);
      assert.equal(settlementAttempts, 2);
      const cancelled = await admit('cancel');
      assert.equal((await post('/api/turns/' + cancelled + '/cancel', {})).status, 200);
      assert.equal((await final(cancelled)).status, 'cancelled');
      const cancelledAttempts = attempts.get(cancelled);
      const inFlight = await admit('cancel-inflight');
      for (let i = 0; i < 100 && (await store.getTurn(inFlight)).status !== 'running'; i++) await pause(5);
      assert.equal((await store.getTurn(inFlight)).status, 'running');
      assert.equal((await post('/api/turns/' + inFlight + '/cancel', {})).status, 200);
      releaseClaim();
      assert.equal((await final(inFlight)).status, 'cancelled');
      const approved = await admit('/tool ocr_document');
      const proposalStream = await fetch(base + '/api/turns/' + approved + '/events', {signal: AbortSignal.timeout(2000)});
      assert.match(await proposalStream.text(), /event: review_required/);
      const approve = () => post('/api/turns/' + approved + '/review', {decision: 'approve', requestId: 'approve'});
      assert.deepEqual((await Promise.all([approve(), approve()])).map(response => response.status), [200, 200]);
      assert.equal((await final(approved)).status, 'failed');
      assert.equal(toolExecutions, 0);
      assert.equal((await store.getTurn(approved)).tool?.status, 'failed');
      assert.equal((await store.getEvents(approved, 0)).some(event => event.event === 'tool_started'), false);
      const orphanSession = await store.createSession();
      const orphanPayload = {message: 'orphan', requestId: 'orphan'};
      const orphanPath = '/api/sessions/' + orphanSession.id + '/turns';
      assert.equal((await post(orphanPath, orphanPayload)).status, 503);
      const orphan = (await store.getSession(orphanSession.id)).turns[0]!;
      assert.equal((await final(orphan.id)).status, 'completed');
      assert.equal(executions.get(orphan.id), 1);
      assert.equal((await post(orphanPath, orphanPayload)).status, 200);
      for (let i = 0; i < 150 && settlementAttempts < 3; i++) await pause(10);
      assert.equal(settlementAttempts, 3, 'settlement retries lost acknowledgement without more terminal events');
      assert.equal(executions.get(cancelled), undefined);
      assert.equal(attempts.get(cancelled), cancelledAttempts, 'cancel removes delayed retries');
      assert.equal(executions.get(inFlight), undefined);
      for (const id of [before, lost, persistent, healthy, cancelled, inFlight, approved, orphan.id]) {
        const events = await store.getEvents(id, 0);
        assert.equal(events.filter(e => ['completed', 'error'].includes(e.event)).length, 1);
      }
      for (const id of [lost, persistent]) {
        const response = await fetch(base + '/api/turns/' + id + '/events', {signal: AbortSignal.timeout(2000)});
        assert.match(await response.text(), /"code":"claim_failed"/);
      }
    } finally {
      releaseClaim();
      await runner.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      if (backend === 'memory') await store.close();
      await cleanup();
    }
  });
}

test('authenticated exact retry wakes a committed admission whose acknowledgement was lost', async () => {
  const store = new MemoryStore();
  const create = store.createTurn.bind(store);
  let first = true, executions = 0;
  store.createTurn = async (...args) => {
    const result = await create(...args);
    if (first) {first = false; throw new Error('controlled lost admission acknowledgement');}
    return result;
  };
  const token = 'claim_test_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789';
  const profile = loadPublicModelProfile({
    ISNT_RUNTIME_MODE: 'public-local-model',
    LOCAL_MODEL_ENDPOINT: 'http://127.0.0.1:12345/v1/chat/completions',
    LOCAL_MODEL_ID: 'fixture-v1',
    LOCAL_MODEL_DEPLOYMENT: 'fixture-v1',
    LOCAL_MODEL_BEARER_TOKEN: token
  })!;
  const runner = new TurnRunner(store, {run: async ({emit}) => {executions++; await emit('once');}});
  const server = createApi({store, runner, publicModelProfile: profile, pollMs: 2});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const address = server.address(); assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const session = await store.createSession();
    const submit = () => fetch(base + '/api/sessions/' + session.id + '/turns', {
      method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
      body: JSON.stringify({message: 'Public fixture', dataClass: 'public', requestId: 'lost-admission'})
    });
    assert.equal((await submit()).status, 503);
    const admitted = (await store.getSession(session.id)).turns[0]!;
    assert.equal(admitted.status, 'queued');
    assert.equal((await submit()).status, 200);
    const response = await fetch(base + '/api/turns/' + admitted.id + '/events', {headers: {authorization: 'Bearer ' + token}, signal: AbortSignal.timeout(3000)});
    assert.match(await response.text(), /event: completed/);
    assert.equal((await store.getSession(session.id)).turns.length, 1);
    assert.equal(executions, 1);
  } finally {
    await runner.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await store.close();
  }
});

test('approval while the previous claim still owns the active slot wakes one tool execution', async () => {
  const store = new MemoryStore();
  const append = store.append.bind(store);
  let releaseReview: () => void = () => {};
  const reviewGate = new Promise<void>(resolve => {releaseReview = resolve;});
  store.append = async (...args) => {
    const accepted = await append(...args);
    if (accepted && args[1] === 'review_required') await reviewGate;
    return accepted;
  };
  const tools = createLocalTools({ocrAdapter: {id: 'claim-fixture', offline: true, recognizePng: async () => 'fixture'}});
  let executions = 0;
  const runner = new TurnRunner(store, {maxConcurrent: 1, toolExecutor: {...tools,
    execute: async (...args) => {executions++; return tools.execute(...args);}
  }});
  const server = createApi({store, runner, pollMs: 2});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const address = server.address(); assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const session = await store.createSession();
    const post = (path: string, value: unknown) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)});
    const response = await post('/api/sessions/' + session.id + '/turns', {message: '/tool ocr_document', requestId: 'tool'});
    assert.equal(response.status, 202);
    const {id} = await response.json() as {id: string};
    for (let i = 0; i < 100 && (await store.getTurn(id)).status !== 'awaiting_review'; i++) await pause(5);
    assert.equal((await store.getTurn(id)).status, 'awaiting_review');
    const approve = () => post('/api/turns/' + id + '/review', {decision: 'approve', requestId: 'approve'});
    assert.deepEqual((await Promise.all([approve(), approve()])).map(res => res.status), [200, 200]);
    assert.equal((await store.getTurn(id)).status, 'queued');
    assert.equal(executions, 0);
    releaseReview();
    const stream = await fetch(base + '/api/turns/' + id + '/events', {signal: AbortSignal.timeout(3000)});
    assert.match(await stream.text(), /event: completed/);
    assert.equal(executions, 1);
    assert.equal((await store.getEvents(id, 0)).filter(event => event.event === 'tool_started').length, 1);
  } finally {
    releaseReview();
    await runner.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await store.close();
  }
});
