import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HARNESS_ROOT, ROOT, json, privateJson, hash } from '../core.mjs';
const directory=resolve(HARNESS_ROOT,'.artifacts/verification',randomUUID());
await mkdir(directory,{recursive:true,mode:0o700});
const checks=[];
function command(name,args,expected=0){
  const result=spawnSync(process.execPath,args,{cwd:ROOT,encoding:'utf8',timeout:90000,maxBuffer:4*1024*1024});
  checks.push({name,expectedExit:expected,actualExit:result.status,passed:result.status===expected});
  assert.equal(result.status,expected,name);return result.stdout;
}
const cli=resolve(HARNESS_ROOT,'cli.mjs');
try{
  command('unit-contracts',['--test',resolve(HARNESS_ROOT,'test/unit.check.mjs')]);
  command('installed-engine-network-denied',[resolve(HARNESS_ROOT,'test/engine.check.mjs')]);
  command('frozen-fixture-verification',[cli,'verify']);
  const scaffold=resolve(directory,'new-suite.json'),scaffoldLock=resolve(directory,'new-suite.lock.json');
  command('create-fixture',[cli,'new','--id','local-contract','--kind','text','--out',scaffold]);
  command('lock-new-fixture',[cli,'lock','--suite',scaffold,'--out',scaffoldLock]);
  command('verify-new-fixture',[cli,'verify','--suite',scaffold,'--lock',scaffoldLock]);
  command('refuse-fixture-overwrite',[cli,'new','--id','local-contract','--out',scaffold],1);
  const first=JSON.parse(command('replay-baseline',[cli,'run','--out',resolve(directory,'runs')]));
  const second=JSON.parse(command('replay-candidate',[cli,'run','--out',resolve(directory,'runs')]));
  const baseline=resolve(first.runDir,'report.json'),candidate=resolve(second.runDir,'report.json'),reference=resolve(directory,'baseline-reference.json');
  command('explicit-replay-baseline-reference',[cli,'baseline','--candidate',baseline,'--out',reference]);
  command('refuse-baseline-overwrite',[cli,'baseline','--candidate',baseline,'--out',reference],1);
  const comparison=resolve(directory,'regression-good.json');
  command('matching-results-pass',[cli,'compare','--baseline',reference,'--candidate',candidate,'--out',comparison]);
  const bad=await json(candidate);bad.runId='synthetic-corruption-control';bad.rows[0].status='fail';Object.assign(bad.rows[0].checks[0],{status:'fail',pass:false,score:0});bad.summary.passed=true;
  const badPath=resolve(directory,'known-bad.json');await privateJson(badPath,bad);
  command('known-bad-result-fails-despite-green-summary',[cli,'compare','--baseline',reference,'--candidate',badPath,'--out',resolve(directory,'regression-known-bad.json')],1);
  command('failing-baseline-refused',[cli,'baseline','--candidate',badPath,'--out',resolve(directory,'invalid-reference.json')],1);
  const copiedBaseline=resolve(directory,'baseline-copy.json'),source=await readFile(baseline,'utf8');
  await privateJson(copiedBaseline,{...JSON.parse(source),runId:'modified-after-approval'});
  const tampered=resolve(directory,'tampered-baseline-reference.json');await privateJson(tampered,{...await json(reference),reportPath:copiedBaseline,reportSha256:hash(source)});
  command('changed-baseline-bytes-refused',[cli,'compare','--baseline',tampered,'--candidate',candidate,'--out',resolve(directory,'tamper-comparison.json')],1);
  command('ci-without-explicit-baseline-fails-before-provider',[resolve(HARNESS_ROOT,'ci.mjs')],1);
  const output={schemaVersion:1,complete:true,passed:true,providerCalls:0,mode:'offline-contract',directory,checks,baseline,candidate,comparison};
  await privateJson(resolve(directory,'verification.json'),output);console.log(JSON.stringify(output));
}catch{
  await privateJson(resolve(directory,'verification.json'),{schemaVersion:1,complete:false,passed:false,providerCalls:0,directory,checks});
  console.error(JSON.stringify({passed:false,errorCode:'local_verification_failed',directory,checks}));process.exitCode=1;
}
