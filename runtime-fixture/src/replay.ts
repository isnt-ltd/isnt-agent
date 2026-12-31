import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { Worker } from '@temporalio/worker';
import { DeterminismViolationError } from '@temporalio/workflow';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils';

const manifestSchema=z.strictObject({
  schemaVersion:z.literal(1),mode:z.literal('synthetic'),sourceVersion:z.literal('v1'),sdkVersion:z.literal('1.28.0'),
  sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),capturedAt:z.string(),
  entries:z.array(z.strictObject({id:z.enum(['approval-wait','reconciled','unknown']),runId:z.string().uuid(),workflowId:z.string(),expectedOutcome:z.enum(['awaiting_review','succeeded','unknown_external_result']),file:z.string().regex(/^v1-(approval-wait|reconciled|unknown)\.json$/),eventCount:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/)})).length(3),
});
export const sha256=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
export function loadHistories(folder:string) {
  const manifest=manifestSchema.parse(JSON.parse(readFileSync(resolve(folder,'manifest.json'),'utf8')) as unknown);
  if(new Set(manifest.entries.map(e=>e.id)).size!==3)throw new Error('history_cases_missing_or_duplicate');
  if(sha256(readFileSync(resolve(folder,'../src/workflows-v1.ts')))!==manifest.sourceSha256)throw new Error('archived_v1_source_changed');
  const installed=z.object({version:z.literal('1.28.0')}).parse(JSON.parse(readFileSync(require.resolve('@temporalio/worker/package.json'),'utf8')) as unknown);
  if(installed.version!==manifest.sdkVersion)throw new Error('sdk_revision_mismatch');
  const cases=manifest.entries.map(entry=>{
    if(entry.file!==`v1-${entry.id}.json`||entry.workflowId!==`isnt-fixture/tenant-a/${entry.runId}`)throw new Error('history_identity_mismatch');
    const bytes=readFileSync(resolve(folder,entry.file));
    if(sha256(bytes)!==entry.sha256)throw new Error('history_hash_mismatch');
    const history=historyFromJSON(JSON.parse(bytes.toString('utf8')) as unknown);
    if(history.events?.length!==entry.eventCount)throw new Error('history_event_count_mismatch');
    return {...entry,history};
  });return {manifest,cases};
}
export async function replay() {
  const root=resolve(__dirname,'../..');const {manifest,cases}=loadHistories(resolve(root,'histories'));
  const checks=[];
  // No connection, Activities, database or destination is supplied to a replay Worker.
  for(const entry of cases) {
    await Worker.runReplayHistory({workflowsPath:require.resolve('./workflows')},entry.history,entry.workflowId);
    checks.push({id:entry.id,passed:true,eventCount:entry.eventCount,sha256:entry.sha256});
  }
  let incompatibleDetected=false;
  try {await Worker.runReplayHistory({workflowsPath:require.resolve('./workflows-incompatible')},cases[0]!.history,cases[0]!.workflowId);}
  catch(error){if(error instanceof DeterminismViolationError)incompatibleDetected=true;else throw error;}
  if(!incompatibleDetected)throw new Error('incompatible_negative_control_was_accepted');
  const folder=resolve(process.env.RUNTIME_REPLAY_REPORT_DIR??resolve(root,'../.artifacts/runtime-fixture'));mkdirSync(folder,{recursive:true});
  const report={passed:true,mode:'offline-synthetic-replay',sdkVersion:manifest.sdkVersion,sourceVersion:'v1',candidateVersion:'v2',candidateSha256:sha256(readFileSync(resolve(root,'src/workflows.ts'))),checks,incompatibleDetected,activityExecutions:0};
  writeFileSync(resolve(folder,'replay.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:true,histories:checks.length,incompatibleDetected}));
}
if(require.main===module)void replay().catch(error=>{
  const folder=resolve(process.env.RUNTIME_REPLAY_REPORT_DIR??resolve(__dirname,'../../../.artifacts/runtime-fixture'));mkdirSync(folder,{recursive:true});
  writeFileSync(resolve(folder,'replay.json'),JSON.stringify({passed:false,error:'replay_failed',createdAt:new Date().toISOString()})+'\n');
  console.error(error);process.exitCode=1;
});
