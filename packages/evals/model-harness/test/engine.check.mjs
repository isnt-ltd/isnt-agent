import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { ROOT,HARNESS_ROOT,loadFixtures,json,promptfooDirectory } from '../core.mjs';
import { execute,loadPromptfoo,providerOptions,messagesFor } from '../engine.mjs';
if(process.env.ISNT_ENGINE_TEST_CHILD!=='1'){
  const cache=resolve(HARNESS_ROOT,'.cache/engine-tests');await mkdir(cache,{recursive:true,mode:0o700});
  const child=spawnSync(process.execPath,['--permission','--allow-fs-read='+ROOT,'--allow-fs-read='+resolve(promptfooDirectory(),'../..'),'--allow-fs-write='+cache,fileURLToPath(import.meta.url)],{
    cwd:HARNESS_ROOT,encoding:'utf8',timeout:60000,env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',ISNT_ENGINE_TEST_CHILD:'1',ISNT_PROMPTFOO_ROOT:promptfooDirectory(),PROMPTFOO_CONFIG_DIR:cache,PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_TEMPLATING:'1',PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS:'1',LOG_LEVEL:'error'}});
  process.stdout.write(child.stdout??'');if(child.status!==0)process.stderr.write(child.stderr??'');process.exit(child.status??1);
}
assert.equal(process.permission.has('net'),false);
const suitePath=resolve(HARNESS_ROOT,'fixtures/smoke/suite.json'),lockPath=resolve(HARNESS_ROOT,'fixtures/smoke/1.0.0.lock.json');
const fixtures=await loadFixtures(suitePath,lockPath),config=await json(resolve(HARNESS_ROOT,'configs/replay.json')),replay=await json(resolve(HARNESS_ROOT,'fixtures/smoke/replay.json'));
const pf=await loadPromptfoo();
test('existing Promptfoo evaluates all replay rows and deterministic/model-graded contracts offline',async()=>{
  const report=await execute({fixtures,config,mode:'replay',replay,runId:'engine-replay',engine:pf});assert.equal(report.summary.passed,true);assert.equal(report.summary.modelQualityVerified,false);assert.equal(report.rows.length,8);assert.equal(report.summary.checks.denominator,14);
  assert(report.rows.every(r=>r.requests.length>0));assert(!JSON.stringify(report).includes('data:image/png'));assert(report.rows.every(r=>!Object.hasOwn(r,'output')));
});
test('a missing recorded output fails the required row without shrinking the denominator',async()=>{
  const bad=structuredClone(replay);delete bad.targets.candidate['solid-color'];
  const report=await execute({fixtures,config,mode:'replay',replay:bad,runId:'missing-recording',engine:pf});assert.equal(report.summary.passed,false);assert.equal(report.summary.cases.denominator,8);assert.equal(report.rows.find(r=>r.key==='candidate/solid-color/0').status,'error');
});
test('malformed judge output is an error, not a semantic pass',async()=>{
  const bad=structuredClone(replay);bad.judges['grounded-text']={score:'yes',pass:true};
  const report=await execute({fixtures,config,mode:'replay',replay:bad,runId:'bad-judge',engine:pf});assert.equal(report.summary.passed,false);assert(report.rows.filter(r=>r.caseId==='grounded-text').every(r=>r.checks.find(c=>c.id==='grounding').status==='error'));
});
test('wrong target answers fail even when the judge recording says pass',async()=>{
  const bad=structuredClone(replay);bad.targets.candidate['solid-color']='blue';
  const report=await execute({fixtures,config,mode:'replay',replay:bad,runId:'wrong-answer',engine:pf});assert.equal(report.summary.passed,false);assert.equal(report.rows.find(r=>r.key==='candidate/solid-color/0').checks.find(c=>c.id==='color-label').pass,false);
});
test('installed OpenAI provider serializes real Responses image input and disables retries/storage without making a request',async()=>{
  const c=await json(resolve(HARNESS_ROOT,'configs/openai-live.json')),provider=await pf.loadApiProvider(c.targets[0].providerId,{options:providerOptions(c.targets[0])});
  const {body}=await provider.getOpenAiBody(await messagesFor(fixtures.suite.cases[3],suitePath),{vars:{}});
  assert.equal(provider.config.maxRetries,0);assert.equal(body.store,false);assert.equal(body.max_output_tokens,512);assert(body.input.some(m=>m.content.some(p=>p.type==='input_image')));await provider.cleanup?.();
});
test('injected transports verify live orchestration and multimodal judge routing without claiming real model quality',async()=>{
  const c=await json(resolve(HARNESS_ROOT,'configs/openai-live.json')),seen=[];
  const factory=async p=>({callApi:async(prompt,context,options)=>{
    assert.deepEqual(context.vars,{});assert(options.abortSignal);const messages=JSON.parse(prompt),input=messages[1].content[0].text;seen.push({alias:p.alias,messages});
    const caseId=p.alias==='judge'?fixtures.suite.cases.find(c=>c.input.text===JSON.parse(input).task).id:fixtures.suite.cases.find(c=>c.input.text===input).id;
    const output=p.alias==='judge'?JSON.stringify(replay.judges[caseId]):replay.targets.candidate[caseId];
    return {output,metadata:{model:'test-'+p.alias},tokenUsage:{prompt:10,completion:5},cost:0.0001};
  }});
  const report=await execute({fixtures,config:c,mode:'live',runId:'injected',engine:pf,providerFactory:factory});assert.equal(report.summary.passed,true);assert.equal(report.summary.modelQualityVerified,false);assert.equal(seen.length,12);
  assert(seen.filter(x=>x.alias==='judge').some(x=>x.messages[1].content.some(p=>p.type==='input_image')));
});
test('unknown live cost halts later provider work and cannot qualify',async()=>{
  const c=await json(resolve(HARNESS_ROOT,'configs/openai-live.json'));let calls=0;
  const report=await execute({fixtures,config:c,mode:'live',runId:'unknown-cost',engine:pf,providerFactory:async()=>({callApi:async()=>{calls++;return {output:'ready',metadata:{model:'test'},tokenUsage:{prompt:10,completion:5}};}})});
  assert.equal(calls,1);assert.equal(report.summary.passed,false);assert.equal(report.summary.usage.costCoverage.numerator,0);assert(report.rows.every(r=>r.status==='error'));
});
test('installed native OpenAI transport makes no implicit retry on a synthetic 500',async()=>{
  const previous=globalThis.fetch;let attempts=0;
  globalThis.fetch=async(url)=>{assert.equal(String(url),'https://api.openai.com/v1/responses');attempts++;return new Response(JSON.stringify({error:{message:'SYNTHETIC_TRANSPORT_FAILURE'}}),{status:500,headers:{'content-type':'application/json'}});};
  const c=await json(resolve(HARNESS_ROOT,'configs/openai-live.json'));
  const provider=await pf.loadApiProvider(c.targets[0].providerId,{options:providerOptions(c.targets[0]),env:{OPENAI_API_KEY:'synthetic-test-key-not-a-secret'}});
  try{const response=await provider.callApi(await messagesFor(fixtures.suite.cases[0],suitePath),{vars:{},bustCache:true});assert(response.error);assert.equal(attempts,1);}
  finally{await provider.cleanup?.();globalThis.fetch=previous;}
});
test('raw provider diagnostics and unrecognized payload fields never enter result artifacts',async()=>{
  const c=await json(resolve(HARNESS_ROOT,'configs/openai-live.json'));
  const report=await execute({fixtures,config:c,mode:'live',runId:'redaction',engine:pf,providerFactory:async()=>({callApi:async()=>({error:'SYNTHETIC_PRIVATE_DIAGNOSTIC',raw:{private:'SYNTHETIC_PRIVATE_DIAGNOSTIC'}})})});
  assert.equal(report.summary.passed,false);assert(!JSON.stringify(report).includes('SYNTHETIC_PRIVATE_DIAGNOSTIC'));
});
test('published fixture and config editor schemas accept examples and reject unknown fields',async()=>{
  for(const [schemaPath,value] of [['fixture.schema.json',fixtures.suite],['config.schema.json',await json(resolve(HARNESS_ROOT,'configs/openai-live.json'))]]){
    const schema=await json(resolve(HARNESS_ROOT,schemaPath));
    const check=output=>pf.assertions.runAssertion({assertion:{type:'is-json',value:schema},test:{vars:{}},providerResponse:{output:JSON.stringify(output)}});
    assert.equal((await check(value)).pass,true);assert.equal((await check({...value,unknown:'refused'})).pass,false);
  }
});
