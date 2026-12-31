import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { readEvents } from '../packages/evals/src/index.ts';
const base='http://127.0.0.1:8088';
const databaseUrl=process.env.TEST_DATABASE_URL??'postgres://isnt:isnt-local-demo@127.0.0.1:54329/isnt';
const destination=new URL(databaseUrl);
assert(['postgres:','postgresql:'].includes(destination.protocol)&&['127.0.0.1','localhost','[::1]'].includes(destination.hostname),'Routing verification uses a loopback synthetic database only.');
async function post(path:string,body:unknown,status:number){const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});assert.equal(r.status,status);return r.json() as Promise<{id:string}>;}
const {id:sessionId}=await post('/api/sessions',{},201);
const body={message:'[fallback] Synthetic journal verification',requestId:randomUUID()};
const {id:turnId}=await post(`/api/sessions/${sessionId}/turns`,body,202);
const events=await readEvents(base,turnId);
const pool=new pg.Pool({connectionString:databaseUrl,max:1});
try {
  const before=(await pool.query('SELECT revision,checkpoint FROM routing_checkpoints WHERE turn_id=$1',[turnId])).rows[0];
  assert(before,'Durable checkpoint absent');
  assert.equal(before.checkpoint.status,'completed');
  assert.equal(before.checkpoint.attempts.length,2);
  assert.equal(before.checkpoint.attempts[0].outcome,'fallback');
  assert.equal(before.checkpoint.attempts[1].outcome,'completed');
  assert.equal(before.checkpoint.attempts[1].routeId,'mock-fast');
  assert(before.checkpoint.plan.candidates.every((c:any)=>c.route.network===false&&c.route.provider==='mock'));
  const retry=await post(`/api/sessions/${sessionId}/turns`,body,200);
  assert.equal(retry.id,turnId);
  assert.deepEqual(await readEvents(base,turnId),events);
  const after=(await pool.query('SELECT revision,checkpoint FROM routing_checkpoints WHERE turn_id=$1',[turnId])).rows[0];
  assert.deepEqual(after,before,'Replay must not start another model attempt or change journal revision');
  await mkdir('.artifacts/integration',{recursive:true});
  await writeFile('.artifacts/integration/routing.json',JSON.stringify({passed:true,turnId,revision:before.revision,attempts:before.checkpoint.attempts,checks:['postgres-cas-journal','two-pinned-local-attempts','safe-pre-stream-fallback','replay-does-not-change-checkpoint'],networkProviderCalls:0},null,2)+'\n');
  console.log('PASS durable routing journal: safe pre-stream fallback, two persisted local attempts, replay leaves checkpoint unchanged.');
} finally {await pool.end();}
