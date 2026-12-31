import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const root=fileURLToPath(new URL('../../',import.meta.url));
const compose=['compose','-f',resolve(root,'compose.runtime.yaml'),'--profile','runtime'];
const docker=(...args)=>execFileSync('docker',[...compose,...args],{cwd:root,encoding:'utf8',timeout:60_000});
const base='http://127.0.0.1:8091',dest='http://127.0.0.1:8092';
const checks=[];
async function call(path,{method='GET',body,who='runner-a',status=200}={}) {
  const response=await fetch(base+path,{method,headers:{'content-type':'application/json',...(who?{'x-fixture-identity':who}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(10_000)});
  const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;
}
async function wait(fn,label,timeout=60_000) {
  const start=Date.now();let last;
  while(Date.now()-start<timeout){last=await fn();if(last)return last;await pause(200);}
  throw new Error('timeout: '+label+' '+JSON.stringify(last));
}
const command=(scenario='normal',safety='idempotent')=>({version:1,type:'run.synthetic-update',requestId:randomUUID(),recordId:'record-001',value:'SYNTHETIC '+randomUUID(),scenario,safety});
const snapshot=id=>call('/runs/'+id);
const stats=operation=>fetch(`${dest}/stats/tenant-a/${operation}`).then(r=>r.json());
async function admit(cmd) {
  const run=await call('/runs',{method:'POST',body:cmd,status:202});
  const pending=await wait(async()=>{const s=await snapshot(run.id);return s.status==='awaiting_review'?s:false;},'review');
  assert.deepEqual(await stats(run.operationId),{effects:0,dispatches:0});return {...run,pending};
}
function approval(run,decision='approve') {return {version:1,type:'review.decide',requestId:randomUUID(),proposalDigest:run.pending.proposalDigest,decision};}
const decide=(run,body,status=202,who='reviewer-a')=>call(`/runs/${run.id}/review`,{method:'POST',body,who,status});
const complete=(run,state='succeeded')=>wait(async()=>{const s=await snapshot(run.id);if(s.status==='failed')throw new Error('workflow_failed');return s.status===state?s:false;},state);
try {
  assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
  await call('/health');
  await call('/runs',{method:'POST',body:command(),who:'',status:401});
  await call('/runs',{method:'POST',body:{...command(),tenantId:'tenant-b'},status:400});
  await call('/runs',{method:'POST',body:command(),who:'reviewer-a',status:403});
  checks.push({id:'identity-and-command-boundary',pass:true});

  const cmd=command(),happy=await admit(cmd);
  assert.equal((await call('/runs',{method:'POST',body:cmd})).id,happy.id);
  await call('/runs',{method:'POST',body:{...cmd,value:'changed'},status:409});
  await call('/runs/'+happy.id,{who:'runner-b',status:404});
  await decide(happy,{...approval(happy),proposalDigest:'0'.repeat(64)},409);
  await decide(happy,approval(happy),403,'runner-a');
  await decide(happy,approval(happy),404,'reviewer-b');
  checks.push({id:'durable-idempotency-tenant-digest-role',pass:true});

  docker('stop','-t','20','worker');
  const review=approval(happy);await decide(happy,review);
  assert.deepEqual(await stats(happy.operationId),{effects:0,dispatches:0});
  docker('up','-d','--no-deps','worker');
  const happyResult=await complete(happy);assert.deepEqual(await stats(happy.operationId),{effects:1,dispatches:1});
  await decide(happy,review,200);assert.equal((await call('/runs',{method:'POST',body:cmd})).id,happy.id);
  docker('restart','api');await wait(()=>fetch(base+'/health').then(r=>r.ok).catch(()=>false),'api restart');
  assert.deepEqual((await snapshot(happy.id)).result,happyResult.result);
  checks.push({id:'approval-while-worker-down-graceful-restart-and-api-replay',pass:true,runId:happy.id,outcome:happyResult.status,destination:await stats(happy.operationId)});

  for(const safety of ['idempotent','non_repeatable']) {
    const run=await admit(command('commit_then_hold',safety));await decide(run,approval(run));
    await wait(async()=>{const s=await stats(run.operationId);return s.effects===1?s:false;},'destination committed');
    const recoveryStarted=Date.now();
    docker('kill','-s','SIGKILL','worker');
    docker('up','-d','--no-deps','worker');
    const result=await complete(run,safety==='idempotent'?'succeeded':'unknown_external_result');
    assert.deepEqual(await stats(run.operationId),{effects:1,dispatches:1});
    assert(result.effect.epoch>=2,'Activity must resume after worker crash');
    checks.push({id:safety==='idempotent'?'lost-ack-sigkill-reconciles-one-effect':'unsafe-sigkill-unknown-no-second-dispatch',pass:true,runId:run.id,operationId:run.operationId,epoch:result.effect.epoch,outcome:result.status,destination:await stats(run.operationId),recoveryMs:Date.now()-recoveryStarted});
  }
  const rejected=await admit(command());await decide(rejected,approval(rejected,'reject'));await complete(rejected,'rejected');
  assert.deepEqual(await stats(rejected.operationId),{effects:0,dispatches:0});
  checks.push({id:'rejection-prevents-effect',pass:true});
  assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
  const folder=resolve(root,'.artifacts/runtime-fixture');await mkdir(folder,{recursive:true});
  await writeFile(resolve(folder,'integration.json'),JSON.stringify({mode:'synthetic',createdAt:new Date().toISOString(),passed:true,providerCalls:0,checks,crashTrialsPerSafety:1,limits:['Public fixture identity, not production auth/RLS','Temporal Dev Server, not production topology','No 100-trial/load/version replay/restore/OTel/live-model qualification']},null,2)+'\n');
  console.log(JSON.stringify({passed:true,checks:checks.length,report:'.artifacts/runtime-fixture/integration.json'}));
}catch(error){console.error(error);process.exitCode=1;}
