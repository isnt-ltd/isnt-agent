import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Client } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import { activities } from '../../src/activities';
import { taskQueue, workflowId, type Principal, type Receipt, type WorkflowInput } from '../../src/contracts';
import { Store } from '../../src/store';
import { RunService } from '../src/service';
import { dispatcher } from '../src/dispatch';

const database=process.env.SCOPED_APPROVED_RECOVERY_TEST_DATABASE_URL;
const owner:Principal={tenantId:'tenant-a',actorId:'approved-recovery-owner',role:'runner'};
const reviewer:Principal={...owner,actorId:'approved-recovery-reviewer',role:'reviewer'};
const temporal={address:'127.0.0.1:7233',namespace:'approved-recovery'};
function receipt(input:WorkflowInput):Receipt{
  return {operationId:input.operationId,tenantId:input.tenantId,recordId:input.command.recordId,
    value:input.command.value,receiptId:1};
}
function described(input:WorkflowInput,status:string,extra:Record<string,unknown>={}){
  return {workflowId:workflowId(input),type:'reviewedUpdate',taskQueue,status:{name:status},
    closeTime:new Date(),...extra};
}

test('approved recovery uses closed scheduler evidence and a fenced, independently authorized effect ledger',
  {skip:!database,timeout:20_000},async t=>{
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    const store=new Store(database!,'scoped');
    t.after(()=>store.close());
    const service=new RunService(store);
    await service.init();
    await store.checkReady();
    await assert.rejects(store.checkReady(temporal),/runtime_executor_binding_mismatch/);
    await store.bindExecutor(temporal.address,temporal.namespace);
    await store.checkReady(temporal);
    await assert.rejects(store.checkReady({...temporal,namespace:'other'}),/runtime_executor_binding_mismatch/);

    const started=new Map<string,WorkflowInput>();
    const descriptions=new Map<string,()=>Promise<unknown>>();
    const inspected:string[]=[];
    const client={withDeadline:(_deadline:number,fn:()=>Promise<unknown>)=>fn(),
      withAbortSignal:(_signal:AbortSignal,fn:()=>Promise<unknown>)=>fn(),
      workflow:{
        async start(name:string,options:{workflowId:string;args:[WorkflowInput]}){
          assert.equal(name,'reviewedUpdate');
          const [input]=options.args;
          assert.equal(options.workflowId,workflowId(input));
          started.set(options.workflowId,input);
          await store.transition(input.runId,'awaiting_review','prepared');
        },
        getHandle(id:string){return {
          async executeUpdate(name:string,options:{args:[string]}){
            assert.equal(name,'reviewDecision');
            return store.applyDecision(started.get(id)!,options.args[0]);
          },
          async describe(){
            inspected.push(id);
            const observation=descriptions.get(id);
            if(!observation)throw new WorkflowNotFoundError('controlled absent',id,undefined);
            return observation();
          },
        };},
      },
    } as unknown as Client;
    const dispatch=dispatcher(service,client);
    async function makeDue(input:WorkflowInput){
      // Lease and backoff are exercised without sleeping or affecting other approvals.
      await store.pool.query("UPDATE runtime_runs SET recovery_due=clock_timestamp()+interval '1 day' WHERE status='approved'");
      await store.pool.query('UPDATE runtime_runs SET recovery_due=clock_timestamp() WHERE id=$1',[input.runId]);
    }
    async function recover(input:WorkflowInput,observation:()=>Promise<unknown>){
      descriptions.set(workflowId(input),observation);
      await makeDue(input);
      await dispatch();
      assert.equal(inspected.at(-1),workflowId(input));
    }
    async function approve(){
      const {receipt:admitted}=await service.submit(owner,{version:1,requestId:randomUUID(),
        workflow:'synthetic-update',input:{value:'controlled recovery',scenario:'normal'}});
      await dispatch();
      const {input}=await store.get(admitted.id);
      assert.equal((await store.get(input.runId)).status,'awaiting_review');
      const {receipt:decision}=await service.command(input.runId,reviewer,{version:1,type:'review.decide',
        requestId:randomUUID(),proposalDigest:input.proposalDigest,decision:'approve'});
      await dispatch();
      assert.equal((await store.get(input.runId)).status,'approved');
      // Ensure this particular case is the next explicit recovery probe.
      await store.pool.query("UPDATE runtime_runs SET recovery_due=clock_timestamp()+interval '1 day' WHERE status='approved'");
      return {input,decision};
    }
    async function projection(input:WorkflowInput){return service.snapshot(input.runId,owner);}
    async function effect(input:WorkflowInput){return (await store.snapshot(input.runId,owner)).effect;}
    async function eventCount(input:WorkflowInput,sourceKey:string){
      return (await store.pool.query<{count:number}>('SELECT count(*)::int AS count FROM runtime_events WHERE run_id=$1 AND source_key=$2',[input.runId,sourceKey])).rows[0]!.count;
    }
    const methods:string[]=[];
    t.mock.method(globalThis,'fetch',async(_url:string,init?:RequestInit)=>{
      const method=init?.method??'GET';methods.push(method);
      assert.equal(method,'POST','recovery must not issue destination reads or writes');
      const sent=JSON.parse(String(init?.body));
      return new Response(JSON.stringify({operationId:sent.operationId,tenantId:sent.tenantId,
        recordId:sent.recordId,value:sent.value,receiptId:1}),{status:200});
    });
    const base=activities(store,'http://127.0.0.1:1');

    // The original activity recorded a bound receipt, but its workflow result
    // failed to reach the terminal projection before Temporal closed.
    const success=(await approve()).input;
    const successful=await base.write(success);
    assert.deepEqual(successful,{status:'succeeded',receipt:receipt(success)});
    assert.equal((await store.get(success.runId)).status,'approved');
    await recover(success,async()=>described(success,'COMPLETED'));
    assert.deepEqual((await projection(success)).outcome,{kind:'effect-receipt',receipt:receipt(success)});
    assert.deepEqual(await store.recoveryStatus(success.runId),{attempts:1,status:'reconciled',reason:'COMPLETED'});
    assert.equal(await eventCount(success,'workflow/recovery'),1);
    assert.equal(await eventCount(success,'terminal'),1);
    await dispatch();
    assert.equal(await eventCount(success,'workflow/recovery'),1);
    assert.deepEqual(methods,['POST']);

    // A prior claim without a committed receipt remains unknown, and no
    // retry or stale completion can turn it into a new external write.
    const unknown=(await approve()).input;
    const claim=await store.claimEffect(unknown);
    assert.equal(claim.prior,'pending');
    await recover(unknown,async()=>described(unknown,'FAILED'));
    assert.equal((await projection(unknown)).status,'unknown');
    assert.deepEqual((await projection(unknown)).outcome,{kind:'unknown'});
    assert.deepEqual((await effect(unknown)).result,{status:'unknown_external_result'});
    assert.equal((await effect(unknown)).epoch,claim.epoch);
    assert.deepEqual(await base.write(unknown),{status:'unknown_external_result'});
    await assert.rejects(store.finishEffect(unknown,claim.epoch,{status:'succeeded',receipt:receipt(unknown)}),/effect_result_conflict/);
    assert.equal(await eventCount(unknown,'effect/result'),1);
    assert.deepEqual(methods,['POST']);

    // No claimed effect: closed before the deadline is failed, while closed
    // after the immutable approval deadline is expired (zero claims either way).
    const before=(await approve()).input;
    await recover(before,async()=>described(before,'CANCELLED'));
    assert.equal((await projection(before)).status,'failed');
    assert.equal((await effect(before)).status,'pending');
    assert.equal((await effect(before)).epoch,0);
    await assert.rejects(store.claimEffect(before),/effect_not_authorized/);
    const after=(await approve()).input;
    const originalNow=now;now=after.expiresAt;
    await recover(after,async()=>described(after,'TIMED_OUT'));
    assert.equal((await projection(after)).status,'refused');
    assert.deepEqual((await projection(after)).outcome,{kind:'refusal',reason:'expired'});
    assert.equal((await effect(after)).epoch,0);
    await assert.rejects(store.claimEffect(after),/effect_not_authorized/);
    now=originalNow;

    // Nonterminal, unavailable, or misbound scheduler responses are never
    // used as proof of closure. The approved status still counts toward quota.
    const unresolved=(await approve()).input;
    now=unresolved.expiresAt+1;
    for(const [observation,reason,state] of [
      [async()=>described(unresolved,'RUNNING',{closeTime:undefined}),'workflow_running','running'],
      [async()=>{throw new WorkflowNotFoundError('not found',workflowId(unresolved),undefined);},'workflow_not_found','unconfirmed'],
      [async()=>{throw new Error('controlled unavailable');},'workflow_unconfirmed','unconfirmed'],
      [async()=>described(unresolved,'COMPLETED',{closeTime:undefined}),'workflow_unconfirmed','unconfirmed'],
      [async()=>described(unresolved,'COMPLETED',{workflowId:'foreign'}),'workflow_binding_mismatch','unconfirmed'],
      [async()=>described(unresolved,'COMPLETED',{type:'operatorCase'}),'workflow_binding_mismatch','unconfirmed'],
      [async()=>described(unresolved,'COMPLETED',{taskQueue:'unknown'}),'workflow_binding_mismatch','unconfirmed'],
    ] as const){
      await recover(unresolved,observation);
      assert.equal((await store.get(unresolved.runId)).status,'approved');
      assert.equal((await effect(unresolved)).epoch,0);
      assert.match(String((await store.recoveryStatus(unresolved.runId))?.reason),new RegExp('^'+reason+'$'));
      assert.equal((await store.recoveryStatus(unresolved.runId))?.status,state);
      assert.equal((await store.pool.query<{count:number}>("SELECT count(*)::int AS count FROM runtime_runs WHERE id=$1 AND status='approved'",[unresolved.runId])).rows[0]!.count,1);
    }
    await recover(unresolved,async()=>described(unresolved,'TERMINATED'));
    assert.deepEqual((await projection(unresolved)).outcome,{kind:'refusal',reason:'expired'});
    now=originalNow;

    // A superseded recovery lease cannot publish or delay the current claim.
    const fenced=(await approve()).input;
    await makeDue(fenced);
    const [old]=await store.claimApprovedRecovery(1);assert(old);
    await makeDue(fenced);
    const [current]=await store.claimApprovedRecovery(1);assert(current);
    assert.equal(current.attempt,old.attempt+1);
    await store.retryApprovedRecovery(old,'workflow_not_found');
    assert.equal((await store.recoveryStatus(fenced.runId))?.status,'checking');
    assert.equal(await store.recoverClosedApproval(old,'FAILED'),false);
    assert.equal(await store.recoverClosedApproval(current,'FAILED'),true);
    assert.equal(await store.recoverClosedApproval(current,'FAILED'),false);
    assert.equal(await eventCount(fenced,'workflow/recovery'),1);

    // The scheduler description can be delayed while a terminal effect
    // commits. Recovery must preserve the authoritative concurrent result.
    const concurrent=(await approve()).input;
    const concurrentClaim=await store.claimEffect(concurrent);
    let entered!:()=>void,release!:()=>void;
    const reached=new Promise<void>(resolve=>{entered=resolve;});
    const held=new Promise<void>(resolve=>{release=resolve;});
    descriptions.set(workflowId(concurrent),async()=>{entered();await held;return described(concurrent,'COMPLETED');});
    await makeDue(concurrent);
    const checking=dispatch();
    await reached;
    try{
      const completed=await store.finishEffect(concurrent,concurrentClaim.epoch,{status:'succeeded',receipt:receipt(concurrent)});
      await store.transition(concurrent.runId,'succeeded','terminal',completed);
    }finally{release();}
    await checking;
    assert.deepEqual((await projection(concurrent)).outcome,{kind:'effect-receipt',receipt:receipt(concurrent)});
    assert.equal(await eventCount(concurrent,'terminal'),1);
    assert.equal(await eventCount(concurrent,'workflow/recovery'),0);

    // A deadline resolver consults the committed decision, not an in-memory
    // workflow update acknowledgement. It cannot authorize a first expired write.
    const deadline=await approve();
    assert.deepEqual(await store.resolveReviewDeadline(deadline.input),{decision:'approve',input:deadline.input});
    const expired=(await approve());
    now=expired.input.expiresAt;
    assert.deepEqual(await store.resolveReviewDeadline(expired.input),{decision:'expired',input:expired.input});
    assert.equal((await store.get(expired.input.runId)).status,'expired');
    assert.equal(await eventCount(expired.input,'decision/'+expired.decision.commandId),1);
    assert.equal(await eventCount(expired.input,'approval/expired-before-effect'),1);
    assert.equal(await store.applyDecision(expired.input,expired.decision.commandId),'approve');
    await assert.rejects(store.claimEffect(expired.input),/effect_not_authorized/);
    assert.equal((await effect(expired.input)).epoch,0);
    assert.deepEqual(methods,['POST']);
  });
