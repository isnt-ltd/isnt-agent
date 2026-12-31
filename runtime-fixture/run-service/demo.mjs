import {parseArgs} from 'node:util';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {runClient} from './client.mjs';
const {values}=parseArgs({options:{entry:{type:'string',default:'chat'},workflow:{type:'string',default:'synthetic-update'},'request-id':{type:'string'},approve:{type:'boolean',default:false}}});
if(!['chat','headless'].includes(values.entry)||!['synthetic-update','document-review'].includes(values.workflow))throw new Error('unsupported_demo_selection');
const client=runClient('http://127.0.0.1:8095',{entry:values.entry});
const command={version:1,requestId:values['request-id']??randomUUID(),workflow:values.workflow,input:values.workflow==='synthetic-update'?{value:'SYNTHETIC shared run demo',scenario:'normal'}:{fixture:'ready'}};
const receipt=await client.submit(command);let snapshot;
async function wait(predicate){for(let i=0;i<300;i++){snapshot=await client.get(receipt.id);if(predicate(snapshot))return;await pause(100);}throw new Error('demo_timeout');}
await wait(s=>s.status==='awaiting_review'||s.terminal);
if(values.approve&&!snapshot.terminal){
  const decision=snapshot.review.kind==='review'?{version:1,type:'review.decide',requestId:receipt.id,proposalDigest:snapshot.review.proposalDigest,decision:'approve'}:{version:1,requestId:receipt.id,action:'approve',expected:snapshot.review.expected};
  await client.command(receipt.id,decision,'reviewer-a');await wait(s=>s.terminal);
}
console.log(JSON.stringify({requestId:command.requestId,entry:values.entry,receipt,snapshot},null,2));
