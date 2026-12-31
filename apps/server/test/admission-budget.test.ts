import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import pg from 'pg';
import {MemoryStore} from '../src/memory-store.js';
import {PostgresStore} from '../src/postgres-store.js';
import {migrate,localDatabaseUrl} from '../src/migrate.js';
import {ADMISSION_WINDOW_MS,publicAdmissionOptions} from '../src/admission.js';
import {createApi} from '../src/http.js';
import {TurnRunner} from '../src/runner.js';
import {loadPublicModelProfile} from '../src/public-model-profile.js';
import type {Store} from '../src/types.js';

async function fillBudget(store: Store, other: Store = store) {
  const sessions = await Promise.all(Array.from({length: 12}, () => store.createSession()));
  const results = await Promise.allSettled(sessions.map((s,i) => (i % 2 ? other : store).createTurn(s.id,'public source','original')));
  const admitted = results.flatMap(r => r.status === 'fulfilled' ? [r.value.turn] : []);
  assert.equal(admitted.length, 3);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'admission_budget');
  const first = admitted[0]!;
  assert.equal((await other.createTurn(first.sessionId, first.message, first.requestId)).created, false);
  await assert.rejects(other.createTurn(first.sessionId,'changed',first.requestId), {status:409});
  await assert.rejects(other.createTurn(first.sessionId,first.message,'different'), {status:409});
  // Every terminal outcome still consumes the hourly budget.
  await store.cancel(first.id);
  for (const [i,turn] of admitted.slice(1).entries()) {
    await store.claimTurn(turn.id);
    await store.append(turn.id, i ? 'error' : 'completed', {}, i ? 'failed' : 'completed');
  }
  assert.equal((await other.createTurn(first.sessionId,first.message,first.requestId)).created,false);
  const session = await store.createSession();
  await assert.rejects(other.createTurn(session.id,'new source','new'), {status:429,code:'admission_budget'});
  return {admitted, session};
}

test('host hourly policy defaults conservatively and rejects invalid or unsafe counts', () => {
  assert.deepEqual(publicAdmissionOptions({}), {maxOutstanding:16,maxPerHour:60});
  assert.equal(publicAdmissionOptions({PUBLIC_MODEL_MAX_TURNS_PER_HOUR:'7'}).maxPerHour,7);
  for (const value of ['', '0','-1','1.5',' 2','2e2','9007199254740992']) {
    assert.throws(() => publicAdmissionOptions({PUBLIC_MODEL_MAX_TURNS_PER_HOUR:value}));
  }
  assert.throws(() => new MemoryStore({maxPerHour:0}));
  assert.throws(() => new MemoryStore({maxPerHour:Infinity}));
});

test('memory hourly budget serializes concurrent admissions, preserves conflicts and expires at the boundary', async () => {
  let now = Date.parse('2026-12-17T12:00:00Z');
  const store = new MemoryStore({maxPerHour:3,now:() => now});
  const {session} = await fillBudget(store);
  now += ADMISSION_WINDOW_MS - 1;
  await assert.rejects(store.createTurn(session.id,'new source','new'), {code:'admission_budget'});
  now += 1;
  assert.equal((await store.createTurn(session.id,'new source','new')).created,true);
  const unbounded = new MemoryStore();
  for (let i=0;i<65;i++) {
    const s = await unbounded.createSession();
    const {turn} = await unbounded.createTurn(s.id,'deterministic','new');
    await unbounded.cancel(turn.id);
  }
});

test('HTTP hourly budget returns a structured 429 after sequential completions', async t => {
  const token = 'test_only_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789';
  const profile = loadPublicModelProfile({ISNT_RUNTIME_MODE:'public-local-model',LOCAL_MODEL_ENDPOINT:'http://127.0.0.1:12345/v1/chat/completions',LOCAL_MODEL_ID:'test-v1',LOCAL_MODEL_DEPLOYMENT:'test-v1',LOCAL_MODEL_BEARER_TOKEN:token})!;
  const store = new MemoryStore({maxPerHour:1});
  const runner = new TurnRunner(store,{run:async () => {},skipSyntheticTools:true});
  const api = createApi({store,runner,publicModelProfile:profile});
  api.listen(0,'127.0.0.1'); await once(api,'listening');
  t.after(async () => {await runner.shutdown(); api.closeAllConnections(); await new Promise<void>(r => api.close(() => r()));});
  const address = api.address(); assert(address && typeof address !== 'string');
  const session = await store.createSession();
  const url = `http://127.0.0.1:${address.port}/api/sessions/${session.id}/turns`;
  const send = (requestId: string, message = 'public source') => fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({message,requestId,dataClass:'public'})});
  const accepted = await send('original'); assert.equal(accepted.status,202);
  const snapshot = await store.getSession(session.id); await store.cancel(snapshot.turns[0]!.id);
  assert.equal((await send('original')).status,200);
  assert.equal((await send('original','changed')).status,409);
  const rejected = await send('new'); assert.equal(rejected.status,429);
  const body = await rejected.json() as {error:{code:string;message:string;request_id:string}};
  assert.equal(body.error.code,'admission_budget');
  assert.match(body.error.message,/rolling hourly turn budget/);
  assert.match(body.error.request_id,/^[a-f0-9-]{36}$/);
});

const databaseUrl = process.env.TEST_DATABASE_URL;
test('Postgres hourly budget persists across pools/reopen and expires from the database clock', {skip:!databaseUrl}, async () => {
  const connectionString = localDatabaseUrl(databaseUrl), admin = new pg.Pool({connectionString});
  const schema = 'test_budget_'+randomUUID().replaceAll('-','');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const config = {connectionString,options:`-c search_path=${schema}`,max:8};
  const first = new PostgresStore(config,{maxPerHour:3});
  const second = new PostgresStore(config,{maxPerHour:3});
  let reopened: PostgresStore | undefined;
  try {
    await migrate(first.pool);
    const {admitted,session} = await fillBudget(first,second);
    await first.close(); await second.close();
    reopened = new PostgresStore(config,{maxPerHour:3});
    await migrate(reopened.pool);
    await assert.rejects(reopened.createTurn(session.id,'new source','new'), {code:'admission_budget'});
    assert.equal((await reopened.createTurn(admitted[0]!.sessionId,'public source','original')).created,false);
    // Expire exactly one admission without relying on wall-clock sleeps.
    await reopened.pool.query("UPDATE turns SET created_at=clock_timestamp()-interval '1 hour' WHERE id=$1", [admitted[0]!.id]);
    const sessions = await Promise.all(Array.from({length:8}, () => reopened!.createSession()));
    const attempts = await Promise.allSettled(sessions.map(s => reopened!.createTurn(s.id,'new source','new')));
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length,1);
    for (const r of attempts) if (r.status === 'rejected') assert.equal(r.reason.code,'admission_budget');
    const index = await reopened.pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='turns_admission_created'",[schema]);
    assert.match(index.rows[0].indexdef,/\(created_at\)/);
  } finally {
    if (reopened) await reopened.close();
    else {await first.close(); await second.close();}
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});
