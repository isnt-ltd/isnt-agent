import {allHandlersFinished,condition,defineQuery,defineUpdate,proxyActivities,setHandler} from '@temporalio/workflow';
import {fixtures,view,type OperatorInput,type OperatorState,type OperatorResult} from './operator-contracts';
import type {OperatorActivities} from './operator-activities';
const op=proxyActivities<OperatorActivities>({startToCloseTimeout:'8s',scheduleToCloseTimeout:'60s',retry:{maximumAttempts:3,initialInterval:'1s'}});
const action=defineUpdate<OperatorResult,[string]>('operatorAction');
const snapshot=defineQuery<ReturnType<typeof view>>('operatorSnapshot');
export async function operatorCase(input:OperatorInput){
  let current=input.base,state:OperatorState='preparing',inputRevision=1,proposalRevision=1;
  let evidence:string[]=[...(input.evidence??fixtures[input.fixture].evidence)],inputDigest=input.inputDigest??current.proposalDigest,busy=false,closed=false;
  const currentView=()=>view(input,current,state,inputRevision,proposalRevision,evidence,inputDigest);
  setHandler(snapshot,currentView);
  setHandler(action,async id=>{
    await condition(()=>state!=='preparing');
    if(busy)return {status:'rejected',reason:'busy'};busy=true;
    try{
      const cmd=await op.operatorCommand(id);
      if(cmd.run_id!==current.runId||cmd.tenant_id!==current.tenantId)return {status:'rejected',reason:'scope'};
      if(cmd.result)return cmd.result;
      const e=cmd.body.expected;
      // Only this authoritative state comparison can authorize the mutation.
      if(e.inputRevision!==inputRevision||e.inputDigest!==inputDigest||e.proposalRevision!==proposalRevision||e.digest!==current.proposalDigest||e.operationId!==current.operationId||e.state!==state)return {status:'rejected',reason:'stale_revision'};
      const edit=['revise_document','supply_evidence'].includes(cmd.body.action);
      if(cmd.principal.role!==(edit?'runner':'reviewer'))return {status:'rejected',reason:'capability'};
      if(cmd.body.action==='approve'){
        if(state!=='ready')return {status:'rejected',reason:'evidence_or_reconciliation_required'};
        if(Date.now()>=current.expiresAt)return {status:'rejected',reason:'review_expired'};
        await op.operatorApprove(current,id);state='processing';await op.operatorProject(current,currentView(),id+'/processing');
        const done=await op.operatorWrite(current);state=done.result.status==='succeeded'?'completed':'outcome_unknown';
        if(state==='outcome_unknown')evidence=[...evidence,'Outcome unconfirmed. Reconcile before any further action; do not resend.'];
        await op.operatorProject(current,currentView(),id+'/result',done.ms);closed=state==='completed';return {status:'applied',reason:state};
      }
      if(edit){
        if(!['ready','needs_evidence'].includes(state))return {status:'rejected',reason:'unsafe_to_revise'};
        if(cmd.body.action==='supply_evidence'&&state!=='needs_evidence')return {status:'rejected',reason:'evidence_already_present'};
        const revised=await op.operatorRevise(current,id);current=revised.next;inputRevision++;proposalRevision++;state='ready';
        evidence=revised.evidence??[`Synthetic source document, revision ${inputRevision}`,'Synthetic comparison note verified'];inputDigest=revised.inputDigest??current.proposalDigest;
        await op.operatorProject(current,currentView(),id+'/revised',revised.ms);return {status:'applied',reason:'fresh_review_required'};
      }
      if(cmd.body.action==='reconcile'){
        if(state!=='outcome_unknown')return {status:'rejected',reason:'reconciliation_not_required'};
        const checked=await op.operatorReconcile(current);if(checked.found){state='reconciled';evidence=[...evidence,'Destination receipt verified by read-only lookup; no resend.'];closed=true;}
        await op.operatorProject(current,currentView(),id+'/reconciled',checked.ms);return {status:'applied',reason:checked.found?'reconciled_by_receipt':'still_unknown'};
      }
      if(state!=='ready')return {status:'rejected',reason:'safe_stop'};
      await op.operatorReject(current);state='rejected';closed=true;await op.operatorProject(current,currentView(),id+'/rejected');return {status:'applied',reason:'rejected'};
    }finally{busy=false;}
  });
  const ms=await op.operatorPrepare(input);state=input.fixture==='needs_evidence'?'needs_evidence':'ready';await op.operatorProject(current,currentView(),'bootstrap',ms);
  await condition(()=>closed);await condition(allHandlersFinished);return currentView();
}
