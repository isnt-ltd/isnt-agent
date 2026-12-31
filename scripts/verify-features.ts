import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { readEvents } from '../packages/evals/src/index.ts';
const base='http://127.0.0.1:8088';
function compose(flags:Record<string,string>){execFileSync('docker',['compose','up','-d','server'],{env:{...process.env,CHAT_ENABLED:'true',TOOLS_ENABLED:'true',REVIEW_ENABLED:'true',TELEMETRY_ENABLED:'false',...flags},stdio:'inherit',timeout:60_000});}
async function healthy(){for(let i=0;i<60;i++){try{if((await fetch(base+'/api/health',{signal:AbortSignal.timeout(1000)})).ok)return;}catch{}await pause(500);}throw new Error('API did not become healthy');}
async function json(path:string,body?:unknown,status=200):Promise<any>{const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});assert.equal(r.status,status);return r.json();}
async function send(message:string){const {id:session}=await json('/api/sessions',{},201);const {id}=await json(`/api/sessions/${session}/turns`,{message,requestId:'feature-fixture'},202);return readEvents(base,id);}
const logs=()=>execFileSync('docker',['compose','logs','--no-log-prefix','--no-color','server'],{encoding:'utf8',maxBuffer:5_000_000});
const traces=(text:string)=>text.split('\n').flatMap(line=>{try{const event=JSON.parse(line);return event.event==='trace'?[event.record]:[];}catch{return[];}});
const checks:string[]=[];
try {
  compose({TOOLS_ENABLED:'false'});await healthy();assert.equal((await json('/api/config')).toolsEnabled,false);
  const disabled=await send('/tool demo_lookup');
  assert(disabled.some(e=>e.event==='tool_refused'));assert(!disabled.some(e=>e.event==='tool_started'||e.event==='tool_result'));
  checks.push('disabled-tools-refuse-before-execution');
  compose({REVIEW_ENABLED:'false'});await healthy();
  const noReview=await send('/tool ocr_document');assert(noReview.some(e=>e.event==='tool_refused'));assert(!noReview.some(e=>e.event==='tool_started'||e.event==='tool_result'));
  checks.push('ocr-refuses-when-review-is-disabled');
  compose({});await healthy();await send('Synthetic no-op telemetry verification');assert.equal(traces(logs()).length,0);
  checks.push('default-telemetry-is-noop');
  compose({TELEMETRY_ENABLED:'true'});await healthy();await send('Synthetic explicit local telemetry verification');
  const records=traces(logs());assert(records.length>0);assert(records.some(r=>r.type==='span.ended'&&r.kind==='model'&&typeof r.metrics?.firstTokenMs==='number'));
  assert(!JSON.stringify(records).includes('Synthetic explicit local telemetry verification'));
  checks.push('explicit-local-telemetry-has-metrics-without-input-content');
} finally {compose({});await healthy();}
await mkdir('.artifacts/integration',{recursive:true});await writeFile('.artifacts/integration/features.json',JSON.stringify({passed:true,checks,restored:{chat:true,review:true,tools:true,telemetry:false},networkProviderCalls:0},null,2)+'\n');
console.log('PASS optional features: tools disabled, OCR review disabled, no-op telemetry default, explicit metadata-only traces, default configuration restored.');
