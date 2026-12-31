import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createApi } from '../src/http.js';
import { localDatabaseUrl, migrate } from '../src/migrate.js';
import { PostgresStore } from '../src/postgres-store.js';
import { TurnRunner } from '../src/runner.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
test('PostgreSQL: migrations, HTTP events, atomic retries, persisted review, restart recovery', {skip: !databaseUrl}, async () => {
  const connectionString = localDatabaseUrl(databaseUrl);
  const admin = new pg.Pool({connectionString});
  const schema = 'test_server_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const config = {connectionString, options: `-c search_path=${schema}`, max: 8};
  let store = new PostgresStore(config);
  let runner: TurnRunner | undefined;
  let server: ReturnType<typeof createApi> | undefined;
  try {
    await migrate(store.pool); await migrate(store.pool); // A repeat migration is a no-op.
    const session = await store.createSession();
    const submitted = await Promise.all(Array.from({length: 16}, () => store.createTurn(session.id, 'missing evidence', 'same-key')));
    assert.equal(submitted.filter(r => r.created).length, 1);
    const id = submitted[0]!.turn.id;
    await assert.rejects(store.createTurn(session.id, 'changed', 'same-key'), {status: 409});
    runner = new TurnRunner(store);
    server = createApi({store, runner, pollMs: 1});
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string');
    runner.schedule(id);
    const base = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${base}/api/turns/${id}/events`, {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /event: completed/);
    const completed = await store.getTurn(id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.route?.provider, 'mock');
    assert.match(completed.output, /evidence/);
    const events = await store.getEvents(id, 0);
    assert.deepEqual(events.map(e => e.id), events.map((_, i) => i + 1));
    await runner.shutdown(); server.closeAllConnections();
    await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined;
    const reviewSession = await store.createSession();
    const review = await store.createTurn(reviewSession.id, '[review]', 'review');
    await store.claimTurn(review.turn.id);
    await store.append(review.turn.id, 'review_required', {reviewId: review.turn.id, summary: 'Synthetic approval'}, 'awaiting_review');
    const interruptedSession = await store.createSession();
    const interrupted = await store.createTurn(interruptedSession.id, 'in flight', 'interrupt');
    await store.claimTurn(interrupted.turn.id); await store.append(interrupted.turn.id, 'delta', {text: 'partial'});
    await store.close();
    store = new PostgresStore(config); // New pool/store reads the same DB after a simulated process boundary.
    await store.recover();
    assert.equal((await store.getSession(session.id)).turns[0]?.output, completed.output);
    assert.equal((await store.getTurn(review.turn.id)).status, 'awaiting_review');
    assert.equal((await store.getTurn(interrupted.turn.id)).status, 'failed');
    assert.equal((await store.getEvents(interrupted.turn.id, 0)).at(-1)?.data.code, 'interrupted');
    const decisions = await Promise.all(Array.from({length: 8}, () => store.decideReview(review.turn.id, 'approve', 'decision-1')));
    assert(decisions.every(t => t.review?.status === 'approved'));
    await assert.rejects(store.decideReview(review.turn.id, 'reject', 'decision-1'), {status: 409});
    runner = new TurnRunner(store); runner.schedule(review.turn.id);
    for (let i = 0; i < 250 && (await store.getTurn(review.turn.id)).status !== 'completed'; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await store.getTurn(review.turn.id)).status, 'completed');
    await runner.shutdown();
    // Cancellation and a racing writer serialize on the same row and cannot append after terminal state.
    const cancelSession = await store.createSession();
    const cancellable = await store.createTurn(cancelSession.id, 'cancel', 'cancel');
    await store.claimTurn(cancellable.turn.id);
    await Promise.all([store.cancel(cancellable.turn.id), store.append(cancellable.turn.id, 'delta', {text: 'racing'})]);
    assert.equal(await store.append(cancellable.turn.id, 'delta', {text: 'late'}), false);
    assert.equal((await store.getEvents(cancellable.turn.id, 0)).filter(e => e.event === 'completed').length, 1);
  } finally {
    await runner?.shutdown(); server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});

test('PostgreSQL v1: durable tool proposals/reviews/results, uncertain-tool recovery and routing CAS/replay', {skip: !databaseUrl}, async () => {
  const {createLocalTools, previewToolCall} = await import('@isnt/tools');
  const {LOCAL_POLICY, MOCK_CATALOG, runRoutedTurn} = await import('@isnt/routing');
  const {syntheticProposal} = await import('../src/tool-proposal.js');
  const connectionString = localDatabaseUrl(databaseUrl), admin = new pg.Pool({connectionString});
  const schema = 'test_server_v1_' + randomUUID().replaceAll('-', ''); await admin.query(`CREATE SCHEMA ${schema}`);
  const config = {connectionString, options: `-c search_path=${schema}`, max: 8};
  let store = new PostgresStore(config), runner: TurnRunner | undefined, server: ReturnType<typeof createApi> | undefined;
  let executions = 0;
  async function start() {
    const local = createLocalTools({ocrAdapter: {id: 'postgres-mock-ocr', offline: true, recognizePng: async () => 'LOCAL DEMO'}});
    runner = new TurnRunner(store, {toolExecutor: {...local, execute: async (...args) => {executions++; return local.execute(...args);}}});
    server = createApi({store, runner, pollMs: 1}); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    return {
      post: (path: string, value: unknown) => fetch(base + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)}),
      events: async (id: string) => {const response = await fetch(`${base}/api/turns/${id}/events`, {signal: AbortSignal.timeout(5000)}); assert.equal(response.status, 200); return response.text();}
    };
  }
  async function stop() {
    await runner?.shutdown(); runner = undefined;
    if (server) {server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined;}
  }
  try {
    await migrate(store.pool); let api = await start();
    const session = await store.createSession(), requestId = randomUUID();
    const response = await api.post(`/api/sessions/${session.id}/turns`, {message: '/tool demo_lookup', requestId});
    assert.equal(response.status, 202); const {id} = await response.json() as {id: string};
    assert.match(await api.events(id), /event: tool_result/); assert.equal(executions, 1);
    await api.post(`/api/sessions/${session.id}/turns`, {message: '/tool demo_lookup', requestId}); await api.events(id); assert.equal(executions, 1);
    assert.equal((await store.getTurn(id)).tool?.status, 'completed');
    assert.equal(JSON.stringify(await store.getSession(session.id)).includes('base64'), false);

    const reviewSession = await store.createSession();
    const pendingResponse = await api.post(`/api/sessions/${reviewSession.id}/turns`, {message: '/tool ocr_document', requestId: 'ocr'});
    const pendingId = (await pendingResponse.json() as {id: string}).id;
    assert.match(await api.events(pendingId), /event: review_required/); assert.equal(executions, 1);
    const pinned = await store.getToolProposal(pendingId); assert(pinned);
    const preview = previewToolCall(pinned.call); assert.equal(preview.status, 'ok');
    if (preview.status === 'ok') assert.equal(preview.plan.inputDigest, pinned.inputDigest);
    await stop(); await store.close(); store = new PostgresStore(config); await store.recover();
    assert.deepEqual(await store.getToolProposal(pendingId), pinned);
    assert.equal((await store.getTurn(pendingId)).status, 'awaiting_review');
    api = await start();
    const approvals = await Promise.all(Array.from({length: 12}, () => api.post(`/api/turns/${pendingId}/review`, {decision: 'approve', requestId: 'same-review'})));
    assert(approvals.every(r => r.status === 200)); assert.match(await api.events(pendingId), /event: tool_result/);
    assert.equal(executions, 2); assert.equal((await store.getTurn(pendingId)).review?.inputDigest, pinned.inputDigest);
    assert.equal((await store.getToolProposal(pendingId))?.result?.status, 'ok');
    assert.equal(await store.startTool(pendingId, pinned.inputDigest), false);

    const routeSession = await store.createSession(), message = '[fallback] postgres fixture';
    const routedResponse = await api.post(`/api/sessions/${routeSession.id}/turns`, {message, requestId: 'route'});
    const routedId = (await routedResponse.json() as {id: string}).id; await api.events(routedId);
    const checkpoint = await store.routingJournal.read(routedId); assert(checkpoint); assert.equal(checkpoint.status, 'completed');
    assert.deepEqual(checkpoint.attempts.map(a => a.outcome), ['fallback', 'completed']);
    assert.equal((await store.getTurn(routedId)).route?.routeId, 'mock-fast');
    const replay = [];
    for await (const event of runRoutedTurn({input: {turnId: routedId, messages: [{role: 'user', content: message, dataClass: 'synthetic'}]}, catalog: MOCK_CATALOG, policy: LOCAL_POLICY, adapters: [], journal: store.routingJournal})) replay.push(event);
    assert.deepEqual(replay, checkpoint.events);

    const casSession = await store.createSession(), casTurn = await store.createTurn(casSession.id, message, 'cas');
    const running = structuredClone(checkpoint); running.plan.turnId = casTurn.turn.id; running.status = 'running'; running.revision = 0; running.events = []; running.attempts = [];
    const creates = await Promise.all(Array.from({length: 8}, () => store.routingJournal.create(running))); assert.equal(creates.filter(Boolean).length, 1);
    const updated = {...running, revision: 1};
    const replacements = await Promise.all(Array.from({length: 8}, () => store.routingJournal.replace(casTurn.turn.id, 0, updated))); assert.equal(replacements.filter(Boolean).length, 1);
    assert.equal((await store.routingJournal.read(casTurn.turn.id))?.revision, 1);
    await assert.rejects(async () => {for await (const _ of runRoutedTurn({input: {turnId: casTurn.turn.id, messages: [{role: 'user', content: message, dataClass: 'synthetic'}]}, catalog: MOCK_CATALOG, policy: LOCAL_POLICY, adapters: [], journal: store.routingJournal})) {/* never yields */}}, {code: 'turn_in_progress_or_interrupted'});

    const uncertainSession = await store.createSession(), uncertain = await store.createTurn(uncertainSession.id, '/tool demo_lookup', 'uncertain-tool');
    await store.claimTurn(uncertain.turn.id); const proposal = syntheticProposal('demo_lookup', false);
    await store.saveToolProposal(uncertain.turn.id, proposal); await store.startTool(uncertain.turn.id, proposal.inputDigest);
    const mapSession = await store.createSession(), mapped = await store.createTurn(mapSession.id, 'map once', 'mapping'); await store.claimTurn(mapped.turn.id);
    const event = {type: 'text-delta' as const, id: mapped.turn.id + ':1', sequence: 1, turnId: mapped.turn.id, text: 'persisted once'};
    await Promise.all(Array.from({length: 8}, () => store.mapRoutingEvent(mapped.turn.id, event)));
    assert.equal((await store.getTurn(mapped.turn.id)).output, 'persisted once'); assert.equal((await store.getEvents(mapped.turn.id, 0)).length, 1);
    await stop(); await store.close(); store = new PostgresStore(config); await store.recover();
    const interrupted = await store.getTurn(uncertain.turn.id); assert.equal(interrupted.status, 'failed'); assert.equal(interrupted.tool?.status, 'failed'); assert.equal(interrupted.tool?.uncertain, true);
    assert.equal((await store.getEvents(uncertain.turn.id, 0)).at(-1)?.data.code, 'interrupted');
    api = await start(); await api.post(`/api/sessions/${uncertainSession.id}/turns`, {message: '/tool demo_lookup', requestId: 'uncertain-tool'}); await api.events(uncertain.turn.id); assert.equal(executions, 2);
    assert.deepEqual(await store.routingJournal.read(routedId), checkpoint);
  } finally {await stop(); await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();}
});
