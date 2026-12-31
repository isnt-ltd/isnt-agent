import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadFixtures, json, privateJson, HarnessError, invariant } from './core.mjs';
import { execute } from './engine.mjs';
import { junit } from './results.mjs';
const input=JSON.parse(process.env.ISNT_EVAL_REQUEST??'null');
invariant(input?.version===1,'worker_request_required');
let stage='fixture-validation';
try{
  const fixtures=await loadFixtures(input.suitePath,input.lockPath),config=await json(input.configPath);
  await privateJson(resolve(input.runDir,'report.json'),{schemaVersion:1,runId:input.runId,complete:false,mode:input.mode,suiteHash:fixtures.lock.suiteHash,status:'running'},{exclusive:true});
  stage='execution';
  const report=await execute({fixtures,config,mode:input.mode,replay:input.recordingPath?await json(input.recordingPath):undefined,
    runId:input.runId,retainContent:input.retainContent,allowProtected:input.allowProtected,journalPath:resolve(input.runDir,'events.jsonl')});
  stage='result-persistence';await privateJson(resolve(input.runDir,'report.json'),report);
  await writeFile(resolve(input.runDir,'results.junit.xml'),junit(report),{mode:0o600});
  console.log('ISNT_EVAL_RESULT '+JSON.stringify({complete:true,passed:report.summary.passed,mode:report.mode,runId:report.runId,runDir:input.runDir,modelQualityVerified:report.summary.modelQualityVerified,cases:report.summary.cases,checks:report.summary.checks}));
  process.exitCode=report.summary.passed?0:1;
}catch(error){
  const failure={schemaVersion:1,runId:input.runId,complete:false,mode:input.mode,status:'failed',stage,errorCode:error instanceof HarnessError?error.message:'execution_failed'};
  await privateJson(resolve(input.runDir,'report.json'),failure);
  console.log('ISNT_EVAL_RESULT '+JSON.stringify({...failure,runDir:input.runDir}));process.exitCode=1;
}
