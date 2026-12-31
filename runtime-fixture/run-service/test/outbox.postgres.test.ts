import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Client } from '@temporalio/client';
import { Store } from '../../src/store';
import { type Principal, type WorkflowInput, workflowId } from '../../src/contracts';
import { view } from '../../src/operator-contracts';
import { RunService } from '../src/service';
import { dispatcher } from '../src/dispatch';

const database=process.env.SCOPED_OUTBOX_TEST_DATABASE_URL;
const owner:Principal={tenantId:'tenant-a',actorId:'outbox-owner',role:'runner'};
const reviewer:Principal={tenantId:'tenant-a',actorId:'outbox-reviewer',role:'reviewer'};

test('durable outbox rotates failures, bounds hung RPCs, and reconciles ambiguous and expired commands',
  {skip:!database,timeout:30000},async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const store=new Store(database!,'scoped');t.after(()=>store.close());
  const service=new RunService(store);await service.init();
  const make=async()=>{
    const {receipt}=await service.submit(owner,{version:1,requestId:randomUUID(),workflow:'synthetic-update',input:{value:'original',scenario:'normal'}});
    return (await store.get(receipt.id)).input;
  };
  const awaiting=async()=>{
    const input=await make();await store.dispatched('start/'+input.runId);
    await store.transition(input.runId,'awaiting_review','prepared');return input;
  };
  const decide=async(input:WorkflowInput)=>(await service.command(input.runId,reviewer,{version:1,type:'review.decide',requestId:randomUUID(),proposalDigest:input.proposalDigest,decision:'approve'})).receipt.commandId;
  const revise=async(input:WorkflowInput)=>(await service.command(input.runId,owner,{version:1,type:'proposal.revise',requestId:randomUUID(),expectedDigest:input.proposalDigest,nextValue:'amended'})).receipt.commandId;
  const cases=new Map<string,{input:WorkflowInput;id:string;kind:string}>();
  for(let n=0;n<24;n++){
    const input=await awaiting(),kind=n%2===0?'review':'revise',id=kind==='review'?await decide(input):await revise(input);
    cases.set(workflowId(input),{input,id,kind});
  }
  const healthy=await make();
  const hungId=cases.values().next().value!.id;
  let starts=0,aborts=0,available=false,signal:AbortSignal|undefined;
  const delivered=new Map<string,unknown>();
  const temporal={
    withDeadline:(_deadline:number,fn:()=>Promise<unknown>)=>fn(),
    withAbortSignal:async(s:AbortSignal,fn:()=>Promise<unknown>)=>{signal=s;return fn();},
    workflow:{
      start:async()=>{starts++;},
      getHandle:(key:string)=>({executeUpdate:async(name:string,{updateId}:{updateId:string})=>{
        const c=cases.get(key)!;assert.equal(updateId,c.id);
        assert.equal(starts,1,'healthy start must precede the backlog of failing commands');
        if(!available){
          if(updateId===hungId)await new Promise<void>((resolve,reject)=>signal!.addEventListener('abort',()=>{aborts++;reject(new Error('deadline'));},{once:true}));
          throw new Error('controlled temporary failure');
        }
        if(delivered.has(updateId))return delivered.get(updateId);
        const outcome=name==='reviewDecision'?await store.applyDecision(c.input,c.id):(await store.applyRevision(c.input,c.id)).proposalDigest;
        delivered.set(updateId,outcome);
        throw new Error('lost acknowledgment');
      }})
    }
  } as unknown as Client;
  const dispatch=dispatcher(service,temporal);
  // A second poller may claim other rows but cannot claim an in-flight lease.
  const lease=await store.claimOutbox(1);assert.equal(lease.length,1);
  const second=await store.claimOutbox(1);assert.notEqual(lease[0]!.id,second[0]!.id);
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=to_timestamp(0) WHERE id=$1",[lease[0]!.id]);
  const replacement=await store.claimOutbox(1);
  assert.equal(replacement[0]!.id,lease[0]!.id);
  await store.finishOutbox(lease[0]!,{status:'applied'}); // stale lease is fenced
  assert.equal((await store.pool.query('SELECT dispatched FROM runtime_outbox WHERE id=$1',[lease[0]!.id])).rows[0].dispatched,false);
  await store.retryOutbox(replacement[0]!,'delivery_unconfirmed');await store.retryOutbox(second[0]!,'delivery_unconfirmed');
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE NOT dispatched");
  await dispatch();await dispatch();assert.equal(starts,1);assert(aborts>=1);
  assert.equal((await store.pool.query("SELECT dispatched FROM runtime_outbox WHERE id=$1",['start/'+healthy.runId])).rows[0].dispatched,true);
  const item=cases.values().next().value!;
  const pending=await service.commandResult(item.input.runId,item.id,owner);
  assert.equal(pending.result,null);assert.equal(pending.delivery?.status,'retrying');
  available=true;
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE NOT dispatched");
  await dispatch();await dispatch();
  assert.equal(delivered.size,24);
  // Every first RPC committed but lost its acknowledgment. Retry exactly the
  // same update IDs; the controlled scheduler returns its cached result.
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE NOT dispatched");
  const finish=store.finishOutbox.bind(store);
  let ledgerFailures=0;
  t.mock.method(store,'finishOutbox',async (...args:Parameters<typeof finish>)=>{
    if(args[0].reference_id===hungId&&ledgerFailures++===0)throw new Error('controlled ledger write failure');
    await finish(...args);
  });
  await dispatch();await dispatch();
  assert.equal((await service.commandResult(item.input.runId,item.id,owner)).result,null);
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=clock_timestamp() WHERE NOT dispatched");
  await dispatch();await dispatch();
  for(const c of cases.values())assert.deepEqual((await service.commandResult(c.input.runId,c.id,owner)).result,{status:'applied'});
  const missed=await awaiting(),missedId=await decide(missed);
  const revised=await awaiting(),revisionId=await revise(revised);
  await store.applyRevision(revised,revisionId);
  const expiredStart=await make();
  now=expiredStart.expiresAt+1;
  await dispatch();
  assert.deepEqual((await service.commandResult(missed.runId,missedId,owner)).result,{status:'rejected',reason:'expired'});
  assert.deepEqual((await service.commandResult(revised.runId,revisionId,owner)).result,{status:'applied'});
  assert.equal((await store.get(revised.runId)).status,'expired');
  assert.equal((await store.get(expiredStart.runId)).status,'expired');
  assert.equal(starts,1);
  assert.equal((await store.get(item.input.runId)).status,'approved');

  // Reverse pressure: all previously admitted starts precede a healthy review.
  // The first stalled start reaches the real cancellation bound, but the review
  // receives a reserved opportunity before the remaining starts.
  for(let n=0;n<24;n++)await make();
  const healthyReview=await awaiting(),healthyDecision=await decide(healthyReview);
  let stalledStarts=0,reviewed=false;
  const reverseClient={
    withDeadline:(_deadline:number,fn:()=>Promise<unknown>)=>fn(),
    withAbortSignal:async(s:AbortSignal,fn:()=>Promise<unknown>)=>{signal=s;return fn();},
    workflow:{
      start:async()=>{
        stalledStarts++;
        if(stalledStarts===1)await new Promise<void>((resolve,reject)=>signal!.addEventListener('abort',()=>reject(new Error('deadline')),{once:true}));
        throw new Error('controlled start failure');
      },
      getHandle:(key:string)=>({executeUpdate:async(name:string,{updateId}:{updateId:string})=>{
        assert.equal(stalledStarts,1,'review must precede the remaining failed starts');
        assert.equal(key,workflowId(healthyReview));assert.equal(updateId,healthyDecision);
        reviewed=true;return store.applyDecision(healthyReview,updateId);
      }})
    }
  } as unknown as Client;
  await dispatcher(service,reverseClient)();
  assert(reviewed);
  assert.deepEqual((await service.commandResult(healthyReview.runId,healthyDecision,owner)).result,{status:'applied'});
});

const fixtureDatabase=process.env.FIXTURE_OUTBOX_TEST_DATABASE_URL;
test('operator delivery evidence uses one snapshot and resolves settled reconcile and terminal rejection',
  {skip:!fixtureDatabase,timeout:15000},async t=>{
  const store=new Store(fixtureDatabase!);t.after(()=>store.close());
  const service=new RunService(store);await service.init();
  const make=async()=>{
    const result=await service.operator.create(owner,{version:1,requestId:randomUUID(),batchId:randomUUID(),fixture:'unknown'});
    const op=await service.operator.startInput(result.input.runId);
    const unknown=view(op,result.input,'outcome_unknown',1,1,[]);
    await service.operator.project(result.input.runId,unknown,'bootstrap');
    return {input:result.input,op,unknown};
  };
  const c=await make();
  const submit=async(action:'reconcile'|'reject',run=c)=>(await service.operator.submit(run.input.runId,reviewer,{
    version:1,requestId:randomUUID(),action,expected:{
      inputRevision:run.unknown.inputRevision,inputDigest:run.unknown.inputDigest,
      proposalRevision:run.unknown.proposalRevision,digest:run.unknown.digest,operationId:run.unknown.operationId,state:run.unknown.state
    }
  })).id;
  const reconciled=await submit('reconcile'),other=await submit('reconcile');
  assert.equal(await service.operator.deliveryEvidence(reconciled),undefined);
  const query=store.pool.query.bind(store.pool);
  let reads=0;
  const instrument=t.mock.method(store.pool,'query',(...args:Parameters<typeof query>)=>{
    reads++;return query(...args);
  });
  await service.operator.deliveryEvidence(reconciled);
  assert.equal(reads,1,'a single statement must read the command, its events, and terminal projection');
  instrument.mock.restore();
  await service.operator.project(c.input.runId,view(c.op,c.input,'reconciled',1,1,[]),reconciled+'/reconciled');
  assert.deepEqual(await service.operator.deliveryEvidence(reconciled),{status:'applied',reason:'reconciled_by_receipt'});
  assert.deepEqual(await service.operator.deliveryEvidence(other),{status:'rejected',reason:'workflow_closed_or_update_failed'});
  const r=await make(),rejected=await submit('reject',r),stale=await submit('reject',r);
  await service.operator.project(r.input.runId,view(r.op,r.input,'rejected',1,1,[]),rejected+'/rejected');
  assert.deepEqual(await service.operator.deliveryEvidence(rejected),{status:'applied',reason:'rejected'});
  assert.deepEqual(await service.operator.deliveryEvidence(stale),{status:'rejected',reason:'workflow_closed_or_update_failed'});

  // Reclaim an in-flight command whose original response arrives late. Both
  // the command result and the delivery ledger must belong to the new lease.
  const late=await make(),lateId=await submit('reconcile',late);
  const outboxId='operator/'+lateId;
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=to_timestamp(0) WHERE id=$1",[outboxId]);
  const [first]=await store.claimOutbox(1,'command');assert.equal(first!.id,outboxId);
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=to_timestamp(0) WHERE id=$1",[outboxId]);
  const [newer]=await store.claimOutbox(1,'command');assert.equal(newer!.id,outboxId);
  await service.operator.record(first!,{status:'rejected',reason:'late_result'});
  assert.equal((await service.operator.command(lateId)).result,null);
  assert.equal((await store.pool.query('SELECT dispatched FROM runtime_outbox WHERE id=$1',[outboxId])).rows[0].dispatched,false);
  const outcome={status:'applied',reason:'reconciled_by_receipt'} as const;
  const fail=t.mock.method(store,'finishOutbox',async()=>{throw new Error('controlled completion failure');});
  await assert.rejects(service.operator.record(newer!,outcome),/controlled completion failure/);
  fail.mock.restore();
  assert.equal((await service.operator.command(lateId)).result,null,'result rolls back if outbox completion fails');
  await service.operator.record(newer!,outcome);
  await service.operator.record(first!,{status:'rejected',reason:'late_result'});
  assert.deepEqual((await service.operator.command(lateId)).result,outcome);
  const completed=(await store.pool.query('SELECT dispatched,delivery_status,delivery_reason FROM runtime_outbox WHERE id=$1',[outboxId])).rows[0];
  assert.deepEqual(completed,{dispatched:true,delivery_status:outcome.status,delivery_reason:outcome.reason});
});

test('contended review expiry and approval are serialized by the persisted run lock',
  {skip:!database,timeout:15000},async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const store=new Store(database!,'scoped');t.after(()=>store.close());
  const service=new RunService(store);await service.init();
  const make=async()=>{
    const {receipt}=await service.submit(owner,{version:1,requestId:randomUUID(),workflow:'synthetic-update',input:{value:'expiry contention',scenario:'normal'}});
    const input=(await store.get(receipt.id)).input;
    await store.dispatched('start/'+input.runId);
    await store.transition(input.runId,'awaiting_review','prepared');
    const command=(await service.command(input.runId,reviewer,{
      version:1,type:'review.decide',requestId:randomUUID(),proposalDigest:input.proposalDigest,decision:'approve'
    })).receipt.commandId;
    const item={id:'review/'+command,kind:'review' as const,reference_id:command,attempts:1};
    return {input,command,item};
  };
  async function whileLocked<T>(input:WorkflowInput,activity:(pid:number)=>Promise<T>){
    const blocker=await store.pool.connect();
    try{
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM runtime_runs WHERE id=$1 FOR UPDATE',[input.runId]);
      const pid=(await blocker.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      return await activity(pid);
    }finally{
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  }
  async function waitForLock(pid:number,count=1){
    // Verify a real blocked PostgreSQL transaction, rather than relying on
    // elapsed sleeps as evidence that an activity reached its run row.
    for(let n=0;n<100;n++){
      const waiting=(await store.pool.query<{count:number}>(
        `WITH RECURSIVE blocked(pid) AS (
          SELECT $1::integer
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))
        ) SELECT (count(*)-1)::int AS count FROM blocked`,[pid])).rows[0]!.count;
      if(waiting>=count)return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('expected transaction did not wait on the held run row');
  }

  const expired=await make();
  let scan!:ReturnType<typeof store.outboxEvidence>;
  let decision!:ReturnType<typeof store.applyDecision>;
  await whileLocked(expired.input,async pid=>{
    // Queue expiry first, then queue the approval behind that same held row.
    scan=store.outboxEvidence(expired.item);
    await waitForLock(pid);
    decision=store.applyDecision(expired.input,expired.command);
    await waitForLock(pid,2);
    now=expired.input.expiresAt+1;
  });
  assert.deepEqual(await scan,{status:'rejected',reason:'expired'});
  assert.equal(await decision,'expired');
  const refused=await store.snapshot(expired.input.runId,owner);
  assert.equal(refused.status,'expired');
  assert.equal(refused.effect.status,'pending');
  assert.equal(refused.effect.epoch,0);
  assert(!refused.events.some(e=>e.type==='approved'));
  await assert.rejects(store.claimEffect(expired.input),/effect_not_authorized/);

  const approved=await make();
  await whileLocked(approved.input,async pid=>{
    decision=store.applyDecision(approved.input,approved.command);
    await waitForLock(pid);
  });
  assert.equal(await decision,'approve');
  assert.equal((await store.get(approved.input.runId)).status,'approved');
  // Now the expiry scan contends for the same row after approval committed.
  await whileLocked(approved.input,async pid=>{
    scan=store.outboxEvidence(approved.item);
    await waitForLock(pid);
    now=approved.input.expiresAt+1;
  });
  assert.deepEqual(await scan,{status:'applied'});
  const accepted=await store.snapshot(approved.input.runId,owner);
  assert.equal(accepted.status,'approved');
  assert(accepted.events.some(e=>e.type==='approved'));
  assert(!accepted.events.some(e=>e.type==='expired'));
  assert.equal(accepted.effect.status,'pending');
  assert.equal(accepted.effect.epoch,0);
  await assert.rejects(store.claimEffect(approved.input),/effect_not_authorized/);

  const revision=async()=>{
    const {receipt}=await service.submit(owner,{version:1,requestId:randomUUID(),workflow:'synthetic-update',input:{value:'revision expiry',scenario:'normal'}});
    const input=(await store.get(receipt.id)).input;
    await store.dispatched('start/'+input.runId);
    await store.transition(input.runId,'awaiting_review','prepared');
    const id=(await service.command(input.runId,owner,{version:1,type:'proposal.revise',requestId:randomUUID(),expectedDigest:input.proposalDigest,nextValue:'revised'})).receipt.commandId;
    return {input,id,item:{id:'revise/'+id,kind:'revise' as const,reference_id:id,attempts:1}};
  };
  const unapplied=await revision();
  let deferred!:ReturnType<typeof store.applyRevision>;
  await whileLocked(unapplied.input,async pid=>{
    deferred=store.applyRevision(unapplied.input,unapplied.id);
    await waitForLock(pid);
    now=unapplied.input.expiresAt+1;
  });
  await assert.rejects(deferred,/revision_expired/);
  assert.deepEqual(await store.outboxEvidence(unapplied.item),{status:'rejected',reason:'expired'});
  assert(!(await store.snapshot(unapplied.input.runId,owner)).events.some(e=>e.type==='revision_applied'));
  const applied=await revision();
  const committed=await store.applyRevision(applied.input,applied.id);
  now=applied.input.expiresAt+1;
  assert.deepEqual(await store.outboxEvidence(applied.item),{status:'applied'});
  assert.equal((await store.get(applied.input.runId)).status,'expired');
  assert.deepEqual(await store.applyRevision(applied.input,applied.id),committed);
  await assert.rejects(store.applyRevision({...applied.input,proposalDigest:'wrong'},applied.id),/revision_not_current/);

  // Hold an actual run row throughout delivery. Its older start must yield
  // promptly while an unrelated start and command finish on this same poll.
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=clock_timestamp()+interval '1 day' WHERE NOT dispatched");
  const start=async()=>{
    const {receipt}=await service.submit(owner,{version:1,requestId:randomUUID(),workflow:'synthetic-update',input:{value:'lock isolation',scenario:'normal'}});
    return (await store.get(receipt.id)).input;
  };
  const blocked=await start(),healthy=await start(),healthyReview=await make();
  await store.pool.query("UPDATE runtime_outbox SET next_attempt_at=to_timestamp(0) WHERE id=$1",['start/'+blocked.runId]);
  const started:string[]=[];
  const temporal={withDeadline:(_deadline:number,fn:()=>Promise<unknown>)=>fn(),withAbortSignal:(_signal:AbortSignal,fn:()=>Promise<unknown>)=>fn(),workflow:{
    start:async(_type:string,options:{workflowId:string})=>{started.push(options.workflowId);},
    getHandle:(key:string)=>({executeUpdate:async(_name:string,{updateId}:{updateId:string})=>{
      assert.equal(key,workflowId(healthyReview.input));return store.applyDecision(healthyReview.input,updateId);
    }})
  }} as unknown as Client;
  await whileLocked(blocked,async()=>{
    const began=performance.now();
    await dispatcher(service,temporal)();
    assert(performance.now()-began<1500,'locked run should not consume multiple long waits');
    assert.deepEqual(started,[workflowId(healthy)]);
    assert.deepEqual((await service.commandResult(healthyReview.input.runId,healthyReview.command,owner)).result,{status:'applied'});
    const pending=(await store.pool.query('SELECT dispatched,delivery_status FROM runtime_outbox WHERE id=$1',['start/'+blocked.runId])).rows[0];
    assert.deepEqual(pending,{dispatched:false,delivery_status:'retrying'});
  });
});
