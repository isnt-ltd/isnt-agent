import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, cp, rm, symlink, stat, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HARNESS_ROOT, validateSuite,validateConfig,fixtureLock,loadFixtures,preflight,media,privateJson,hash,ENGINE_VERSION,GRADER_VERSION } from '../core.mjs';
import { Budget, judgeVerdict, messagesFor, providerOptions } from '../engine.mjs';
import { schedule,validateResult,summarize,compareResults,junit } from '../results.mjs';
const suitePath=resolve(HARNESS_ROOT,'fixtures/smoke/suite.json'),lockPath=resolve(HARNESS_ROOT,'fixtures/smoke/1.0.0.lock.json');
const suite=JSON.parse(await readFile(suitePath)),config=JSON.parse(await readFile(resolve(HARNESS_ROOT,'configs/replay.json')));
const clone=x=>structuredClone(x), policy=config.gate;
function report(){const rows=schedule(suite,config);for(const row of rows){row.status='pass';row.outputHash=hash('synthetic output');row.checks=row.expectedChecks.map(id=>({id,type:'equals',status:'pass',pass:true,score:1,reasonCode:'ok'}));}
 return {schemaVersion:1,complete:true,mode:'replay',transport:'promptfoo-provider',runId:'synthetic-test',engine:ENGINE_VERSION,graderVersion:GRADER_VERSION,suiteHash:hash('suite'),configHash:hash(config),scoringHash:hash('scoring'),scorerSourceHash:hash('source'),judgeModels:['recorded-judge'],gatePolicy:policy,manifest:{rows:schedule(suite,config)},rows};}
async function scratch(fn){await mkdir(resolve(HARNESS_ROOT,'.artifacts'),{recursive:true,mode:0o700});const directory=await mkdtemp(resolve(HARNESS_ROOT,'.artifacts/unit-'));try{return await fn(directory);}finally{await rm(directory,{recursive:true,force:true});}}
test('strict synthetic suite and complete schedule are accepted',()=>{validateSuite(suite);validateConfig(config);assert.equal(schedule(suite,config).length,8);assert.equal(preflight({suite},config).maxLogicalCalls,12);});
test('fixture release verifies text and media hashes',async()=>{const f=await loadFixtures(suitePath,lockPath);assert.equal(f.lock.cases.length,4);assert.equal(f.lock.cases.at(-1).assets[0].bytes,80);});
for(const [name,change] of [
 ['duplicate case',s=>s.cases.push(clone(s.cases[0]))],['arbitrary executable assertion',s=>s.cases[0].assertions[0].type='javascript'],
 ['unknown fields',s=>s.cases[0].unexpected='value'],['duplicate rubric id',s=>s.cases[2].rubric.id=s.cases[2].assertions[0].id],
 ['missing image',s=>s.cases[3].input.images=[]],['remote image URL',s=>s.cases[3].input.images[0].path='https://example.invalid/image.png'],
 ['path traversal',s=>s.cases[3].input.images[0].path='../image.png'],['prototype traversal',s=>s.cases[1].assertions[1].value.path=['__proto__']],
 ['disabled rubric',s=>s.cases[2].rubric=false],['null rubric',s=>s.cases[2].rubric=null],['null tags',s=>s.cases[0].tags=null],
])test('fixture rejects '+name,()=>{const value=clone(suite);change(value);assert.throws(()=>validateSuite(value));});
test('editing locked fixture text fails verification',async()=>scratch(async d=>{await cp(resolve(HARNESS_ROOT,'fixtures/smoke'),d,{recursive:true});const s=clone(suite);s.cases[0].input.text+=' changed';await writeFile(resolve(d,'suite.json'),JSON.stringify(s));await assert.rejects(loadFixtures(resolve(d,'suite.json'),resolve(d,'1.0.0.lock.json')),/fixture_lock_mismatch/);}));
test('editing locked image bytes fails verification',async()=>scratch(async d=>{await cp(resolve(HARNESS_ROOT,'fixtures/smoke'),d,{recursive:true});const bytes=await readFile(resolve(d,'red.png'));bytes[bytes.length-1]^=1;await writeFile(resolve(d,'red.png'),bytes);await assert.rejects(loadFixtures(resolve(d,'suite.json'),resolve(d,'1.0.0.lock.json')));}));
test('image symlinks are refused',async()=>scratch(async d=>{await symlink(resolve(HARNESS_ROOT,'fixtures/smoke/red.png'),resolve(d,'link.png'));await assert.rejects(media(resolve(d,'suite.json'),{path:'link.png',mime:'image/png'}),/symlink/);}));
test('MIME signature mismatch fails',async()=>{await assert.rejects(media(suitePath,{path:'red.png',mime:'image/jpeg'}),/signature/);});
test('target and judge both receive image bytes with text, without references leaking to target',async()=>{const c=suite.cases[3];const target=JSON.parse(await messagesFor(c,suitePath)),judge=JSON.parse(await messagesFor(c,suitePath,{judgeOutput:'red'}));assert.equal(target[1].content[1].type,'input_image');assert.match(target[1].content[1].image_url,/^data:image\/png;base64,/);assert(!JSON.stringify(target).includes(c.reference));assert(JSON.stringify(judge).includes(c.reference));});
test('media changed after preflight is refused at dispatch',async()=>{await assert.rejects(messagesFor(suite.cases[3],suitePath,{expectedAssets:[{path:'red.png',sha256:'0'.repeat(64)}]}),/media_changed/);});
test('JSON configuration cannot hold API keys or custom endpoints',()=>{for(const field of ['apiKey','apiBaseUrl','passthrough']){const c=clone(config);c.targets[0][field]='private-value';assert.throws(()=>validateConfig(c));}});
test('explicit distinct judge and vision capabilities are required',()=>{const c=clone(config);c.judge=null;assert.throws(()=>preflight({suite},c),/judge_required/);const noVision=clone(config);noVision.judge.capabilities=['text'];assert.throws(()=>preflight({suite},noVision),/image_capability/);});
test('false cannot silently disable the judge configuration',()=>{const c=clone(config);c.judge=false;assert.throws(()=>validateConfig(c),/invalid_judge/);});
test('protected cases require provider approval and an explicit live flag',()=>{const s=clone(suite);s.cases[0].classification='protected';s.cases[0].protection={approvalReference:'review-1',allowedTargetAliases:['candidate','alternative']};const c=clone(config);for(const p of [...c.targets,c.judge])p.providerId=p.providerId.replace('synthetic-','gpt-test-');assert.throws(()=>preflight({suite:s},c,{live:true}),/protected_live/);assert.doesNotThrow(()=>preflight({suite:s},c,{live:true,allowProtected:true}));});
test('insufficient call budget fails before any provider',()=>{const c=clone(config);c.limits.maxCalls=11;assert.throws(()=>preflight({suite},c),/call_budget/);});
test('replay models cannot accidentally be sent to live API',()=>{assert.throws(()=>preflight({suite},config,{live:true}),/recording_config/);});
test('budget enforces call limit and unknown cost stops further live calls',()=>{const b=new Budget({...config.limits,maxCalls:1});b.reserve();assert.throws(()=>b.reserve(),/budget/);const unknown=new Budget(config.limits);unknown.reserve();unknown.record(undefined,{live:true});assert.throws(()=>unknown.reserve(),/budget/);});
test('provider config disables retries and server storage and binds output limit',()=>{const value=providerOptions(config.targets[0]);assert.equal(value.config.maxRetries,0);assert.equal(value.config.store,false);assert.equal(value.config.max_output_tokens,512);});
for(const raw of ['{}','{"score":"1","pass":true,"reasonCode":"supported"}','{"score":1,"pass":false,"reasonCode":"supported"}','```json\n{}\n```','{"score":1,"pass":true,"reasonCode":"supported","extra":1}'])test('invalid judge verdict fails: '+hash(raw).slice(0,8),()=>{assert.throws(()=>judgeVerdict(raw,1));});
test('strict finite judge score is accepted',()=>{assert.equal(judgeVerdict('{"score":1,"pass":true,"reasonCode":"supported"}',1).score,1);});
test('private reports use mode 0600',async()=>scratch(async d=>{const p=resolve(d,'report.json');await privateJson(p,{safe:true});assert.equal((await stat(p)).mode&0o777,0o600);}));
test('valid results recompute all denominators',()=>{const r=report();validateResult(r);assert.deepEqual(summarize(r,policy).cases,{numerator:8,denominator:8});assert.equal(summarize(r,policy).modelQualityVerified,false);});
for(const [name,change] of [
 ['missing row',r=>r.rows.pop()],['duplicate row',r=>r.rows[1]=clone(r.rows[0])],['missing check',r=>r.rows[0].checks=[]],
 ['duplicate manifest row',r=>r.manifest.rows[1]=clone(r.manifest.rows[0])],['incomplete report',r=>r.complete=false],
 ['NaN score',r=>r.rows[0].checks[0].score=NaN],['invalid row success',r=>r.rows[0].checks[0].pass=false],
 ['missing output hash',r=>delete r.rows[0].outputHash],['missing source hash',r=>delete r.scorerSourceHash],
])test('results reject '+name,()=>{const r=report();change(r);assert.throws(()=>validateResult(r));});
test('live success cannot omit usage/request evidence',()=>{const r=report();r.mode='live';assert.throws(()=>validateResult(r),/request/);});
test('paired comparison accepts identical complete results',()=>{assert.equal(compareResults(report(),report(),policy).passed,true);});
test('critical case regression fails despite a forged green summary',()=>{const base=report(),candidate=report();candidate.rows[0].status='fail';Object.assign(candidate.rows[0].checks[0],{pass:false,status:'fail',score:0});candidate.summary={passed:true};const result=compareResults(base,candidate,policy);assert.equal(result.passed,false);assert.equal(result.criticalRegressions.length,1);});
test('candidate cannot silently loosen the approved gate policy',()=>{const candidate=report();candidate.gatePolicy={...policy,minCasePassRate:0};assert.throws(()=>compareResults(report(),candidate,candidate.gatePolicy),/gate_policy/);});
for(const field of ['suiteHash','scoringHash','scorerSourceHash','mode','judgeModels'])test('comparison refuses changed '+field,()=>{const candidate=report();candidate[field]=field==='mode'?'live':field==='judgeModels'?['different-judge']:hash('changed');assert.throws(()=>compareResults(report(),candidate,policy));});
test('JUnit escapes text and reports row failures',()=>{const r=report();r.rows[0].status='fail';Object.assign(r.rows[0].checks[0],{pass:false,status:'fail',score:0,reasonCode:'a<&b'});const value=junit(r);assert.match(value,/failures="1"/);assert(value.includes('a&lt;&amp;b'));});
test('CLI refuses to overwrite a fixture lock',async()=>scratch(async d=>{const path=resolve(d,'lock.json');await privateJson(path,await fixtureLock(suitePath));const before=await readFile(path,'utf8');const result=spawnSync(process.execPath,[resolve(HARNESS_ROOT,'cli.mjs'),'lock','--suite',suitePath,'--out',path],{encoding:'utf8'});assert.equal(result.status,1);assert.equal(await readFile(path,'utf8'),before);}));
