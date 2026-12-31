import { condition, defineQuery, defineUpdate, proxyActivities, setHandler } from '@temporalio/workflow';
import type { Activities } from './activities';
import type { EffectOutcome, WorkflowInput } from './contracts';

const activity=proxyActivities<Activities>({startToCloseTimeout:'8s',scheduleToCloseTimeout:'60s',retry:{maximumAttempts:3,initialInterval:'1s',maximumInterval:'3s'}});
export const reviewDecision=defineUpdate<'approve'|'reject'|'expired',[string]>('reviewDecision');
export const phase=defineQuery<string>('phase');
export async function reviewedUpdate(input:WorkflowInput):Promise<EffectOutcome|{status:'rejected'|'expired'}> {
  let state='preparing';
  let decision:'approve'|'reject'|'expired'|undefined;
  let decisionId:string|undefined;
  setHandler(phase,()=>state);
  setHandler(reviewDecision,async id=>{
    if(decisionId===id&&decision)return decision;
    await condition(()=>state!=='preparing');
    if(state!=='awaiting_review'||decisionId)throw new Error('review_not_current');
    decisionId=id;
    try {decision=await activity.decide(input,id);return decision;}
    catch(e){decisionId=undefined;throw e;}
  });
  try {
    await activity.prepare(input);state='awaiting_review';
    const answered=await condition(()=>decision!==undefined,Math.max(1,input.expiresAt-Date.now()));
    if(!answered||decision==='expired') {state='expired';await activity.transition(input,'expired');return {status:'expired'};}
    if(decision==='reject'){state='rejected';return {status:'rejected'};}
    state='executing';const result=await activity.write(input);state=result.status;
    await activity.transition(input,result.status,result);return result;
  }catch(e){state='failed';await activity.transition(input,'failed');throw e;}
}
