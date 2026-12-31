import {test} from 'node:test';
import assert from 'node:assert/strict';
import {attributes, BOUNDS, projectTraces, projectMetrics} from '../projection.mjs';
import {createFixtureTelemetry} from '../hook.mjs';
const canary = 'SYNTHETIC_PROMPT_TOOL_CONTENT_MUST_NOT_EXPORT';
const time = String(BigInt(Date.now()) * 1000000n);
const span = () => ({traceId:'1'.repeat(32),spanId:'2'.repeat(16),startTimeUnixNano:time,endTimeUnixNano:time,attributes:attributes('fixture_read','succeeded')});
const trace = s => ({resourceSpans:[{scopeSpans:[{spans:[s]}]}]});
const metrics = () => ({resourceMetrics:[{scopeMetrics:[{metrics:[{name:'isnt.fixture.events',sum:{aggregationTemporality:2,isMonotonic:true,dataPoints:[{attributes:attributes('fixture_read','succeeded'),startTimeUnixNano:time,timeUnixNano:time,asDouble:1}]}}]}]}]});
test('reconstruct trace fields including schema/scope/events/links/status, not just attributes', () => {
  const input=trace({...span(), name:canary, traceState:canary, status:{message:canary},events:[{name:canary}],links:[{attributes:[{key:'input',value:{stringValue:canary}}]}]});
  input.resourceSpans[0].resource={attributes:[{key:'service.name',value:{stringValue:canary}}]};
  input.resourceSpans[0].schemaUrl=canary;
  input.resourceSpans[0].scopeSpans[0].scope={name:canary,attributes:[{key:'prompt',value:{stringValue:canary}}]};
  input.resourceSpans[0].scopeSpans[0].schemaUrl=canary;
  input.resourceSpans[0].scopeSpans[0].spans[0].attributes.push({key:'tool.result',value:{stringValue:canary}});
  const result=projectTraces(input);
  assert(!JSON.stringify(result).includes(canary));
  assert.equal(result.resourceSpans[0].scopeSpans[0].spans[0].name,'isnt.fixture.fixture_read');
});
test('metric projection removes IDs, descriptions, units, scope and exemplars', () => {
  const input=metrics(), m=input.resourceMetrics[0].scopeMetrics[0].metrics[0];
  m.description=canary; m.unit=canary; m.sum.dataPoints[0].exemplars=[{filteredAttributes:[{key:'input',value:{stringValue:canary}}]}];
  m.sum.dataPoints[0].attributes.push({key:'session.id',value:{stringValue:canary}});
  assert(!JSON.stringify(projectMetrics(input)).includes(canary));
});
test('bounded catalog rejects dynamic operation/outcome and duplicate enum keys', () => {
  for(const key of ['isnt.operation','isnt.outcome']) {const s=span();s.attributes.find(a=>a.key===key).value.stringValue=canary;assert.throws(()=>projectTraces(trace(s)));}
  const s=span();s.attributes.push(s.attributes[0]);assert.throws(()=>projectTraces(trace(s)));
});
test('invalid metric shape, temporality, numbers and names are rejected', () => {
  for(const change of [m=>m.name=canary,m=>m.sum.dataPoints[0].asDouble=-1,m=>m.sum.dataPoints[0].asDouble=NaN,m=>m.sum.aggregationTemporality=1]) {const p=metrics();change(p.resourceMetrics[0].scopeMetrics[0].metrics[0]);assert.throws(()=>projectMetrics(p));}
});
test('histogram requires fixed buckets and consistent positive count', () => {
  const p=metrics(), list=p.resourceMetrics[0].scopeMetrics[0].metrics;
  const base=list[0].sum.dataPoints[0];
  list[0]={name:'isnt.fixture.duration',histogram:{aggregationTemporality:2,dataPoints:[{...base,count:1,sum:.002,explicitBounds:[...BOUNDS],bucketCounts:[0,1,0,0,0,0,0,0,0,0,0]}]}};
  assert.equal(projectMetrics(p).resourceMetrics[0].scopeMetrics[0].metrics[0].unit,'s');
  list[0].histogram.dataPoints[0].count=2;assert.throws(()=>projectMetrics(p));
});
test('trace IDs, duration, bounds and cardinality are validated', () => {
  for(const change of [s=>s.traceId='bad',s=>s.spanId='0'.repeat(16),s=>s.endTimeUnixNano='1',s=>s.attributes=Array(33).fill(s.attributes[0])]) {const s=span();change(s);assert.throws(()=>projectTraces(trace(s)));}
  const p=trace(span());p.resourceSpans[0].scopeSpans[0].spans=Array(65).fill(span());assert.throws(()=>projectTraces(p));
});
test('default no-op performs no fetch and end is idempotent', async () => {
  const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw new Error('unexpected');};
  try{const t=createFixtureTelemetry(),s=t.start({operation:'fixture_read'});assert.equal(s.end(),true);assert.equal(s.end(),false);assert.equal((await t.flush()).exported,0);assert.equal(calls,0);}finally{globalThis.fetch=original;}
});
test('export outage is visible and never retries a caller action', async () => {
  const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw new Error('synthetic outage');};
  try{const t=createFixtureTelemetry({enabled:true});let effects=0;const s=t.start({operation:'fixture_write'});effects++;s.end();const r=await t.flush();assert.deepEqual(r,{exported:0,dropped:1,failedExports:1});await t.flush();assert.equal(calls,1);assert.equal(effects,1);}finally{globalThis.fetch=original;}
});
test('hook has bounded buffering and rejects remote destinations', async () => {
  assert.throws(()=>createFixtureTelemetry({endpoint:'https://example.com'}));
  const t=createFixtureTelemetry({enabled:true});for(let n=0;n<66;n++)t.start({operation:'fixture_read'}).end();
  const original=globalThis.fetch;globalThis.fetch=async()=>({ok:true});
  try{const r=await t.flush();assert.equal(r.exported,64);assert.equal(r.dropped,2);}finally{globalThis.fetch=original;}
});
