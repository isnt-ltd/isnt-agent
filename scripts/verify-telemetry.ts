import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
const output=execFileSync('docker',['compose','logs','--no-log-prefix','--no-color','server'],{encoding:'utf8',maxBuffer:10_000_000});
const traces=output.split('\n').flatMap(line=>{try{const entry=JSON.parse(line);return entry.event==='trace'?[entry.record]:[];}catch{return[];}});
assert(traces.length>0,'No integrated telemetry records were observed; run the evals first.');
const allowed=new Set(['schemaVersion','recordId','type','sequence','traceId','spanId','parentSpanId','sessionId','runId','kind','startedAtMs','endedAtMs','durationMs','status','errorCode','labels','usage','metrics']);
for(const record of traces){
  for(const key of Object.keys(record))assert(allowed.has(key),`Unexpected telemetry key ${key}`);
  assert(!JSON.stringify(record).includes('Synthetic reconnect stream'),'Input leaked into trace');
}
const metrics=traces.filter(r=>r.type==='span.ended'&&r.kind==='model'&&typeof r.metrics?.eventCount==='number'&&typeof r.metrics?.firstTokenMs==='number');
assert(metrics.length>0,'Measured model event count and first-token time absent.');
await mkdir('.artifacts/integration',{recursive:true});
await writeFile('.artifacts/integration/telemetry.json',JSON.stringify({passed:true,traceRecords:traces.length,measuredModelSpans:metrics.length,checks:['integrated-metadata-schema','measured-first-token-and-event-count','no-input-text'],export:'disabled'},null,2)+'\n');
console.log(`PASS integrated local telemetry: ${traces.length} records, ${metrics.length} model spans with measured event count and first-token time; no vendor transport.`);
