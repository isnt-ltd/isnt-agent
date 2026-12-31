import assert from'node:assert/strict';import{execFileSync}from'node:child_process';import{mkdir,writeFile}from'node:fs/promises';import{resolve}from'node:path';import{fileURLToPath}from'node:url';
import{operatorClient}from'../operator/client.mjs';import{seed,waitRow}from'./operator-seed.mjs';
import{Client,Connection}from'@temporalio/client';
const root=fileURLToPath(new URL('../../',import.meta.url)),folder=resolve(root,'.artifacts/runtime-fixture');await mkdir(folder,{recursive:true});
const client=operatorClient('http://127.0.0.1:8091');const checks=[];let connection;
const count=op=>fetch(`http://127.0.0.1:8092/stats/tenant-a/${op}`).then(r=>r.json());
const docker=(...args)=>execFileSync('docker',['compose','-f',resolve(root,'compose.runtime.yaml'),'-f',resolve(root,'runtime-fixture/compose.operator.yaml'),'--profile','runtime',...args],{cwd:root,encoding:'utf8',timeout:60000});
try{
 assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
 const batch=await seed(),initial=await client.inbox(batch.batchId);assert.equal(initial.items.length,3);assert.deepEqual(initial.items.map(r=>r.state).sort(),['needs_evidence','outcome_unknown','ready']);
 for(const row of initial.items){assert(row.owner&&row.nextAction&&row.evidence.length);assert(row.processingMs>0);}
 assert.equal(initial.metrics.completions,0);assert.equal(initial.metrics.safeStops,2);
 checks.push({id:'three-operator-routes-with-evidence-owner-and-safe-actions',pass:true,initialMetrics:initial.metrics});
 docker('restart','worker');const restored=await client.inbox(batch.batchId);assert.deepEqual(restored.items.map(r=>[r.id,r.expected]),initial.items.map(r=>[r.id,r.expected]));
 connection=await Connection.connect({address:'127.0.0.1:7239'});const temporal=new Client({connection});
 for(const row of restored.items){const state=await temporal.workflow.getHandle('isnt-fixture/tenant-a/'+row.id).query('operatorSnapshot');assert.equal(state.digest,row.expected.digest);assert.equal(state.state,row.state);}
 checks.push({id:'same-inbox-and-authoritative-state-after-worker-restart-reconnect',pass:true,ids:restored.items.map(r=>r.id)});
 const missing=restored.items.find(r=>r.state==='needs_evidence');const stop=await client.command(missing,'approve');assert.equal(stop.status,'rejected');assert.equal(stop.reason,'evidence_or_reconciliation_required');assert.deepEqual(await count(missing.operationId),{effects:0,dispatches:0});
 const ready=restored.items.find(r=>r.state==='ready');const edit=await client.command(ready,'revise_document');assert.equal(edit.status,'applied');let fresh=await waitRow(batch.batchId,ready.id,'ready');assert.equal(fresh.inputRevision,2);
 const stale=await client.command(ready,'approve');assert.equal(stale.status,'rejected');assert.equal(stale.reason,'stale_revision');assert.deepEqual(await count(fresh.operationId),{effects:0,dispatches:0});
 const forged={...fresh,expected:{...fresh.expected,inputRevision:1}};assert.equal((await client.command(forged,'approve')).reason,'stale_revision');
 const forgedEvidence={...fresh,expected:{...fresh.expected,inputDigest:'0'.repeat(64)}};assert.equal((await client.command(forgedEvidence,'approve')).reason,'stale_revision');assert.deepEqual(await count(fresh.operationId),{effects:0,dispatches:0});
 assert.equal((await client.command(fresh,'approve')).status,'applied');await waitRow(batch.batchId,ready.id,'completed');assert.deepEqual(await count(ready.operationId),{effects:0,dispatches:0});assert.deepEqual(await count(fresh.operationId),{effects:1,dispatches:1});
 checks.push({id:'temporal-rejects-stale-row-and-forged-input-revision',pass:true,staleCommandId:stale.commandId,oldEffect:await count(ready.operationId),freshEffect:await count(fresh.operationId)});
 const unknown=restored.items.find(r=>r.state==='outcome_unknown');assert.deepEqual(await count(unknown.operationId),{effects:1,dispatches:1});assert.equal((await client.command(unknown,'approve')).status,'rejected');
 assert.equal((await client.command(unknown,'reconcile')).reason,'reconciled_by_receipt');assert.deepEqual(await count(unknown.operationId),{effects:1,dispatches:1});checks.push({id:'unknown-routes-to-read-only-reconciliation-with-no-redispatch',pass:true,destination:await count(unknown.operationId)});
 const documentBatch=crypto.randomUUID(),document=await client.create(documentBatch,'revised_document');const first=await waitRow(documentBatch,document.id,'ready');await client.command(first,'revise_document');fresh=await waitRow(documentBatch,document.id,'ready');assert.equal((await client.command(first,'approve')).reason,'stale_revision');await client.command(fresh,'approve');await waitRow(documentBatch,document.id,'completed');assert.deepEqual(await count(fresh.operationId),{effects:1,dispatches:1});checks.push({id:'neutral-revised-document-same-headless-lifecycle',pass:true,documentId:document.id,metrics:(await client.inbox(documentBatch)).metrics});
 const final=await client.inbox(batch.batchId);assert.equal(final.metrics.completions,1);assert.equal(final.metrics.safeStops,1);assert.equal(final.metrics.reconciled,1);assert(final.metrics.decisionTiming.review_wait_ms>0);
 const display=await seed(); // Fresh, explicitly separate examples for the browser/user.
 assert.equal((await fetch('http://127.0.0.1:8088')).status,200);
 await writeFile(resolve(folder,'operator.json'),JSON.stringify({passed:true,mode:'synthetic-operator-acceptance',checks,batchId:batch.batchId,initial:initial.metrics,final:final.metrics,display,zeroDuplicateEffects:true,decisionTiming:'UI client interval instrumented; automation is not a human timing study',limits:['Single local restart/reconnect trial','Public fixture identity; no production auth/RLS','No races/load/restore/fleet qualification']},null,2)+'\n');console.log(JSON.stringify({passed:true,checks:checks.length,url:display.url}));
}catch(e){console.error(e);await writeFile(resolve(folder,'operator.json'),JSON.stringify({passed:false,checks,error:'operator_acceptance_failed'},null,2)+'\n');process.exitCode=1;}finally{await connection?.close();}
