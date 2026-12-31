import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { BoundaryError,digest,receiptSchema,requireRole,type Principal,type WorkflowInput } from './contracts';
import { fixtures,type CaseCommand,type OperatorCommand,type OperatorInput,type OperatorResult,type OperatorView } from './operator-contracts';
import type { OutboxItem, Store } from './store';
export class OperatorStore {
  constructor(readonly store:Store){}
  async init(){await this.store.pool.query(`
    CREATE TABLE IF NOT EXISTS operator_items(run_id uuid PRIMARY KEY REFERENCES runtime_runs(id),tenant_id text NOT NULL,batch_id uuid NOT NULL,fixture text NOT NULL,create_hash text NOT NULL,view jsonb,state_since timestamptz NOT NULL DEFAULT clock_timestamp(),processing_ms double precision NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS operator_events(id bigserial PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),source_key text NOT NULL,type text NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(run_id,source_key));
    CREATE TABLE IF NOT EXISTS operator_commands(id uuid PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),tenant_id text NOT NULL,request_id uuid NOT NULL,principal jsonb NOT NULL,body jsonb NOT NULL,result jsonb,received_at timestamptz NOT NULL DEFAULT clock_timestamp(),applied_at timestamptz,review_wait_ms double precision,UNIQUE(run_id,request_id));
    CREATE TABLE IF NOT EXISTS operator_proposal_changes(command_id uuid PRIMARY KEY REFERENCES operator_commands(id),input jsonb NOT NULL);
    ALTER TABLE operator_items ADD COLUMN IF NOT EXISTS initial_input jsonb;
    UPDATE runtime_outbox o SET delivery_status=COALESCE(c.result->>'status','pending'),delivery_reason=c.result->>'reason'
      FROM operator_commands c WHERE o.reference_id=c.id AND o.kind='operator-action'
      AND o.dispatched AND o.delivery_status='pending' AND c.result IS NOT NULL;
  `);}
  async create(p:Principal,command:CaseCommand){
    const f=fixtures[command.fixture];
    const result=await this.store.admit(p,{version:1,type:'run.synthetic-update',requestId:command.requestId,recordId:'record-001',value:f.value,safety:command.fixture==='unknown'?'non_repeatable':'idempotent',scenario:command.fixture==='unknown'?'commit_then_hold':'normal'},async(c,input)=>{
      const evidence=[...f.evidence],initial={title:f.title,evidence,inputDigest:digest({document:input.command.value,evidence})};
      await c.query('INSERT INTO operator_items(run_id,tenant_id,batch_id,fixture,create_hash,initial_input) VALUES($1,$2,$3,$4,$5,$6)',[input.runId,p.tenantId,command.batchId,command.fixture,digest(command),initial]);
    });
    const meta=await this.meta(result.input.runId);if(!meta||meta.create_hash!==digest(command))throw new BoundaryError(409,'case_conflict');return result;
  }
  async meta(id:string){return (await this.store.pool.query<{fixture:CaseCommand['fixture'];create_hash:string;initial_input:Pick<OperatorInput,'title'|'evidence'|'inputDigest'>|null}>('SELECT fixture,create_hash,initial_input FROM operator_items WHERE run_id=$1',[id])).rows[0];}
  async startInput(id:string):Promise<OperatorInput>{const meta=await this.meta(id);if(!meta)throw new Error('operator_item_missing');return {base:(await this.store.get(id)).input,fixture:meta.fixture,...(meta.initial_input??{})};}
  async project(id:string,value:OperatorView,key:string,processingMs=0){await this.store.tx(async c=>{
    const old=(await c.query<{view:OperatorView|null}>('SELECT view FROM operator_items WHERE run_id=$1 FOR UPDATE',[id])).rows[0]!;
    const exists=(await c.query('SELECT 1 FROM operator_events WHERE run_id=$1 AND source_key=$2',[id,key])).rowCount;if(exists)return;
    const changed=old.view?.state!==value.state||old.view?.inputRevision!==value.inputRevision;
    await c.query('UPDATE operator_items SET view=$2,state_since=CASE WHEN $3 THEN clock_timestamp() ELSE state_since END,processing_ms=processing_ms+$4 WHERE run_id=$1',[id,value,changed,processingMs]);
    await c.query('INSERT INTO operator_events(run_id,source_key,type) VALUES($1,$2,$3)',[id,key,'route_'+value.state]);
  });}
  async inbox(p:Principal,batch?:string){
    const selected=batch??(await this.store.pool.query<{batch_id:string}>('SELECT batch_id FROM operator_items WHERE tenant_id=$1 ORDER BY state_since DESC LIMIT 1',[p.tenantId])).rows[0]?.batch_id;
    if(!selected)return {batchId:null,items:[],metrics:{}};
    const rows=(await this.store.pool.query<{run_id:string;view:OperatorView|null;processing_ms:number;wait_ms:number}>(`SELECT run_id,view,processing_ms,CASE WHEN view->>'state'='ready' THEN EXTRACT(EPOCH FROM (clock_timestamp()-state_since))*1000 ELSE 0 END AS wait_ms FROM operator_items WHERE tenant_id=$1 AND batch_id=$2 ORDER BY run_id`,[p.tenantId,selected])).rows;
    const routes=(await this.store.pool.query<{type:string;count:string}>('SELECT e.type,count(*) FROM operator_events e JOIN operator_items i ON i.run_id=e.run_id WHERE i.tenant_id=$1 AND i.batch_id=$2 GROUP BY e.type',[p.tenantId,selected])).rows;
    const timing=(await this.store.pool.query(`SELECT count(*) FILTER(WHERE result->>'status'='applied')::int AS applied,count(*) FILTER(WHERE result->>'status'='rejected')::int AS rejected,avg(review_wait_ms) AS review_wait_ms,avg(EXTRACT(EPOCH FROM(applied_at-received_at))*1000) AS command_apply_ms,count(*) FILTER(WHERE body ? 'observedForMs')::int AS instrumented_decisions FROM operator_commands c JOIN operator_items i ON i.run_id=c.run_id WHERE i.tenant_id=$1 AND i.batch_id=$2`,[p.tenantId,selected])).rows[0];
    const items=rows.filter(r=>r.view).map(r=>({id:r.run_id,...r.view!,expected:{inputRevision:r.view!.inputRevision,inputDigest:r.view!.inputDigest??r.view!.digest,proposalRevision:r.view!.proposalRevision,digest:r.view!.digest,operationId:r.view!.operationId,state:r.view!.state},reviewWaitAgeMs:Number(r.wait_ms),processingMs:Number(r.processing_ms)}));
    return {batchId:selected,items,metrics:{routing:Object.fromEntries(routes.map(r=>[r.type,Number(r.count)])),completions:items.filter(i=>i.state==='completed').length,safeStops:items.filter(i=>['needs_evidence','outcome_unknown','rejected'].includes(i.state)).length,reconciled:items.filter(i=>i.state==='reconciled').length,decisionTiming:timing}};
  }
  async submit(id:string,p:Principal,body:OperatorCommand){
    requireRole(p,['revise_document','supply_evidence'].includes(body.action)?'runner':'reviewer');await this.store.get(id,p.tenantId);
    if(!await this.meta(id))throw new BoundaryError(404,'operator_item_missing');
    return this.store.tx(async c=>{
      await c.query('SELECT id FROM runtime_runs WHERE id=$1 FOR UPDATE',[id]);
      const old=(await c.query<{id:string;body:OperatorCommand}>('SELECT id,body FROM operator_commands WHERE run_id=$1 AND request_id=$2',[id,body.requestId])).rows[0];
      if(old){if(digest(old.body)!==digest(body))throw new BoundaryError(409,'command_conflict');return {id:old.id,created:false};}
      const commandId=randomUUID();await c.query(`INSERT INTO operator_commands(id,run_id,tenant_id,request_id,principal,body,review_wait_ms) SELECT $1,$2,$3,$4,$5,$6,CASE WHEN view->>'state'='ready' AND $7 IN ('approve','reject') THEN GREATEST(0,EXTRACT(EPOCH FROM(clock_timestamp()-state_since))*1000) ELSE NULL END FROM operator_items WHERE run_id=$2`,[commandId,id,p.tenantId,body.requestId,p,body,body.action]);
      await c.query('INSERT INTO runtime_outbox(id,kind,reference_id,dispatched) VALUES($1,$2,$3,false)',['operator/'+commandId,'operator-action',commandId]);return {id:commandId,created:true};
    });
  }
  async command(id:string,p?:Principal){
    const row=(await this.store.pool.query<{id:string;run_id:string;tenant_id:string;principal:Principal;body:OperatorCommand;result:OperatorResult|null}>('SELECT * FROM operator_commands WHERE id=$1'+(p?' AND tenant_id=$2':''),p?[id,p.tenantId]:[id])).rows[0];
    if(!row)throw new BoundaryError(404,'operator_command_missing');return row;
  }
  async deliveryEvidence(id:string):Promise<OperatorResult|undefined>{
    // All facts come from one PostgreSQL statement snapshot. A concurrent
    // project commits both view and event together, so we never combine an
    // earlier event list with a later closed view.
    const cmd=(await this.store.pool.query<{
      result:OperatorResult|null;body:OperatorCommand;state:OperatorView['state']|null;
      events:{source_key:string;type:string}[];audit:boolean;other_reject:boolean
    }>(`SELECT c.result,c.body,i.view->>'state' AS state,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('source_key',e.source_key,'type',e.type))
        FROM operator_events e WHERE e.run_id=c.run_id AND e.source_key=ANY($2)),'[]'::jsonb) AS events,
      EXISTS(SELECT 1 FROM runtime_audit a WHERE a.run_id=c.run_id AND a.source_key='operator/'||c.id::text) AS audit,
      EXISTS(SELECT 1 FROM operator_events e WHERE e.run_id=c.run_id AND e.type='route_rejected' AND e.source_key<>c.id::text||'/rejected') AS other_reject
      FROM operator_commands c JOIN operator_items i ON i.run_id=c.run_id WHERE c.id=$1`,
      [id,[id+'/result',id+'/revised',id+'/reconciled',id+'/rejected',id+'/processing']])).rows[0];
    if(!cmd)throw new BoundaryError(404,'operator_command_missing');
    if(cmd.result)return cmd.result;
    const {events,state,audit,other_reject:otherReject}=cmd;
    for(const event of events){
      if(event.source_key===id+'/result')return {status:'applied',reason:event.type==='route_completed'?'completed':'outcome_unknown'};
      if(event.source_key===id+'/revised')return {status:'applied',reason:'fresh_review_required'};
      if(event.source_key===id+'/reconciled')return {status:'applied',reason:event.type==='route_reconciled'?'reconciled_by_receipt':'still_unknown'};
      if(event.source_key===id+'/rejected')return {status:'applied',reason:'rejected'};
    }
    // A closed operator with no evidence that this command began cannot
    // accept new work. Preserve uncertain partial commands for reconciliation.
    if(state&&['completed','reconciled','rejected'].includes(state)&&!events.length&&!audit&&(cmd.body.action!=='reject'||state!=='rejected'||otherReject)){
      return {status:'rejected',reason:'workflow_closed_or_update_failed'};
    }
  }
  async record(item:OutboxItem,result:OperatorResult){
    await this.store.tx(async c=>{
      const held=await c.query(`SELECT id FROM runtime_outbox WHERE id=$1 AND attempts=$2
        AND reference_id=$3 AND kind='operator-action' AND NOT dispatched FOR UPDATE`,[item.id,item.attempts,item.reference_id]);
      if(!held.rowCount)return;
      const command=await c.query<{result:OperatorResult}>(`UPDATE operator_commands SET
        applied_at=CASE WHEN result IS NULL THEN clock_timestamp() ELSE applied_at END,
        review_wait_ms=CASE WHEN result IS NULL AND $2::jsonb->>'status'='rejected' THEN NULL ELSE review_wait_ms END,
        result=COALESCE(result,$2::jsonb) WHERE id=$1 RETURNING result`,[item.reference_id,result]);
      if(!command.rowCount)throw new BoundaryError(404,'operator_command_missing');
      await this.store.finishOutbox(item,command.rows[0]!.result,c);
    },250);
  }
  async approve(current:WorkflowInput,commandId:string){await this.store.tx(async c=>{
    const row=(await c.query('SELECT current_digest FROM runtime_runs WHERE id=$1 FOR UPDATE',[current.runId])).rows[0];if(row?.current_digest!==current.proposalDigest)throw new Error('current_proposal_changed');
    const cmd=await this.command(commandId);if(cmd.principal.role!=='reviewer'||cmd.tenant_id!==current.tenantId)throw new Error('reviewer_scope');
    await c.query("UPDATE runtime_runs SET status='approved' WHERE id=$1",[current.runId]);
    await c.query('INSERT INTO runtime_audit(run_id,source_key,principal,action) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[current.runId,'operator/'+commandId,cmd.principal,'approve']);
  });}
  async revise(current:WorkflowInput,commandId:string){return this.store.tx(async c=>{
    const saved=(await c.query<{input:{next:WorkflowInput;evidence:string[];inputDigest:string}}>('SELECT input FROM operator_proposal_changes WHERE command_id=$1',[commandId])).rows[0];if(saved)return saved.input;
    const cmd=await this.command(commandId);const row=(await c.query('SELECT current_digest FROM runtime_runs WHERE id=$1 FOR UPDATE',[current.runId])).rows[0];if(row?.current_digest!==current.proposalDigest)throw new Error('current_proposal_changed');
    const old=(await c.query<{status:string}>('SELECT status FROM runtime_effects WHERE operation_id=$1 FOR UPDATE',[current.operationId])).rows[0];if(old?.status!=='pending')throw new Error('effect_started');
    const revision=(await c.query<{revision:number}>('SELECT revision FROM runtime_proposals WHERE run_id=$1 AND digest=$2',[current.runId,current.proposalDigest])).rows[0]!.revision+1;
    const operationId=randomUUID(),value=`SYNTHETIC revised document ${revision}; comparison note verified`;
    const effect={...current.effect,operationId,value};const next:WorkflowInput={...current,operationId,effect,command:{...current.command,value},proposalDigest:digest(effect),expiresAt:Date.now()+600000};
    // Idempotent recovery of this Activity uses the command's recorded proposal.
    await c.query('INSERT INTO runtime_proposals VALUES($1,$2,$3,$4)',[current.runId,next.proposalDigest,revision,next]);await c.query('UPDATE runtime_runs SET current_digest=$2 WHERE id=$1',[current.runId,next.proposalDigest]);
    await c.query("UPDATE runtime_effects SET status='superseded' WHERE operation_id=$1",[current.operationId]);await c.query('INSERT INTO runtime_effects(operation_id,run_id,tenant_id) VALUES($1,$2,$3)',[operationId,current.runId,current.tenantId]);
    const evidence=[`Synthetic source document, revision ${revision}`,'Synthetic comparison note verified'];const change={next,evidence,inputDigest:digest({document:value,evidence})};
    await c.query('INSERT INTO operator_proposal_changes VALUES($1,$2)',[commandId,change]);
    await c.query('INSERT INTO runtime_audit(run_id,source_key,principal,action) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[current.runId,'operator/'+commandId,cmd.principal,cmd.body.action]);return change;
  });}
  async initChanges(){await this.store.pool.query('CREATE TABLE IF NOT EXISTS operator_proposal_changes(command_id uuid PRIMARY KEY REFERENCES operator_commands(id),input jsonb NOT NULL)');}
}
