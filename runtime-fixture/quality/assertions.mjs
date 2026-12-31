import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CASES, REQUIRED_SOURCE_CHECKS } from './manifest.mjs';

export function canonical(value) {
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
export const digest=value=>createHash('sha256').update(canonical(value)).digest('hex');
const uuid=value=>assert.match(value,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
function keys(value,names) {assert(value&&typeof value==='object'&&!Array.isArray(value));assert.deepEqual(Object.keys(value).sort(),[...names].sort());}
const equal=(a,b)=>assert.equal(canonical(a),canonical(b));
function principal(value,role) {equal(value,{tenantId:'tenant-a',actorId:`fixture-${role}-a`,role});}
function receipt(value,input) {
  keys(value,['operationId','tenantId','recordId','value','receiptId']);
  assert(Number.isSafeInteger(value.receiptId)&&value.receiptId>0);
  for(const key of ['operationId','tenantId','recordId','value'])assert.equal(value[key],input.effect[key]);
}
function outcome(value,input,status) {
  if(status==='rejected'){assert.equal(value,null);return;}
  if(status==='succeeded'){keys(value,['status','receipt']);receipt(value.receipt,input);}
  else keys(value,['status']);
  assert.equal(value.status,status);
}
function ordered(rows) {
  assert(Array.isArray(rows)&&rows.length>0);
  for(let i=0;i<rows.length;i++){
    assert(Number.isSafeInteger(Number(rows[i].id))&&Number(rows[i].id)>0);
    if(i)assert(Number(rows[i].id)>Number(rows[i-1].id));
  }
  assert.equal(new Set(rows.map(r=>r.source_key)).size,rows.length);
}

/** Pure, fail-closed assertions. All planned check slots execute even for malformed input. */
export function evaluateEvidence(bundle) {
  const checks=[];
  const check=(id,fn)=>{try{fn();checks.push({id,pass:true});}catch{checks.push({id,pass:false,reason:'invariant_failed'});}};
  check('bundle.synthetic-v1',()=>{
    assert.equal(bundle.version,1);assert.equal(bundle.mode,'synthetic');assert.equal(bundle.providerCalls,0);
    assert(Number.isFinite(Date.parse(bundle.capturedAt)));
    assert.equal(bundle.provenance.method,'read-only-postgres-api-destination');
    assert.match(bundle.provenance.sourceSha256,/^[a-f0-9]{64}$/);
    assert.equal(createHash('sha256').update(bundle.provenance.sourceText).digest('hex'),bundle.provenance.sourceSha256);
    equal(JSON.parse(bundle.provenance.sourceText),bundle.sourceReport);
  });
  check('bundle.source-check-completeness',()=>{
    const report=bundle.sourceReport;
    assert.equal(report.mode,'synthetic');assert.equal(report.passed,true);assert.equal(report.providerCalls,0);
    assert(Number.isFinite(Date.parse(report.createdAt)));
    assert.equal(new Set(report.checks.map(c=>c.id)).size,report.checks.length);
    for(const id of REQUIRED_SOURCE_CHECKS)assert.equal(report.checks.find(c=>c.id===id)?.pass,true);
    assert(report.checks.every(c=>c.pass===true));
  });
  check('bundle.exact-case-set',()=>{
    assert(Array.isArray(bundle.cases));
    equal(bundle.cases.map(c=>c.id).sort(),CASES.map(c=>c.id).sort());
    assert.equal(new Set(bundle.cases.map(c=>c.db.run.id)).size,CASES.length);
    assert.equal(new Set(bundle.cases.map(c=>c.db.run.input.operationId)).size,CASES.length);
  });
  for(const spec of CASES) {
    const c=Array.isArray(bundle?.cases)?bundle.cases.find(c=>c.id===spec.id):undefined;
    check(`${spec.id}.input-and-identity`,()=>{
      const {run}=c.db, input=run.input,cmd=input.command;
      uuid(run.id);uuid(input.operationId);uuid(cmd.requestId);
      keys(cmd,['version','type','requestId','recordId','value','safety','scenario']);
      assert.equal(cmd.version,1);assert.equal(cmd.type,'run.synthetic-update');assert.equal(cmd.recordId,'record-001');
      assert.match(cmd.value,/^SYNTHETIC [a-f0-9-]{36}$/);assert(cmd.value.length<=80);
      assert.equal(cmd.safety,spec.safety);assert.equal(cmd.scenario,spec.scenario);
      assert.equal(input.version,1);assert.equal(run.id,input.runId);assert.equal(run.tenant_id,'tenant-a');
      assert.equal(input.tenantId,run.tenant_id);assert.equal(run.request_id,cmd.requestId);
      assert(Number.isSafeInteger(input.expiresAt));principal(run.principal,'runner');
    });
    check(`${spec.id}.immutable-proposal-binding`,()=>{
      const {run}=c.db,input=run.input,cmd=input.command;
      equal(input.effect,{version:1,type:'effect.synthetic-write',operationId:input.operationId,tenantId:input.tenantId,recordId:cmd.recordId,value:cmd.value,safety:cmd.safety,scenario:cmd.scenario});
      assert.equal(digest(cmd),run.request_hash);assert.equal(digest(input.effect),input.proposalDigest);
      assert.equal(c.snapshot.proposalDigest,input.proposalDigest);
      assert.equal(run.current_digest,input.proposalDigest);assert.equal(c.db.proposals.length,1);
      const proposal=c.db.proposals[0];assert.equal(proposal.revision,1);
      assert.equal(proposal.run_id,run.id);assert.equal(proposal.digest,input.proposalDigest);equal(proposal.input,input);
      equal(c.db.revisions,[]);
    });
    check(`${spec.id}.authorized-durable-review`,()=>{
      const {run,decisions}=c.db;assert.equal(decisions.length,1);const d=decisions[0];
      uuid(d.id);uuid(d.request_id);principal(d.principal,'reviewer');
      assert.equal(d.run_id,run.id);assert.equal(d.tenant_id,run.tenant_id);
      equal(d.command,{version:1,type:'review.decide',requestId:d.request_id,decision:spec.decision,proposalDigest:run.input.proposalDigest});
    });
    check(`${spec.id}.ordered-review-before-effect`,()=>{
      const {run,events,decisions}=c.db,d=decisions[0];ordered(events);
      const expected=[['admission','admitted'],['prepared','awaiting_review'],[`decision/${d.id}`,spec.decision==='approve'?'approved':'rejected']];
      if(spec.decision==='approve')expected.push(['effect/start','effect_started'],['effect/result',spec.id==='reconciled'?'effect_reconciled':spec.status],['terminal',spec.status]);
      equal(events.map(e=>[e.source_key,e.type]),expected);
      assert(events.every(e=>e.run_id===run.id));
    });
    check(`${spec.id}.audit-authority`,()=>{
      const {run,audit,decisions}=c.db;ordered(audit);const d=decisions[0];
      const expected=[['admission','admit','runner'],[`decision/${d.id}`,spec.decision,'reviewer']];
      if(spec.decision==='approve')expected.push(['effect/start','effect_start','runner'],['effect/result',spec.status,'runner']);
      equal(audit.map(a=>[a.source_key,a.action,a.principal.role]),expected);
      for(const a of audit){assert.equal(a.run_id,run.id);principal(a.principal,a.source_key.startsWith('decision/')?'reviewer':'runner');}
    });
    check(`${spec.id}.independent-effect-counts`,()=>{
      keys(c.destination.stats,['effects','dispatches']);
      equal(c.destination.stats,spec.decision==='approve'?{effects:1,dispatches:1}:{effects:0,dispatches:0});
      if(spec.decision==='approve')receipt(c.destination.receipt,c.db.run.input);
      else assert.equal(c.destination.receipt,null);
    });
    check(`${spec.id}.typed-terminal-outcome`,()=>{
      const {run,effects}=c.db;assert.equal(run.status,spec.status);assert.equal(effects.length,1);const effect=effects[0];
      assert.equal(effect.operation_id,run.input.operationId);assert.equal(effect.tenant_id,run.tenant_id);assert.equal(effect.run_id,run.id);
      assert.equal(effect.status,spec.status==='rejected'?'pending':spec.status);
      assert(Number.isSafeInteger(effect.epoch));assert(effect.epoch>=(spec.recovered?2:spec.decision==='approve'?1:0));
      if(spec.decision==='reject')assert.equal(effect.epoch,0);
      outcome(run.result,run.input,spec.status);outcome(effect.result,run.input,spec.status);
      equal(run.result,effect.result);
      if(spec.status==='succeeded')equal(run.result.receipt,c.destination.receipt);
    });
    check(`${spec.id}.api-projection-matches-ledger`,()=>{
      const {run,effects,events}=c.db,s=c.snapshot,e=effects[0];
      keys(s,['id','tenantId','status','proposalDigest','proposalRevision','operationId','result','events','effect']);
      assert.equal(s.proposalRevision,1);
      assert.equal(s.id,run.id);assert.equal(s.tenantId,run.tenant_id);assert.equal(s.status,run.status);
      assert.equal(s.operationId,run.input.operationId);equal(s.result,run.result);
      equal(s.effect,{operation_id:e.operation_id,status:e.status,epoch:e.epoch,result:e.result});
      equal(s.events.map(e=>({id:String(e.id),type:e.type})),events.map(e=>({id:String(e.id),type:e.type})));
    });
    check(`${spec.id}.integration-source-correlation`,()=>{
      const source=bundle.sourceReport.checks.find(x=>x.id===spec.source),run=c.db.run;
      if(spec.id!=='rejected')assert.equal(source.runId,run.id);
      if(source.operationId)assert.equal(source.operationId,run.input.operationId);
      if(source.destination)equal(source.destination,c.destination.stats);
      if(source.outcome)assert.equal(source.outcome,run.status);
      if(source.epoch!==undefined)assert.equal(source.epoch,c.db.effects[0].epoch);
      const admission=run.input.expiresAt-600000,finished=Date.parse(bundle.sourceReport.createdAt);
      assert(admission<=finished&&admission>=finished-10*60_000);
      if(spec.id==='rejected')assert.equal(bundle.provenance.rejectedSelection,'unique-rejected-in-source-window');
    });
  }
  const passed=checks.filter(c=>c.pass).length;
  const casePasses=CASES.filter(s=>checks.filter(c=>c.id.startsWith(s.id+'.')).every(c=>c.pass)).length;
  return {version:1,mode:'synthetic',passed:passed===checks.length,providerCalls:0,
    metrics:{criticalChecks:{numerator:passed,denominator:checks.length},fixtureCases:{numerator:casePasses,denominator:CASES.length}},checks};
}
