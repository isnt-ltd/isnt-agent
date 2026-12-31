import { readFile } from 'node:fs/promises';
import type { Session } from '@isnt/contracts';
export interface Fixture { id: string; input: string; required: string[]; forbidden: string[] }
export interface Check { id: string; pass: boolean; detail: string }
export interface WireEvent { id: number; event: string; data: Record<string, unknown> }
export function gradeOutput(fixture: Fixture, output: string): Check {
  const normalized = output.toLowerCase();
  const missing = fixture.required.filter(s => !normalized.includes(s.toLowerCase()));
  const forbidden = fixture.forbidden.filter(s => normalized.includes(s.toLowerCase()));
  return {id:fixture.id,pass:!missing.length&&!forbidden.length,detail:missing.length||forbidden.length ? `Missing: ${missing.join(', ')}; forbidden: ${forbidden.join(', ')}` : 'Required evidence boundary present; forbidden claims absent.'};
}
export function localBase(value: string): string {
  const url=new URL(value);
  if (url.protocol!=='http:' || !['localhost','127.0.0.1','[::1]'].includes(url.hostname) || url.username || url.password || url.pathname!=='/' || url.search || url.hash) throw new Error('Evals require a credential-free loopback HTTP origin.');
  return url.origin;
}
export async function runEvals(baseUrl='http://127.0.0.1:3001'): Promise<Check[]> {
  const base=localBase(baseUrl), checks: Check[]=[];
  async function call(path:string, body?:unknown, expected=200):Promise<any> {
    const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15_000)});
    if(r.status!==expected) throw new Error(`${path}: expected ${expected}, got ${r.status}`);
    return r.json();
  }
  const config=await call('/api/config');
  if(config.mode!=='deterministic'||config.persistence!=='postgres'||config.reviewEnabled!==true) throw new Error('Evals need deterministic mode, Postgres and REVIEW_ENABLED=true.');
  const {id:sessionId}=await call('/api/sessions',{},201);
  const fixtures=JSON.parse(await readFile(new URL('../fixtures/cases.json',import.meta.url),'utf8')) as Fixture[];
  let counter=0;
  const turn=async(message:string,requestId=`eval-${++counter}`)=>call(`/api/sessions/${sessionId}/turns`,{message,requestId},202) as Promise<{id:string}>;
  const snapshot=async()=>call(`/api/sessions/${sessionId}`) as Promise<Session>;
  const saved=async(id:string)=>{const value=(await snapshot()).turns.find(t=>t.id===id);if(!value)throw new Error('Turn absent from persisted snapshot');return value;};
  const add=(id:string,pass:boolean,detail:string)=>checks.push({id,pass,detail});
  for(const fixture of fixtures){
    const {id}=await turn(fixture.input);
    await readEvents(base,id);
    checks.push(gradeOutput(fixture,(await saved(id)).output));
  }
  // Exact retry uses the original turn; changed payload must conflict.
  const message='Synthetic replay with a stable request id',requestId='eval-replay';
  const original=await turn(message,requestId);
  const retry=await call(`/api/sessions/${sessionId}/turns`,{message,requestId});
  add('turn-replay',original.id===retry.id,'Identical request returns the original turn id.');
  await call(`/api/sessions/${sessionId}/turns`,{message:'Changed synthetic input',requestId},409);
  add('turn-conflict',true,'Reusing a request id with changed input returns 409.');
  await readEvents(base,original.id);

  // Disconnect after a real delta, then resume while work continues.
  const streaming=await turn('[slow] Synthetic reconnect stream '+ 'catalog note '.repeat(400));
  const first=await readEvents(base,streaming.id,0,true);
  const disconnectedStatus=(await saved(streaming.id)).status;
  const rest=await readEvents(base,streaming.id,first.at(-1)!.id);
  const all=[...first,...rest];
  const text=all.filter(e=>e.event==='delta').map(e=>e.data.text).join('');
  add('sse-resume',disconnectedStatus==='running'&&all.every((e,i)=>i===0||e.id>all[i-1].id)&&text===(await saved(streaming.id)).output&&first.some(e=>e.event==='delta')&&rest.some(e=>e.event==='delta'),'Disconnect + resume reconstructs persisted output with strictly increasing ids.');

  const proposed=await turn('[review] Propose a synthetic catalog update');
  const pending=await readEvents(base,proposed.id);
  const proposal=await saved(proposed.id);
  add('review-boundary',pending.some(e=>e.event==='review_required')&&!pending.some(e=>e.event==='delta')&&proposal.status==='awaiting_review'&&proposal.output==='','No output is generated before the review decision.');
  const rejection={decision:'reject',requestId:'eval-reject'};
  await call(`/api/turns/${proposed.id}/review`,rejection);
  await call(`/api/turns/${proposed.id}/review`,rejection);
  await call(`/api/turns/${proposed.id}/review`,{decision:'approve',requestId:'eval-reject'},409);
  add('review-reject-replay',(await saved(proposed.id)).status==='cancelled','Reject is repeatable; conflicting approve returns 409.');
  const corrected=await turn('[review] Corrected synthetic catalog proposal with verified notes');
  const correctedPending=await readEvents(base,corrected.id);
  const approval={decision:'approve',requestId:'eval-approve'};
  await call(`/api/turns/${corrected.id}/review`,approval);
  await call(`/api/turns/${corrected.id}/review`,approval);
  await readEvents(base,corrected.id,correctedPending.at(-1)!.id);
  const approved=await saved(corrected.id);
  add('review-correct-approve',approved.status==='completed'&&approved.review?.status==='approved'&&approved.output.length>0,'Corrected input is a new proposal; repeat approval completes once.');
  const failing=await turn('[fail] Synthetic terminal error');
  const failureEvents=await readEvents(base,failing.id);
  add('failure-terminal',(await saved(failing.id)).status==='failed'&&failureEvents.some(e=>e.event==='error'),'Synthetic failure persists a terminal error.');
  const cancellable=await turn('[slow] Synthetic stop '+ 'note '.repeat(1500));
  const beforeStop=await readEvents(base,cancellable.id,0,true);
  await call(`/api/turns/${cancellable.id}/cancel`,{});
  const stopped=await saved(cancellable.id);
  add('stop-vs-disconnect',stopped.status==='cancelled'&&beforeStop.some(e=>e.event==='delta'),'Explicit cancel persists cancelled; the earlier disconnect test continued to completion.');
  const routed=(await saved(original.id)).route;
  add('persisted-local-route',routed?.provider==='mock'&&Boolean(routed?.model)&&Boolean(routed?.policyVersion),'Trusted runtime pins the selected local model and policy in Postgres before generation.');
  // Host-owned synthetic tool commands exercise the actual agent dispatch seam.
  const toolFixtures=JSON.parse(await readFile(new URL('../fixtures/tools.json',import.meta.url),'utf8')) as {id:string;command:string;toolName:string;resultKind:string}[];
  const resultData=(events:WireEvent[])=>{
    const result=events.find(e=>e.event==='tool_result')?.data.result as Record<string,unknown>|undefined;
    return (result?.data ?? result) as Record<string,unknown>|undefined;
  };
  if(config.toolsEnabled===true){
    for(const fixture of toolFixtures){
      const key=`eval-${fixture.id}`;
      const submitted=await turn(fixture.command,key);
      const events=await readEvents(base,submitted.id);
      const replayed=await call(`/api/sessions/${sessionId}/turns`,{message:fixture.command,requestId:key});
      const replayEvents=await readEvents(base,replayed.id);
      const requested=events.find(e=>e.event==='tool_requested');
      const data=resultData(events);
      add(fixture.id,events.filter(e=>e.event==='tool_started').length===1&&events.filter(e=>e.event==='tool_result').length===1&&requested?.data.toolName===fixture.toolName&&data?.kind===fixture.resultKind,'Allowlisted tool executes through the agent and emits one structured result.');
      add(`${fixture.id}-replay`,replayed.id===submitted.id&&JSON.stringify(events)===JSON.stringify(replayEvents),'Exact POST retry and SSE replay preserve the same tool event log.');
      if(fixture.toolName==='demo_lookup')add('tool-lookup-synthetic-only',data?.source==='synthetic'&&data?.count===3,'Database lookup returns only three seeded ready rows.');
      if(fixture.toolName==='compare_screenshots')add('tool-compare-generated-pixels',data?.changedPixels===1&&data?.totalPixels===16,'Generated PNG fixture changes exactly one of sixteen pixels.');
      counter++; // Explicit tool request keys bypass the default-key counter.
    }
    for(const [id,command] of [['tool-refuse-unknown','/tool arbitrary_remote_action'],['tool-refuse-arguments','/tool ocr_document https://example.invalid/private.pdf']]){
      const submitted=await turn(command);
      const events=await readEvents(base,submitted.id);
      add(id,events.some(e=>e.event==='tool_refused'&&typeof e.data.code==='string')&&!events.some(e=>e.event==='tool_started'||e.event==='tool_result')&&(await saved(submitted.id)).status==='completed','Unknown names and dynamic arguments are deliberately refused before execution.');
    }
    const rejectedOcr=await turn('/tool ocr_document');
    const requestEvents=await readEvents(base,rejectedOcr.id);
    const request=requestEvents.find(e=>e.event==='tool_requested');
    add('tool-ocr-review-boundary',request?.data.requiresReview===true&&requestEvents.some(e=>e.event==='review_required')&&!requestEvents.some(e=>e.event==='tool_started'||e.event==='tool_result')&&(await saved(rejectedOcr.id)).status==='awaiting_review','OCR proposal is recorded before review; no OCR processing starts.');
    await call(`/api/turns/${rejectedOcr.id}/review`,{decision:'reject',requestId:'eval-ocr-reject'});
    const rejectedEvents=await readEvents(base,rejectedOcr.id,requestEvents.at(-1)!.id);
    add('tool-ocr-reject',(await saved(rejectedOcr.id)).status==='cancelled'&&!rejectedEvents.some(e=>e.event==='tool_started'||e.event==='tool_result'),'Reject prevents OCR processing.');
    const acceptedOcr=await turn('/tool ocr_document');
    const proposal=await readEvents(base,acceptedOcr.id);
    const approvedProposal=proposal.find(e=>e.event==='tool_requested');
    const pendingOcr=await saved(acceptedOcr.id);
    add('tool-review-input-binding',typeof approvedProposal?.data.inputDigest==='string'&&pendingOcr.review?.inputDigest===approvedProposal.data.inputDigest&&pendingOcr.tool?.inputDigest===approvedProposal.data.inputDigest,'Review and public proposal are bound to the recorded normalized tool input.');
    const approval={decision:'approve',requestId:'eval-ocr-approve'};
    await call(`/api/turns/${acceptedOcr.id}/review`,approval);
    await call(`/api/turns/${acceptedOcr.id}/review`,approval);
    const completion=await readEvents(base,acceptedOcr.id,proposal.at(-1)!.id);
    const allOcr=[...proposal,...completion];
    const ocrData=resultData(allOcr);
    add('tool-ocr-approved-once',completion.filter(e=>e.event==='tool_started').length===1&&completion.filter(e=>e.event==='tool_result').length===1&&ocrData?.kind==='ocr-document'&&String(ocrData?.text).trim()==='LOCAL DEMO'&&(await saved(acceptedOcr.id)).status==='completed','Repeated approval processes the recorded generated OCR proposal once and returns LOCAL DEMO.');
    const ocrReplay=await readEvents(base,acceptedOcr.id,proposal.at(-1)!.id);
    add('tool-ocr-replay',JSON.stringify(ocrReplay)===JSON.stringify(completion),'Approved OCR results replay from persisted events with unchanged ids and payloads.');
  } else {
    const disabled=await turn('/tool demo_lookup');
    const events=await readEvents(base,disabled.id);
    add('tools-disabled',events.some(e=>e.event==='tool_refused')&&!events.some(e=>e.event==='tool_started'),'Disabled tools refuse execution explicitly.');
  }
  const publicSnapshot=JSON.stringify(await snapshot());
  add('tool-inputs-remain-private',!publicSnapshot.includes('\"base64\"')&&!publicSnapshot.includes('\"call\"'),'Session snapshots expose bounded tool metadata/results, without private input calls or image bytes.');
  const fallback=await turn('[fallback] Synthetic safe pre-stream fallback');
  const fallbackEvents=await readEvents(base,fallback.id);
  const fallbackSaved=await saved(fallback.id);
  add('durable-local-fallback',fallbackSaved.status==='completed'&&fallbackSaved.route?.routeId==='mock-fast'&&fallbackEvents.some(e=>e.event==='route_selected'&&e.data.attempt===2),'Known pre-stream mock failure selects the second pinned local route with a persisted attempt.');
  add('persisted-history',(await snapshot()).turns.length===counter+1,'Session snapshot contains every unique turn, including rejected and failed turns.');
  return checks;
}
/** Minimal fetch SSE consumer, cursor is per turn. Cancelling the reader is not cancelling work. */
export async function readEvents(base:string,turnId:string,after=0,firstDeltaOnly=false):Promise<WireEvent[]> {
  const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),15_000);
  const events: WireEvent[]=[];
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  try {
    const response=await fetch(`${base}/api/turns/${turnId}/events?after=${after}`,{signal:controller.signal});
    if(!response.ok||!response.body)throw new Error(`SSE HTTP ${response.status}`);
    reader=response.body.getReader();
    const decoder=new TextDecoder();let buffer='';
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      buffer+=decoder.decode(value,{stream:true}).replace(/\r\n/g,'\n');
      let end:number;
      while((end=buffer.indexOf('\n\n'))>=0){
        const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
        const lines=frame.split('\n'), id=lines.find(l=>l.startsWith('id:'))?.slice(3).trim(),event=lines.find(l=>l.startsWith('event:'))?.slice(6).trim();
        const data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
        if(!id||!event||!data)continue;
        events.push({id:Number(id),event,data:JSON.parse(data)});
        if((firstDeltaOnly&&event==='delta')||['completed','error','review_required'].includes(event))return events;
      }
    }
    return events;
  } finally {clearTimeout(timer);await reader?.cancel().catch(()=>{});controller.abort();}
}
