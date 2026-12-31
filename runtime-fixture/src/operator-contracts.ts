import { z } from 'zod';
import type { WorkflowInput } from './contracts';
export const caseCommand=z.strictObject({version:z.literal(1),requestId:z.string().uuid(),batchId:z.string().uuid(),fixture:z.enum(['ready','needs_evidence','unknown','revised_document'])});
export type CaseCommand=z.infer<typeof caseCommand>;
export const expectedSchema=z.strictObject({inputRevision:z.number().int().positive(),inputDigest:z.string().regex(/^[a-f0-9]{64}$/),proposalRevision:z.number().int().positive(),digest:z.string().regex(/^[a-f0-9]{64}$/),operationId:z.string().uuid(),state:z.string().max(40)});
export const operatorCommand=z.strictObject({version:z.literal(1),requestId:z.string().uuid(),action:z.enum(['approve','reject','revise_document','supply_evidence','reconcile']),expected:expectedSchema,observedForMs:z.number().min(0).max(86400000).optional()});
export type OperatorCommand=z.infer<typeof operatorCommand>;
export type OperatorState='preparing'|'ready'|'needs_evidence'|'processing'|'outcome_unknown'|'completed'|'reconciled'|'rejected';
export interface OperatorView {state:OperatorState;inputRevision:number;inputDigest:string;proposalRevision:number;digest:string;operationId:string;evidence:string[];title:string;owner:string;nextAction:string;proposedValue:string}
export interface OperatorInput {base:WorkflowInput;fixture:CaseCommand['fixture'];title?:string;evidence?:string[];inputDigest?:string}
export interface OperatorResult {status:'applied'|'rejected';reason:string}
export const fixtures={
  ready:{title:'Publication note',value:'SYNTHETIC publication note revision 1',evidence:['Synthetic source document, revision 1','Synthetic comparison note verified']},
  needs_evidence:{title:'Document comparison',value:'SYNTHETIC document comparison revision 1',evidence:['Synthetic source document, revision 1','Required comparison note is missing']},
  unknown:{title:'Receipt confirmation',value:'SYNTHETIC receipt confirmation',evidence:['Synthetic approved request','The destination acknowledgment was not confirmed']},
  revised_document:{title:'Revised document',value:'SYNTHETIC neutral document revision 1',evidence:['Synthetic neutral document, revision 1','Synthetic comparison note verified']},
} as const;
export function view(input:OperatorInput,current:WorkflowInput,state:OperatorState,inputRevision:number,proposalRevision:number,evidence:readonly string[],inputDigest=input.inputDigest??current.proposalDigest):OperatorView {
  const owner=state==='needs_evidence'?'Evidence team':state==='outcome_unknown'?'Reconciliation team':state==='ready'?'Review team':'Operations team';
  const nextAction=state==='needs_evidence'?'Provide the missing comparison note':state==='outcome_unknown'?'Check the destination receipt; do not resend':state==='ready'?'Review the evidence and proposed update':state==='reconciled'?'Receipt found; no resend was made':state==='completed'?'Completed; no further action':state==='rejected'?'Stopped by reviewer':'Wait for processing';
  return {state,inputRevision,inputDigest,proposalRevision,digest:current.proposalDigest,operationId:current.operationId,evidence:[...evidence],title:input.title??fixtures[input.fixture].title,owner,nextAction,proposedValue:current.command.value};
}
