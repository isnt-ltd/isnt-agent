import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';

const root=fileURLToPath(new URL('../../',import.meta.url));
const folder=resolve(root,'.artifacts/runtime-fixture');await mkdir(folder,{recursive:true});
const compose=['compose','-f',resolve(root,'compose.runtime.yaml'),'--profile','runtime'];
const docker=(revision,...args)=>execFileSync('docker',[...compose,...args],{cwd:root,env:{...process.env,RUNTIME_WORKFLOW_REVISION:revision},encoding:'utf8',timeout:60_000});
const switchWorker=revision=>docker(revision,'up','-d','--no-deps','--force-recreate','worker');
const base='http://127.0.0.1:8091',destination='http://127.0.0.1:8092';
async function call(path,{body,who='runner-a',expected=200}={}) {
  const response=await fetch(base+path,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-fixture-identity':who},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(10_000)});
  const value=await response.json();assert.equal(response.status,expected,JSON.stringify(value));return value;
}
async function wait(fn,label) {for(let i=0;i<150;i++){const value=await fn();if(value)return value;await pause(200);}throw new Error('timeout '+label);}
const stats=operation=>fetch(`${destination}/stats/tenant-a/${operation}`).then(r=>r.json());
const snapshot=id=>call('/runs/'+id);
const command=value=>({version:1,type:'run.synthetic-update',requestId:randomUUID(),recordId:'record-001',value,safety:'idempotent',scenario:'normal'});
const approval=s=>({version:1,type:'review.decide',requestId:randomUUID(),proposalDigest:s.proposalDigest,decision:'approve'});
const revise=(s,value)=>({version:1,type:'proposal.revise',requestId:randomUUID(),expectedDigest:s.proposalDigest,nextValue:value});
const checks=[];let connection;
try {
  assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
  connection=await Connection.connect({address:'127.0.0.1:7239'});const client=new Client({connection});
  switchWorker('v1');
  const originalCommand=command('SYNTHETIC V1 pending '+randomUUID());
  const run=await call('/runs',{body:originalCommand,expected:202});
  const handle=client.workflow.getHandle('isnt-fixture/tenant-a/'+run.id);
  await wait(async()=>{try{return await handle.query('phase')==='awaiting_review';}catch{return false;}},'v1 wait');
  const before=await snapshot(run.id),staleApproval=approval(before);
  assert.deepEqual(await stats(before.operationId),{effects:0,dispatches:0});
  const v1History=historyToJSON(await handle.fetchHistory());
  await writeFile(resolve(folder,'upgrade-wait-history.json'),v1History+'\n');
  switchWorker('v2');
  await wait(async()=>{try{return await handle.query('codeRevision')==='v2';}catch{return false;}},'v2 worker');
  assert.equal((await snapshot(run.id)).proposalDigest,before.proposalDigest);
  const revisionCommand=revise(before,'SYNTHETIC V2 changed '+randomUUID());
  await call(`/runs/${run.id}/revise`,{body:revisionCommand,who:'reviewer-a',expected:403});
  await call(`/runs/${run.id}/revise`,{body:revisionCommand,who:'runner-b',expected:404});
  const revision=await call(`/runs/${run.id}/revise`,{body:revisionCommand,expected:202});
  assert.deepEqual(await call(`/runs/${run.id}/revise`,{body:revisionCommand}),revision);
  await call(`/runs/${run.id}/revise`,{body:{...revisionCommand,nextValue:'changed again'},expected:409});
  const changed=await wait(async()=>{const s=await snapshot(run.id);return s.operationId===revision.operationId&&s.events.some(e=>e.type==='revision_applied')?s:false;},'revision applied');
  assert.equal(changed.proposalRevision,2);assert.notEqual(changed.proposalDigest,before.proposalDigest);
  const denied=await call(`/runs/${run.id}/review`,{body:staleApproval,who:'reviewer-a',expected:409});assert.equal(denied.error,'review_not_current');
  assert.deepEqual(await stats(before.operationId),{effects:0,dispatches:0});
  assert.deepEqual(await stats(changed.operationId),{effects:0,dispatches:0});
  assert.equal(await handle.query('phase'),'awaiting_review');
  assert.equal((await call('/runs',{body:originalCommand})).id,run.id);
  const freshApproval=approval(changed);
  await wait(async()=>{
    const response=await fetch(`${base}/runs/${run.id}/review`,{method:'POST',headers:{'content-type':'application/json','x-fixture-identity':'reviewer-a'},body:JSON.stringify(freshApproval)});
    const result=await response.json();if(response.status===202)return true;
    assert.equal(result.error,'revision_pending');return false;
  },'fresh approval acceptance');
  const result=await handle.result();assert.equal(result.status,'succeeded');assert.equal(result.receipt.value,revisionCommand.nextValue);assert.equal(result.receipt.operationId,changed.operationId);
  assert.deepEqual(await stats(before.operationId),{effects:0,dispatches:0});assert.deepEqual(await stats(changed.operationId),{effects:1,dispatches:1});
  const history=historyToJSON(await handle.fetchHistory());await writeFile(resolve(folder,'upgrade-changed-history.json'),history+'\n');
  checks.push({id:'v1-wait-v2-revise-stale-approval-blocked',passed:true,runId:run.id,staleApprovalHttp:409,oldOperation:before.operationId,oldDestination:await stats(before.operationId),newOperation:changed.operationId,newDestination:await stats(changed.operationId),outcome:result.status,v1WaitHistorySha256:createHash('sha256').update(v1History+'\n').digest('hex')});

  switchWorker('v1');
  const accepted=await call('/runs',{body:command('SYNTHETIC accepted original '+randomUUID()),expected:202});
  const acceptedHandle=client.workflow.getHandle('isnt-fixture/tenant-a/'+accepted.id);
  await wait(async()=>{try{return await acceptedHandle.query('phase')==='awaiting_review';}catch{return false;}},'second v1 wait');
  const pending=await snapshot(accepted.id);
  docker('v1','stop','-t','20','worker');
  await call(`/runs/${accepted.id}/review`,{body:approval(pending),who:'reviewer-a',expected:202});
  const blocked=await call(`/runs/${accepted.id}/revise`,{body:revise(pending,'SYNTHETIC forbidden revision'),expected:409});assert.equal(blocked.error,'decision_already_accepted');
  assert.deepEqual(await stats(pending.operationId),{effects:0,dispatches:0});
  switchWorker('v2');const acceptedResult=await acceptedHandle.result();assert.equal(acceptedResult.status,'succeeded');assert.equal(acceptedResult.receipt.operationId,pending.operationId);assert.notEqual(acceptedResult.receipt.value,'SYNTHETIC forbidden revision');
  assert.deepEqual(await stats(pending.operationId),{effects:1,dispatches:1});
  checks.push({id:'accepted-v1-decision-cannot-revise-during-code-change',passed:true,runId:accepted.id,revisionHttp:409,reason:blocked.error,destination:await stats(pending.operationId),outcome:acceptedResult.status});
  assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
  const report={schemaVersion:1,mode:'synthetic',passed:true,createdAt:new Date().toISOString(),checks,workflowSources:{v1:createHash('sha256').update(await readFile(resolve(root,'runtime-fixture/src/workflows-v1.ts'))).digest('hex'),v2:createHash('sha256').update(await readFile(resolve(root,'runtime-fixture/src/workflows.ts'))).digest('hex')},limits:['One local upgrade trial per scenario','Manual compatible worker replacement, not Worker Versioning or patch rollout','No accepted decision can be revised; cancellation/expiry/revocation/concurrency races remain unqualified']};
  await writeFile(resolve(folder,'upgrade.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:true,upgradeChecks:checks.length}));
}catch(error){await writeFile(resolve(folder,'upgrade.json'),JSON.stringify({passed:false,checks,error:'upgrade_failed',createdAt:new Date().toISOString()},null,2)+'\n');console.error(error);process.exitCode=1;}
finally{await connection?.close();}
