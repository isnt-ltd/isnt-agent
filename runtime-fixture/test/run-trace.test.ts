import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { activities } from '../src/activities';
import { makeInput, type Principal, type WorkflowInput } from '../src/contracts';
import { makeReportInput } from '../src/document-report';
import { runTraceId, validTraceId } from '../src/run-trace';
import type { Store } from '../src/store';
import { runnerTelemetry, type TelemetryMessage } from '../src/telemetry';

const principal:Principal={role:'runner',tenantId:'tenant-a',actorId:'trace-test-owner'};
const startMessages=(messages:TelemetryMessage[])=>messages.filter(message=>message.kind==='start');

test('run trace IDs are stable, distinct, domain-separated and validate UUIDs',()=>{
  const first='4220bf47-0a07-4e0f-8a21-568a201b53df';
  const second='4220bf47-0a07-4e0f-8a21-568a201b53de';
  const trace=runTraceId(first);
  assert(validTraceId(trace));
  assert.equal(trace,runTraceId(first.toUpperCase()));
  assert.notEqual(trace,runTraceId(second));
  assert.notEqual(trace,first.replaceAll('-',''));
  for(const invalid of ['',first+'\n','not-a-run',first.replace('-4e0f-','-2e0f-')])assert.equal(runTraceId(invalid),undefined);
  assert(!validTraceId('0'.repeat(32)));
});

test('scoped destination spans correlate by persisted run, and contain only bounded metadata',async t=>{
  const input=makeInput(principal,{version:1,type:'run.synthetic-update',requestId:randomUUID(),recordId:'record-001',value:'private-test-value',safety:'idempotent',scenario:'normal'});
  const report=makeReportInput(principal,{version:1,type:'run.document-report',requestId:randomUUID(),source:{sourceId:'test',text:'Record: record-001\nObserved value: same'}});
  const receipt={operationId:input.operationId,tenantId:input.tenantId,recordId:'record-001',value:input.command.value,receiptId:1};
  const reconciliationId=randomUUID();
  let retryReadOnly=false;
  const messages:TelemetryMessage[]=[];
  const telemetry=runnerTelemetry(true,message=>messages.push(message));
  t.after(()=>telemetry.stop());
  const methods:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:string,init?:RequestInit)=>{
    const path=new URL(url).pathname;
    methods.push(`${init?.method??'GET'} ${path}`);
    return new Response(JSON.stringify(path.startsWith('/records/')?{recordId:'record-001',value:'same'}:receipt),{status:200});
  });
  const store={
    profile:'scoped',
    async get(_id:string){return {input,status:'admitted',principal};},
    async requireActiveRole(){},
    async transition(){},
    async claimEffect(){return {prior:retryReadOnly?'dispatching':'pending',epoch:1};},
    async finishEffect(_input:WorkflowInput,_epoch:number,result:unknown){return result;},
    async reconciliationInput(id:string){assert.equal(id,reconciliationId);return {cmd:{run_id:input.runId,result:null},input};},
    async finishReconciliation(){},
    async claimReport(id:string,sourceDigest:string){assert.equal(id,report.runId);assert.equal(sourceDigest,report.sourceDigest);return {terminal:false,input:report,epoch:1};},
    async finishReport(){},
  } as unknown as Store;
  const activity=activities(store,'http://127.0.0.1:1',telemetry);
  await activity.prepare(input);
  assert.equal((await activity.write(input)).status,'succeeded');
  retryReadOnly=true;
  assert.equal((await activity.write(input)).status,'succeeded');
  await activity.reconcileReceipt(reconciliationId);
  await activity.documentReport(report.runId,report.sourceDigest);

  const starts=startMessages(messages);
  assert.deepEqual(starts.map(({operation,traceId})=>({operation,traceId})),[
    {operation:'fixture_read',traceId:runTraceId(input.runId)},
    {operation:'fixture_write',traceId:runTraceId(input.runId)},
    {operation:'fixture_read',traceId:runTraceId(input.runId)},
    {operation:'fixture_read',traceId:runTraceId(input.runId)},
    {operation:'fixture_read',traceId:runTraceId(report.runId)},
  ]);
  assert.equal(messages.filter(message=>message.kind==='end').length,5);
  assert.equal(methods.filter(method=>method.startsWith('POST ')).length,1);
  assert.notEqual(runTraceId(reconciliationId),starts[3]?.traceId);
  for(const privateValue of [input.runId,report.runId,reconciliationId,principal.tenantId,principal.actorId,input.command.value,input.operationId]){
    assert(!JSON.stringify(messages).includes(privateValue));
  }
});

test('invalid correlation and unavailable telemetry preserve domain work and errors',async()=>{
  const messages:TelemetryMessage[]=[];
  const malformed=runnerTelemetry(true,message=>messages.push(message));
  assert.equal(await malformed.measure('fixture_read',async()=>7,undefined,'not-a-trace'),7);
  assert.deepEqual(messages,[]);
  malformed.stop();
  const unavailable=runnerTelemetry(true,()=>{throw new Error('injected diagnostic failure');});
  const trace=runTraceId(randomUUID());
  assert.equal(await unavailable.measure('fixture_write',async()=>8,undefined,trace),8);
  const error=new Error('domain failure');
  await assert.rejects(unavailable.measure('fixture_read',async()=>{throw error;},undefined,trace),value=>value===error);
  unavailable.stop();
});
