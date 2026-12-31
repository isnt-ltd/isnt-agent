import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {LOCAL_POLICY,MOCK_CATALOG,runRoutedTurn,type BackendProfile,type ProviderResult,type RoutedEvent,type TurnInput,type OutputSchema} from '@isnt/routing';
import { persistedResult } from '../src/routed-result.js';
import { MemoryStore } from '../src/memory-store.js';
import { PostgresStore } from '../src/postgres-store.js';
import { migrate, localDatabaseUrl } from '../src/migrate.js';
import { createApi } from '../src/http.js';
import { TurnRunner } from '../src/runner.js';
import type { Store } from '../src/types.js';

const variants:ProviderResult[]=[{kind:'structured',value:{ready:true,count:2}},{kind:'refusal',reason:'Required evidence is missing.'},{kind:'tool-calls',calls:[{id:'proposal_1',name:'synthetic_update',arguments:'{"value":"synthetic"}'}]}];
const completed=(id:string,result?:ProviderResult):RoutedEvent=>({type:'completed',id:id+':1',sequence:1,turnId:id,...(result===undefined?{}:{result})});
test('result persistence accepts detached JSON variants and rejects malformed/oversized/executable values',()=>{
  for(const value of variants){const copy=persistedResult(value);assert.deepEqual(copy,value);assert.notEqual(copy,value);}
  const getter=Object.defineProperty({},'x',{enumerable:true,get(){throw new Error('getter must not run');}});
  for(const bad of [undefined,null,{},[],{kind:'unknown'}, {kind:'structured',value:Infinity},{kind:'structured',value:getter},{kind:'structured',value:'x'.repeat(131072)}, {kind:'refusal',reason:'ok',extra:'hosted_tool'}, {kind:'tool-calls',calls:[]},{kind:'tool-calls',calls:[{id:'one',name:'tool',arguments:'{}',type:'web_search'}]},{kind:'tool-calls',calls:[{id:'one',name:'tool',arguments:'[]'}]},{kind:'tool-calls',calls:[{id:'one',name:'tool',arguments:'{}'},{id:'one',name:'tool',arguments:'{}'}]}])assert.throws(()=>persistedResult(bad));
});
async function verifyWire(store:Store){
  const runner=new TurnRunner(store),api=createApi({store,runner,pollMs:1});
  api.listen(0,'127.0.0.1');await once(api,'listening');const address=api.address();assert(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
  try{
    for(const result of [...variants,undefined]){
      const {id:sessionId}=await store.createSession();const {turn}=await store.createTurn(sessionId,'synthetic typed fixture','same-command');await store.claimTurn(turn.id);
      await store.mapRoutingEvent(turn.id,completed(turn.id,result));
      const snapshot=await(await fetch(base+'/api/sessions/'+sessionId)).json() as {turns:Record<string,unknown>[]};
      assert.deepEqual(snapshot.turns[0]!.result,result);assert.equal(Object.hasOwn(snapshot.turns[0]!,'result'),result!==undefined);
      const frames=await(await fetch(base+'/api/turns/'+turn.id+'/events')).text();const frame=JSON.parse(frames.split('\n').find(line=>line.startsWith('data: '))!.slice(6));
      assert.deepEqual(frame.result,result);assert.equal(Object.hasOwn(frame,'result'),result!==undefined);assert.equal(frame.status,'completed');
      const retry=await store.createTurn(sessionId,'synthetic typed fixture','same-command');assert.equal(retry.turn.id,turn.id);assert.equal(retry.created,false);assert.deepEqual(retry.turn.result,result);
      await assert.rejects(store.createTurn(sessionId,'changed','same-command'),{status:409});
      assert.equal(await store.mapRoutingEvent(turn.id,completed(turn.id,variants[0])),false);
      assert.equal((await store.getEvents(turn.id,0)).length,1);
      assert.deepEqual(await(await fetch(base+'/api/turns/'+turn.id+'/events?after=1')).text(),'retry: 1000\n\n');
    }
    const {id:sid}=await store.createSession();const {turn}=await store.createTurn(sid,'invalid','invalid');await store.claimTurn(turn.id);
    await assert.rejects(store.mapRoutingEvent(turn.id,completed(turn.id,{kind:'structured',value:()=>0} as unknown as ProviderResult)));
    assert.equal((await store.getTurn(turn.id)).status,'running');assert.equal(await store.latestEventId(turn.id),0);
  }finally{await runner.shutdown();api.closeAllConnections();await new Promise<void>(resolve=>api.close(()=>resolve()));}
}
test('memory/HTTP preserves all final variants, v1 shape and zero-event exact replay',async()=>verifyWire(new MemoryStore()));
async function verifyRoutedRunner(store:Store){
  const schema:OutputSchema={type:'object',properties:{ready:{type:'boolean'},count:{type:'integer'}},required:['ready','count'],additionalProperties:false};
  const toolSchema:OutputSchema={type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false};
  const profile:BackendProfile={protocol:'mock',deployment:'synthetic-typed-v1',models:[MOCK_CATALOG[0]!.model],capabilities:['text','json','json-schema','function-calling'],toolCalling:{strictSchemas:true,choices:['auto','none','required','named']},limits:{maxInputChars:10000,maxOutputTokens:1024,maxImages:0,maxImageBytes:0,maxTools:1,maxSchemaBytes:4096}};
  const route={...MOCK_CATALOG[0]!,backend:profile,capabilities:profile.capabilities};let calls=0;
  const runner=new TurnRunner(store,{routedRun:(turn,signal,journal)=>{
    const result=variants[Number(turn.message)]!;
    const input:TurnInput={turnId:turn.id,messages:[{role:'user',content:'Synthetic host-configured case '+turn.message,dataClass:'synthetic'}],...(result.kind==='tool-calls'?{tools:[{name:'synthetic_update',parameters:toolSchema}]}:{responseSchema:{name:'answer',schema}})};
    return runRoutedTurn({input,catalog:[route],policy:LOCAL_POLICY,journal,signal,adapters:[{id:'mock',profile,async *stream(){calls++;if(result.kind==='structured')yield{type:'text-delta',text:JSON.stringify(result.value)};yield{type:'finish',result};}}]});
  }});
  const api=createApi({store,runner,pollMs:1});api.listen(0,'127.0.0.1');await once(api,'listening');const address=api.address();assert(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
  const post=async(path:string,body:unknown)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert(r.ok);return r.json() as Promise<{id:string}>;};
  try{
    for(let i=0;i<variants.length;i++){
      const session=await post('/api/sessions',{}),path='/api/sessions/'+session.id+'/turns',body={message:String(i),requestId:'typed-router'};
      const turn=await post(path,body);const events=await(await fetch(base+'/api/turns/'+turn.id+'/events')).text();assert.match(events,/event: completed/);
      assert.deepEqual((await store.getTurn(turn.id)).result,variants[i]);
      const checkpoint=await store.routingJournal.read(turn.id);assert.deepEqual((checkpoint?.events.at(-1) as {result?:unknown}).result,variants[i]);
      const before=calls;assert.deepEqual(await post(path,body),turn);await(await fetch(base+'/api/turns/'+turn.id+'/events')).text();assert.equal(calls,before);
      assert.equal((await store.getEvents(turn.id,0)).filter(e=>e.event==='completed').length,1);
    }
    assert.equal(calls,3);
  }finally{await runner.shutdown();api.closeAllConnections();await new Promise<void>(resolve=>api.close(()=>resolve()));}
}
test('HTTP host seam routes, validates, journals and persists typed results without replay calls',async()=>verifyRoutedRunner(new MemoryStore()));
test('Postgres/HTTP persists typed result, terminal event and sequence atomically across reopen', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const connectionString=localDatabaseUrl(process.env.TEST_DATABASE_URL),admin=new pg.Pool({connectionString});
  const schema='test_typed_'+randomUUID().replaceAll('-','');await admin.query(`CREATE SCHEMA ${schema}`);
  const config={connectionString,options:`-c search_path=${schema}`};let store=new PostgresStore(config);
  try{
    await migrate(store.pool);await migrate(store.pool);await verifyWire(store);await verifyRoutedRunner(store);
    const session=await store.createSession(),{turn}=await store.createTurn(session.id,'restart','restart');await store.claimTurn(turn.id);await store.mapRoutingEvent(turn.id,completed(turn.id,variants[2]));
    await store.close();store=new PostgresStore(config);await store.recover();
    assert.deepEqual((await store.getTurn(turn.id)).result,variants[2]);assert.deepEqual((await store.getEvents(turn.id,0))[0]!.data.result,variants[2]);
    assert.equal((await store.createTurn(session.id,'restart','restart')).created,false);
    const row=(await store.pool.query('SELECT status,routed_result,routing_sequence FROM turns WHERE id=$1',[turn.id])).rows[0];
    assert.deepEqual(row,{status:'completed',routed_result:variants[2],routing_sequence:1});
    await assert.rejects(store.pool.query('UPDATE turns SET routed_result=$2 WHERE id=$1',[turn.id,{}]),{code:'23514'});
  }finally{await store.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
