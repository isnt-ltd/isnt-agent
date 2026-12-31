import assert from 'node:assert/strict';
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { readEvents } from '../packages/evals/src/index.ts';
const base='http://127.0.0.1:8088';
async function checkpoint(id:string){
  const pool=new pg.Pool({connectionString:'postgres://isnt:isnt-local-demo@127.0.0.1:54329/isnt',max:1});
  try{return (await pool.query('SELECT revision,checkpoint FROM routing_checkpoints WHERE turn_id=$1',[id])).rows[0];}finally{await pool.end();}
}
const docker=(...args:string[])=>execFileSync('docker',['compose',...args],{stdio:'inherit',timeout:60_000});
async function json(path:string,body?:unknown,status=200):Promise<any>{
  const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
  assert.equal(r.status,status,path);return r.json();
}
async function healthy(){for(let i=0;i<60;i++){try{if((await fetch(base+'/api/health',{signal:AbortSignal.timeout(1000)})).ok)return;}catch{}await pause(500);}throw new Error('Stack failed to become healthy');}
await healthy();
const {id:session}=await json('/api/sessions',{},201);
const {id:completed}=await json(`/api/sessions/${session}/turns`,{message:'[fallback] Synthetic durable session history',requestId:'restart-completed'},202);
await readEvents(base,completed);
const routingBefore=await checkpoint(completed);
assert.equal(routingBefore.checkpoint.attempts.length,2);
assert.equal(routingBefore.checkpoint.status,'completed');
const {id:review}=await json(`/api/sessions/${session}/turns`,{message:'[review] Synthetic durable pending proposal',requestId:'restart-pending'},202);
const events=await readEvents(base,review);
const before=await json(`/api/sessions/${session}`);
const {id:toolSession}=await json('/api/sessions',{},201);
const {id:lookup}=await json(`/api/sessions/${toolSession}/turns`,{message:'/tool demo_lookup',requestId:'restart-lookup'},202);
const lookupEvents=await readEvents(base,lookup);
assert.equal(lookupEvents.filter(e=>e.event==='tool_result').length,1);
const {id:ocr}=await json(`/api/sessions/${toolSession}/turns`,{message:'/tool ocr_document',requestId:'restart-ocr'},202);
const ocrPending=await readEvents(base,ocr);
assert(ocrPending.some(e=>e.event==='review_required'));
assert(!ocrPending.some(e=>e.event==='tool_started'));
const toolsBefore=await json(`/api/sessions/${toolSession}`);
assert.equal(before.turns[0].status,'completed');assert.equal(before.turns[1].status,'awaiting_review');
docker('restart','server');await healthy();
assert.deepEqual(await json(`/api/sessions/${session}`),before,'API container restart must preserve completed history and pending review');
assert.deepEqual(await json(`/api/sessions/${toolSession}`),toolsBefore,'API restart preserves structured tool result and pending OCR proposal');
assert.deepEqual(await checkpoint(completed),routingBefore,'API restart preserves routing checkpoint and attempts');
docker('stop','server');docker('restart','db');docker('start','server');await healthy();
assert.deepEqual(await json(`/api/sessions/${session}`),before,'Postgres container restart must preserve the same history');
assert.deepEqual(await json(`/api/sessions/${toolSession}`),toolsBefore,'Postgres restart preserves structured tool result and pending OCR proposal');
assert.deepEqual(await checkpoint(completed),routingBefore,'Postgres restart preserves routing checkpoint and attempts');
assert.deepEqual(await readEvents(base,lookup),lookupEvents,'Completed tool events replay unchanged after both restarts');
await json(`/api/turns/${review}/review`,{decision:'approve',requestId:'restart-approve'});
await readEvents(base,review,events.at(-1)!.id);
const after=await json(`/api/sessions/${session}`);
assert.equal(after.turns[1].status,'completed');assert.equal(after.turns[1].review.status,'approved');
const decision={decision:'approve',requestId:'restart-ocr-approve'};
await json(`/api/turns/${ocr}/review`,decision);
await json(`/api/turns/${ocr}/review`,decision);
const ocrResult=await readEvents(base,ocr,ocrPending.at(-1)!.id);
assert.equal(ocrResult.filter(e=>e.event==='tool_started').length,1);
assert.equal(ocrResult.filter(e=>e.event==='tool_result').length,1);
assert.equal((await json(`/api/sessions/${toolSession}`)).turns[1].status,'completed');
assert.deepEqual(await readEvents(base,ocr,ocrPending.at(-1)!.id),ocrResult);
const report={passed:true,createdAt:new Date().toISOString(),sessionId:session,checks:['nginx-to-api-to-postgres','completed-history-after-api-restart','pending-review-after-api-restart','completed-and-pending-after-postgres-restart','approve-persisted-review-after-restart','structured-tool-result-after-restart','pending-ocr-review-after-both-restarts','repeated-approval-executes-recorded-ocr-once','tool-events-replay-without-execution','routing-checkpoint-and-two-attempts-preserved-after-both-restarts'],limitations:['No mid-token restart continuity claim; interrupted runs require a new turn.','Synthetic local demo only; no upstream calls.']};
await mkdir('.artifacts/integration',{recursive:true});await writeFile('.artifacts/integration/restart.json',JSON.stringify(report,null,2)+'\n');
console.log('PASS Docker restart persistence: completed history, tool result and pending OCR review survived API/Postgres restarts; repeated approval completed once.');
