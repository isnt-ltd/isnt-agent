import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HARNESS_ROOT,json,hash,invariant,loadFixtures,preflight,scoringIdentity } from './core.mjs';
import { validateResult } from './results.mjs';
const {values}=parseArgs({options:{baseline:{type:'string'}}});
try{
  invariant(values.baseline,'ci_requires_approved_baseline_reference');const reference=await json(resolve(values.baseline));invariant(reference.kind==='approved-eval-baseline','baseline_reference_required');
  const source=await readFile(reference.reportPath,'utf8');invariant(hash(source)===reference.reportSha256,'baseline_hash_changed');const baseline=validateResult(JSON.parse(source));
  const fixtures=await loadFixtures(resolve(HARNESS_ROOT,'fixtures/smoke/suite.json'),resolve(HARNESS_ROOT,'fixtures/smoke/1.0.0.lock.json')),config=await json(resolve(HARNESS_ROOT,'configs/openai-live.json'));preflight(fixtures,config,{live:true});
  invariant(baseline.mode==='live'&&baseline.suiteHash===fixtures.lock.suiteHash&&baseline.scoringHash===scoringIdentity(fixtures,config),'ci_baseline_incompatible');
  const scorerHash=hash(await Promise.all(['core.mjs','engine.mjs','results.mjs'].map(async p=>hash(await readFile(resolve(HARNESS_ROOT,p))))));
  invariant(baseline.scorerSourceHash===scorerHash,'ci_baseline_grader_changed');
  const run=spawnSync(process.execPath,[resolve(HARNESS_ROOT,'cli.mjs'),'run','--config',resolve(HARNESS_ROOT,'configs/openai-live.json'),'--live'],{encoding:'utf8',timeout:config.limits.maxRunMs+30000});
  if(run.stdout)process.stdout.write(run.stdout);invariant(run.status===0,'ci_model_run_failed');const result=JSON.parse(run.stdout.trim());
  const compare=spawnSync(process.execPath,[resolve(HARNESS_ROOT,'cli.mjs'),'compare','--baseline',resolve(values.baseline),'--candidate',resolve(result.runDir,'report.json'),'--out',resolve(result.runDir,'regression.json')],{encoding:'utf8',timeout:15000});
  if(compare.stdout)process.stdout.write(compare.stdout);invariant(compare.status===0,'ci_regression_failed');
}catch{console.error(JSON.stringify({passed:false,errorCode:'ci_baseline_or_model_gate_failed'}));process.exitCode=1;}
