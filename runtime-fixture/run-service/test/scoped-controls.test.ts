import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { Client } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import { Store,scopedRunLimits } from '../../src/store';
import { workflowId,type Principal,type WorkflowInput } from '../../src/contracts';
import { buildReport } from '../../src/document-report';
import { RunService } from '../src/service';
import { dispatcher } from '../src/dispatch';

const cancelDatabase=process.env.SCOPED_CANCEL_TEST_DATABASE_URL;
const quotaDatabase=process.env.SCOPED_QUOTA_TEST_DATABASE_URL;
const runner:Principal={tenantId:'tenant-a',actorId:'control-owner',role:'runner'};
const reviewer:Principal={tenantId:'tenant-a',actorId:'control-reviewer',role:'reviewer'};
const peer:Principal={...runner,actorId:'control-peer'};
const external:Principal={...runner,tenantId:'tenant-b'};
const submit=()=>({version:1 as const,requestId:randomUUID(),workflow:'synthetic-update' as const,input:{value:'controlled only',scenario:'normal' as const}});
const report=()=>({version:1 as const,requestId:randomUUID(),workflow:'document-report' as const,input:{sourceId:'control-report',text:'Record: record-001\nObserved value: v'}});
const cancel=(expectedDigest:string)=>({version:1 as const,type:'run.cancel' as const,requestId:randomUUID(),expectedDigest});
const approve=(proposalDigest:string)=>({version:1 as const,type:'review.decide' as const,requestId:randomUUID(),proposalDigest,decision:'approve' as const});

test('owner cancellation fences admission, review and report completion before effect authority',{skip:!cancelDatabase,timeout:20000},async t=>{
  const store=new Store(cancelDatabase!,'scoped');t.after(()=>store.close());const service=new RunService(store);await service.init();
  const started=new Set<string>(),cancelled:string[]=[];
  let delayedStart:string|undefined,notifyStarted!:()=>void,loseAck!:()=>void;
  const reached=new Promise<void>(resolve=>{notifyStarted=resolve;}),lost=new Promise<void>(resolve=>{loseAck=resolve;});
  const temporal={withDeadline:(_deadline:number,fn:()=>Promise<unknown>)=>fn(),withAbortSignal:(_signal:AbortSignal,fn:()=>Promise<unknown>)=>fn(),workflow:{
    async start(name:string,options:{workflowId:string;args:[WorkflowInput|string,string?]}){
      if(options.workflowId===delayedStart){notifyStarted();await lost;throw new Error('controlled ambiguous start acknowledgment');}
      started.add(options.workflowId);
      if(name==='reviewedUpdate'){const input=options.args[0] as WorkflowInput;await store.transition(input.runId,'awaiting_review','prepared');}
    },
    getHandle(id:string){return {async cancel(){cancelled.push(id);if(!started.has(id))throw new WorkflowNotFoundError('not found',id,undefined);}};}
  }} as unknown as Client;
  const dispatch=dispatcher(service,temporal);
  const queued=(await service.submit(runner,submit())).receipt;
  const initial=await service.snapshot(queued.id,runner);assert('cancelDigest' in initial&&initial.cancelDigest);
  const request=cancel(initial.cancelDigest);
  await assert.rejects(service.command(queued.id,reviewer,request),{status:403});
  await assert.rejects(service.command(queued.id,peer,request),{status:404});
  await assert.rejects(service.command(queued.id,external,request),{status:404});
  await assert.rejects(service.command(queued.id,runner,{...request,expectedDigest:'a'.repeat(64)}),{status:409});
  const first=await service.command(queued.id,runner,request);assert.equal(first.created,true);
  assert.deepEqual((await service.command(queued.id,runner,request)).receipt,first.receipt);
  await assert.rejects(service.command(queued.id,runner,cancel(initial.cancelDigest)),{status:409});
  await dispatch();const terminal=await service.snapshot(queued.id,runner);
  assert.equal(terminal.status,'cancelled');assert.equal(terminal.terminal,true);assert.deepEqual(terminal.outcome,{kind:'refusal',reason:'cancelled'});assert(!('canCancel' in terminal));
  const initialInput=(await store.get(queued.id)).input;
  assert(!started.has(workflowId(initialInput)));assert(!cancelled.includes(workflowId(initialInput)));
  assert.equal((await service.commandResult(queued.id,first.receipt.commandId,reviewer)).delivery?.status,'applied');
  await assert.rejects(store.claimEffect(initialInput),/effect_not_authorized/);

  // A Start already in flight can arrive after a cancelled run and a NotFound
  // from the first scheduler cancellation. Keep delivery unresolved until the
  // late workflow is observed by a subsequent cancellation RPC.
  const ambiguous=(await service.submit(runner,submit())).receipt;
  const ambiguousInput=(await store.get(ambiguous.id)).input;delayedStart=workflowId(ambiguousInput);
  const inflight=dispatch();await reached;
  const ambiguousCancel=await service.command(ambiguous.id,runner,cancel(ambiguousInput.proposalDigest));
  loseAck();await inflight;
  const pending=(await service.commandResult(ambiguous.id,ambiguousCancel.receipt.commandId,runner));
  assert.equal(pending.delivery?.status,'retrying');assert.equal(pending.delivery?.reason,'start_unconfirmed');
  started.add(delayedStart);await store.pool.query('UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE reference_id=$1',[ambiguousCancel.receipt.commandId]);
  await dispatch();assert.equal((await service.commandResult(ambiguous.id,ambiguousCancel.receipt.commandId,runner)).delivery?.status,'applied');
  assert.equal((await store.get(ambiguous.id)).status,'cancelled');await assert.rejects(store.claimEffect(ambiguousInput),/effect_not_authorized/);

  const parked=(await service.submit(runner,submit())).receipt;await dispatch();
  const parkedInput=(await store.get(parked.id)).input;
  const parkedBefore=await service.snapshot(parked.id,runner);assert.equal(parkedBefore.status,'awaiting_review');assert('cancelDigest' in parkedBefore&&parkedBefore.cancelDigest);
  const parkedCancel=await service.command(parked.id,runner,cancel(parkedBefore.cancelDigest));
  await assert.rejects(service.command(parked.id,reviewer,approve(parkedInput.proposalDigest)),{status:409});
  await dispatch();assert(cancelled.includes(workflowId(parkedInput)));
  await assert.rejects(store.claimEffect(parkedInput),/effect_not_authorized/);
  assert.deepEqual((await service.commandResult(parked.id,parkedCancel.receipt.commandId,runner)).result,{status:'applied'});

  const decisionFirst=(await service.submit(runner,submit())).receipt;await dispatch();
  const decisionInput=(await store.get(decisionFirst.id)).input;
  await service.command(decisionFirst.id,reviewer,approve(decisionInput.proposalDigest));
  await assert.rejects(service.command(decisionFirst.id,runner,cancel(decisionInput.proposalDigest)),{status:409});
  assert(!('canCancel' in await service.snapshot(decisionFirst.id,runner)));

  const document=(await service.submit(runner,report())).receipt;
  const reportInput=(await store.getReport(document.id)).input;
  const claim=await store.claimReport(document.id,reportInput.sourceDigest);assert(!claim.terminal);
  const reportCancel=cancel(reportInput.sourceDigest);
  const reportReceipt=await service.command(document.id,runner,reportCancel);
  await store.finishReport(claim.input,claim.epoch,buildReport(claim.input,{recordId:'record-001',value:'v'}));
  assert.deepEqual((await service.snapshot(document.id,runner)).outcome,{kind:'refusal',reason:'cancelled'});
  assert.equal((await store.getReport(document.id)).result,null);assert((await store.claimReport(document.id,reportInput.sourceDigest)).terminal);
  assert.deepEqual((await service.command(document.id,runner,reportCancel)).receipt,reportReceipt.receipt);
  const effects=(await store.pool.query("SELECT status,epoch FROM runtime_effects WHERE run_id=ANY($1)",[[queued.id,parked.id]])).rows;
  assert.equal(effects.length,2);assert(effects.every(row=>row.status==='pending'&&row.epoch===0));
  assert.equal((await store.pool.query('SELECT 1 FROM runtime_effects WHERE run_id=$1',[document.id])).rowCount,0);
  assert.equal((await store.pool.query("SELECT count(*)::int AS n FROM runtime_events WHERE run_id=$1 AND type='cancelled'",[document.id])).rows[0].n,1);
});

test('scoped tenant-wide admission quotas serialize across pools and both job shapes, with exact retry preserved',{skip:!quotaDatabase,timeout:30000},async t=>{
  const a=new Store(quotaDatabase!,'scoped'),b=new Store(quotaDatabase!,'scoped');t.after(()=>a.close());t.after(()=>b.close());
  const left=new RunService(a),right=new RunService(b);await left.init();await right.init();
  const requests=Array.from({length:scopedRunLimits.outstanding+1},(_,index)=>index%2?report():submit());
  const results=await Promise.allSettled(requests.map((command,i)=>(i%2?left:right).submit(runner,command)));
  const accepted=results.flatMap((result,index)=>result.status==='fulfilled'?[{receipt:result.value.receipt,index}]:[]);
  const denied=results.filter(result=>result.status==='rejected');assert.equal(accepted.length,scopedRunLimits.outstanding);assert.equal(denied.length,1);
  assert.equal((denied[0] as PromiseRejectedResult).reason.status,429);
  const original=accepted[0]!;assert.deepEqual((await right.submit(runner,requests[original.index]!)).receipt,original.receipt);
  await assert.rejects(left.submit(peer,submit()),{status:429});
  assert.equal((await right.submit(external,report())).created,true);
  const active=accepted.map(result=>result.receipt.id);
  // Cancel one job for each new admission. Outstanding capacity is freed, while
  // the rolling admission window still counts every newly accepted logical run.
  for(let total=scopedRunLimits.outstanding;total<scopedRunLimits.hourly;total++){
    const id=active.shift()!;const row=await a.getExecution(id);
    await left.command(id,runner,cancel(row.current_digest));
    active.push((await right.submit(runner,total%2?submit():report())).receipt.id);
  }
  const id=active.shift()!,row=await a.getExecution(id);
  await left.command(id,runner,cancel(row.current_digest));
  await assert.rejects(right.submit(runner,report()),{status:429});
  assert.deepEqual((await right.submit(runner,requests[original.index]!)).receipt,original.receipt);
  await a.pool.query("UPDATE runtime_runs SET admitted_at=clock_timestamp()-interval '1 hour 1 second' WHERE id=$1",[original.receipt.id]);
  await right.submit(runner,report());
  const counts=(await a.pool.query(`SELECT count(*) FILTER (WHERE admitted_at>clock_timestamp()-interval '1 hour')::int AS hourly,
    count(*) FILTER (WHERE status IN ('admitted','awaiting_review','processing','approved'))::int AS outstanding FROM runtime_runs WHERE tenant_id='tenant-a'`)).rows[0];
  assert.deepEqual(counts,{hourly:scopedRunLimits.hourly,outstanding:scopedRunLimits.outstanding});
  // No worker may have prepared a start whose deadline already passed. A
  // periodic scope sweep records expiry even after its delivery was acknowledged.
  const parked=active[0]!;
  await a.pool.query("UPDATE runtime_runs SET input=jsonb_set(input,'{expiresAt}',to_jsonb($2::bigint)) WHERE id=$1",[parked,Date.now()-1]);
  await a.dispatched('start/'+parked);await a.sweepExpired();
  assert.equal((await left.snapshot(parked,runner)).status,'refused');
  // Simulate the previous schema in this disposable DB and preserve an old
  // admission's original timestamp from the immutable expiry on upgrade.
  const historical=active[1]!,expiry=Date.now()-2*60*60_000;
  await a.pool.query("UPDATE runtime_runs SET input=jsonb_set(input,'{expiresAt}',to_jsonb($2::bigint)) WHERE id=$1",[historical,expiry]);
  await a.pool.query('ALTER TABLE runtime_runs DROP COLUMN admitted_at');await left.init();
  const restored=(await a.pool.query('SELECT admitted_at FROM runtime_runs WHERE id=$1',[historical])).rows[0].admitted_at as Date;
  assert.equal(restored.getTime(),expiry-600000);
  // Older event rows have no known wall-clock time. Migration preserves them
  // without synthesizing timestamps while new committed events are timed.
  const priorEvents=(await a.pool.query('SELECT id,source_key,type FROM runtime_events ORDER BY id')).rows;
  await a.pool.query('ALTER TABLE runtime_events DROP COLUMN occurred_at');await left.init();
  assert.deepEqual((await a.pool.query('SELECT id,source_key,type FROM runtime_events ORDER BY id')).rows,priorEvents);
  assert.equal((await a.pool.query('SELECT count(*)::int AS n FROM runtime_events WHERE occurred_at IS NOT NULL')).rows[0].n,0);
  const nextEffect=(await a.pool.query("SELECT id FROM runtime_runs WHERE execution_kind='reviewed-effect' AND status='admitted' AND (input->>'expiresAt')::bigint>$1 ORDER BY id LIMIT 1",[Date.now()])).rows[0];
  assert(nextEffect);await a.transition(nextEffect.id,'awaiting_review','prepared');
  assert((await a.pool.query("SELECT occurred_at FROM runtime_events WHERE run_id=$1 AND source_key='prepared'",[nextEffect.id])).rows[0].occurred_at instanceof Date);
});
