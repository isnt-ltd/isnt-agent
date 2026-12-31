import { invariant, canonical, GRADER_VERSION, ENGINE_VERSION, validatePolicy } from './core.mjs';
export const rowKey=(alias,id,trial)=>`${alias}/${id}/${trial}`;
export function schedule(suite,config){return config.targets.flatMap(t=>suite.cases.flatMap(c=>Array.from({length:config.trials},(_,trial)=>({key:rowKey(t.alias,c.id,trial),target:t.alias,caseId:c.id,caseVersion:c.version,trial,kind:c.kind,critical:c.critical,
  expectedChecks:[...c.assertions.map(a=>a.id),...(c.rubric?[c.rubric.id]:[])],status:'not_run',checks:[],requests:[]}))));}
export function validateResult(report){
  invariant(report.schemaVersion===1&&report.complete===true,'incomplete_result');
  invariant(['live','replay'].includes(report.mode),'invalid_result_mode');invariant(report.engine===ENGINE_VERSION&&report.graderVersion===GRADER_VERSION,'result_engine_mismatch');
  invariant(['promptfoo-provider','injected-test-transport'].includes(report.transport),'invalid_result_transport');validatePolicy(report.gatePolicy);
  invariant(report.manifest&&Array.isArray(report.manifest.rows)&&report.manifest.rows.length>0,'missing_result_manifest');
  for(const field of ['suiteHash','configHash','scoringHash','scorerSourceHash'])invariant(typeof report[field]==='string'&&/^[a-f0-9]{64}$/.test(report[field]),'missing_result_hash');
  invariant(Array.isArray(report.judgeModels),'missing_judge_identity');
  invariant(new Set(report.manifest.rows.map(r=>r.key)).size===report.manifest.rows.length,'duplicate_manifest_rows');
  invariant(Array.isArray(report.rows)&&report.rows.length===report.manifest.rows.length,'missing_result_rows');
  invariant(new Set(report.rows.map(r=>r.key)).size===report.rows.length,'duplicate_result_rows');
  for(const expected of report.manifest.rows){const row=report.rows.find(r=>r.key===expected.key);invariant(row,'missing_result_row');
    invariant(expected.key===rowKey(expected.target,expected.caseId,expected.trial),'invalid_row_key');
    invariant(Array.isArray(expected.expectedChecks)&&expected.expectedChecks.length>0&&new Set(expected.expectedChecks).size===expected.expectedChecks.length,'invalid_expected_checks');
    for(const k of ['target','caseId','trial','kind','critical'])invariant(row[k]===expected[k],'result_identity_mismatch');
    invariant(['pass','fail','error','not_run'].includes(row.status),'invalid_result_status');
    invariant(Array.isArray(row.checks)&&row.checks.length===expected.expectedChecks.length,'missing_check_results');
    invariant(canonical(row.checks.map(c=>c.id).sort())===canonical([...expected.expectedChecks].sort()),'check_identity_mismatch');
    invariant(new Set(row.checks.map(c=>c.id)).size===row.checks.length,'duplicate_check_results');
    for(const c of row.checks){invariant(['pass','fail','error','not_run'].includes(c.status),'invalid_check_status');
      invariant(typeof c.pass==='boolean'&&Number.isFinite(c.score)&&c.score>=0&&c.score<=1,'invalid_check_verdict');
      invariant(c.pass===(c.status==='pass'),'inconsistent_check_verdict');}
    invariant((row.status==='pass')===row.checks.every(c=>c.pass),'inconsistent_row_status');
    invariant(Array.isArray(row.requests),'missing_request_records');
    if(row.status==='pass'){
      invariant(typeof row.outputHash==='string'&&/^[a-f0-9]{64}$/.test(row.outputHash),'missing_output_hash');
      if(report.mode==='live'){
        invariant(row.requests.filter(r=>r.role==='target'&&r.status==='ok').length===1,'missing_target_request');
        invariant(!row.checks.some(c=>c.type==='model-rubric')||row.requests.filter(r=>r.role==='judge'&&r.status==='ok').length===1,'missing_judge_request');
        invariant(row.requests.every(r=>typeof r.resolvedModel==='string'&&Number.isFinite(r.costUsd)&&r.costUsd>=0&&Number.isSafeInteger(r.inputTokens)&&r.inputTokens>=0&&Number.isSafeInteger(r.outputTokens)&&r.outputTokens>=0),'missing_live_usage');
      }
    }
  }return report;
}
export function summarize(report,policy){
  validateResult(report);validatePolicy(policy);const rows=report.rows,checks=rows.flatMap(r=>r.checks),passed=rows.filter(r=>r.status==='pass').length;
  const groups=Object.fromEntries(['text','image-text'].filter(k=>rows.some(r=>r.kind===k)).map(k=>{const group=rows.filter(r=>r.kind===k);return [k,{numerator:group.filter(r=>r.status==='pass').length,denominator:group.length}];}));
  const requests=rows.flatMap(r=>r.requests),costs=requests.filter(r=>Number.isFinite(r.costUsd));
  const criticalFailures=rows.filter(r=>r.critical&&r.status!=='pass').map(r=>r.key);
  return {passed:passed/rows.length>=policy.minCasePassRate&&criticalFailures.length===0&&rows.every(r=>!['error','not_run'].includes(r.status)),
    modelQualityVerified:report.mode==='live'&&report.transport==='promptfoo-provider'&&rows.every(r=>r.status==='pass'),
    cases:{numerator:passed,denominator:rows.length},checks:{numerator:checks.filter(c=>c.pass).length,denominator:checks.length},groups,criticalFailures,
    meanScore:checks.reduce((n,c)=>n+c.score,0)/checks.length,
    usage:{logicalCalls:requests.length,costCoverage:{numerator:costs.length,denominator:requests.length},costUsd:costs.reduce((n,r)=>n+r.costUsd,0)}};
}
export function compareResults(baseline,candidate,policy){
  validateResult(baseline);validateResult(candidate);
  invariant(canonical(baseline.gatePolicy)===canonical(candidate.gatePolicy)&&canonical(policy)===canonical(baseline.gatePolicy),'incompatible_gate_policy');
  for(const k of ['suiteHash','scoringHash','scorerSourceHash','mode','transport','engine','graderVersion'])invariant(canonical(baseline[k])===canonical(candidate[k]),'incompatible_'+k);
  invariant(canonical(baseline.manifest.rows)===canonical(candidate.manifest.rows),'incompatible_row_manifest');
  invariant(canonical(baseline.judgeModels)===canonical(candidate.judgeModels),'incompatible_resolved_judge');
  const before=summarize(baseline,policy),after=summarize(candidate,policy);
  const regressions=baseline.rows.filter(r=>r.status==='pass'&&candidate.rows.find(c=>c.key===r.key).status!=='pass').map(r=>r.key);
  const meanScoreDrop=before.meanScore-after.meanScore;
  const critical=regressions.filter(key=>baseline.rows.find(r=>r.key===key).critical);
  return {schemaVersion:1,kind:'eval-regression',passed:after.passed&&critical.length===0&&regressions.length<=policy.maxRegressions&&meanScoreDrop<=policy.maxMeanScoreDrop,
    baselineRunId:baseline.runId,candidateRunId:candidate.runId,suiteHash:candidate.suiteHash,scoringHash:candidate.scoringHash,
    before:before.cases,after:after.cases,meanScoreDrop,regressions,criticalRegressions:critical,policy};
}
const xml=s=>String(s).replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]));
export function junit(report){validateResult(report);return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="model-evals-${report.mode}" tests="${report.rows.length}" failures="${report.rows.filter(r=>r.status!=='pass').length}">\n`+report.rows.map(r=>`<testcase name="${xml(r.key)}">${r.status==='pass'?'':`<failure message="${xml(r.status)}">${xml(r.checks.filter(c=>!c.pass).map(c=>c.id+':'+c.reasonCode).join(','))}</failure>`}</testcase>`).join('\n')+'\n</testsuite>\n';}
