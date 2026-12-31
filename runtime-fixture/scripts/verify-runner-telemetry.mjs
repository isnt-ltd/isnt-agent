import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
const root=fileURLToPath(new URL('../../',import.meta.url)),folder=resolve(root,'.artifacts/runtime-fixture');await mkdir(folder,{recursive:true});
const base=['compose','-f',resolve(root,'compose.runtime.yaml')],override=['-f',resolve(root,'runtime-fixture/compose.telemetry.yaml')];
const docker=(args,enabled='false')=>execFileSync('docker',args,{cwd:root,encoding:'utf8',timeout:60_000,env:{...process.env,RUNTIME_TELEMETRY_ENABLED:enabled,RUNTIME_WORKFLOW_REVISION:'v2'}});
const diagnostics=()=>JSON.parse(docker([...base,'--profile','runtime','exec','-T','worker','cat','/tmp/isnt-runtime-telemetry.json']));
async function read(url) {const response=await fetch(url,{signal:AbortSignal.timeout(3000)});assert(response.ok);return response.json();}
async function wait(fn,label) {let last;for(let i=0;i<150;i++){try{const value=await fn();if(value)return value;}catch(e){last=e;}await pause(250);}throw last??new Error('timeout '+label);}
const api='http://127.0.0.1:8091',dest='http://127.0.0.1:8092',prom='http://127.0.0.1:24390',tempo='http://127.0.0.1:24320';
const canary='SYNTHETIC_RUNNER_CONTENT_CANARY';
async function action() {
  const command={version:1,type:'run.synthetic-update',requestId:randomUUID(),recordId:'record-001',value:canary+' '+randomUUID(),safety:'idempotent',scenario:'normal'};
  const send=(path,body,who)=>fetch(api+path,{method:'POST',headers:{'content-type':'application/json','x-fixture-identity':who},body:JSON.stringify(body)});
  const admitted=await send('/runs',command,'runner-a');assert.equal(admitted.status,202);const run=await admitted.json();
  const snapshot=()=>fetch(`${api}/runs/${run.id}`,{headers:{'x-fixture-identity':'runner-a'}}).then(r=>r.json());
  const pending=await wait(async()=>{const s=await snapshot();return s.status==='awaiting_review'?s:false;},'review');
  const approved=await send(`/runs/${run.id}/review`,{version:1,type:'review.decide',requestId:randomUUID(),proposalDigest:pending.proposalDigest,decision:'approve'},'reviewer-a');assert.equal(approved.status,202);
  const result=await wait(async()=>{const s=await snapshot();assert.notEqual(s.status,'failed');return s.status==='succeeded'?s:false;},'business result');
  assert.equal(result.result.receipt.value,command.value);
  const counts=await read(`${dest}/stats/tenant-a/${run.operationId}`);assert.deepEqual(counts,{effects:1,dispatches:1});return {runId:run.id,counts};
}
const metric=async name=>{const data=await read(`${prom}/api/v1/query?query=${encodeURIComponent(name)}`);assert.equal(data.data.result.length,1);return Number(data.data.result[0].value[1]);};
const checks=[];
try {
  assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
  docker([...base,'--profile','runtime','up','-d','--no-deps','--force-recreate','worker']);
  assert.equal(docker([...base,'--profile','runtime','exec','-T','worker','printenv','RUNTIME_TELEMETRY_ENABLED']).trim(),'false');
  // Enable the emitter without attaching the telemetry network: sink DNS is unavailable.
  docker([...base,'--profile','runtime','up','-d','--no-deps','--force-recreate','worker'],'true');
  await wait(()=>diagnostics().ready,'exporter ready');const unavailable=await action();
  await wait(()=>diagnostics().failedExports>0,'failed optional export');
  checks.push({id:'unreachable-sink-does-not-fail-or-repeat-real-action',passed:true,...unavailable,failedExports:diagnostics().failedExports});
  // Explicitly opt into only the observability network; no observability service is restarted.
  docker([...base,...override,'--profile','runtime','up','-d','--no-deps','--force-recreate','worker']);
  await wait(()=>diagnostics().ready,'attached exporter ready');const real=await action();
  const observed=await wait(()=>{const d=diagnostics();return d.exported>=2&&d.recent.length===2?d:false;},'real exported spans');
  const traces=[];
  for(const span of observed.recent) {
    const trace=await wait(async()=>{const t=await read(`${tempo}/api/traces/${span.traceId}`);return t.batches?.length?t:false;},'Tempo trace');
    const spans=trace.batches.flatMap(b=>b.scopeSpans.flatMap(s=>s.spans));
    assert(spans.some(s=>s.name===`isnt.fixture.${span.operation}`));
    assert(spans.every(s=>BigInt(s.endTimeUnixNano)>BigInt(s.startTimeUnixNano)));
    assert(!JSON.stringify(trace).includes(canary));assert(!JSON.stringify(trace).includes(real.runId));
    traces.push({operation:span.operation,traceId:span.traceId,spanCount:spans.length});
  }
  const values={};
  await wait(async()=>{
    for(const operation of ['fixture_read','fixture_write'])values[operation]=await metric(`sum(isnt_fixture_events_total{isnt_operation="${operation}",isnt_outcome="succeeded"})`);
    return values.fixture_read===1&&values.fixture_write===1;
  },'runner counters');
  const histogramCount=await metric('sum(isnt_fixture_duration_seconds_count)');assert.equal(histogramCount,2);
  const series=(await read(`${prom}/api/v1/query?query=isnt_fixture_events_total`)).data.result;
  assert(!JSON.stringify(series).includes(canary));assert(!JSON.stringify(series).includes(real.runId));
  for(const s of series)assert(!Object.keys(s.metric).some(key=>/tenant|session|run_id|trace_id|prompt|tool_output/.test(key)));
  checks.push({id:'actual-temporal-activities-in-tempo-and-prometheus',passed:true,...real,traces,counters:values,histogramCount,canaryExcluded:true});
  assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
  await writeFile(resolve(folder,'runner-telemetry.json'),JSON.stringify({passed:true,mode:'actual-temporal-activity-otlp',runnerInstrumentation:true,defaultEnabled:false,providerCalls:0,createdAt:new Date().toISOString(),checks,limits:['Metadata-only read/write Activity attempt instrumentation; no workflow SLO denominators','Two independent traces, not a complete cross-restart workflow trace','No durable exporter queue/retention/alerting or production OTel SDK qualification']},null,2)+'\n');
  console.log(JSON.stringify({passed:true,runnerTelemetryChecks:checks.length}));
}catch(error){await writeFile(resolve(folder,'runner-telemetry.json'),JSON.stringify({passed:false,checks,error:'runner_telemetry_failed',createdAt:new Date().toISOString()},null,2)+'\n');console.error(error);process.exitCode=1;}
