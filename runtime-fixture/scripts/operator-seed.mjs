import {operatorClient}from'../operator/client.mjs';
const client=operatorClient('http://127.0.0.1:8091');
export async function waitRow(batch,id,state){for(let i=0;i<240;i++){const data=await client.inbox(batch),row=data.items.find(r=>r.id===id);if(row&&(!state||row.state===state))return row;await new Promise(r=>setTimeout(r,250));}throw new Error('operator_state_timeout');}
export async function seed(){const batchId=crypto.randomUUID(),runs={};for(const fixture of ['ready','needs_evidence','unknown'])runs[fixture]=await client.create(batchId,fixture);
  const ready=await waitRow(batchId,runs.unknown.id,'ready');const result=await client.command(ready,'approve');if(result.status!=='applied'||result.reason!=='outcome_unknown')throw new Error('unknown_setup_failed');
  await waitRow(batchId,runs.unknown.id,'outcome_unknown');return {batchId,runs,url:`http://127.0.0.1:8091/operator?batch=${batchId}`};}
if(process.argv[1]?.endsWith('/operator-seed.mjs'))console.log(JSON.stringify(await seed(),null,2));
