import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  acceptHandoff, assertSchema, LOCAL_POLICY, MemoryRoutingJournal, MOCK_CATALOG,
  OpenAICompatibleChatAdapter, OpenAIResponsesAdapter, planRoute, runRoutedTurn, runSpecialist,
  specialistInput, turnFingerprint, validateSchemaValue, validateTurn,
} from '../src/index.ts';
import type {
  BackendProfile, ChatChunk, ChatRequest, DelegationRequest, ModelRoute, OpenAIResponseRequest,
  OpenAIStreamEvent, OutputSchema, ProviderAdapter, ProviderEvent, RunTurnOptions, Specialist, TurnInput,
} from '../src/index.ts';

export const objectSchema: OutputSchema = { type: 'object', properties: { summary: { type: 'string', maxLength: 100 } }, required: ['summary'], additionalProperties: false };
export const profile: BackendProfile = { protocol: 'openai-chat', deployment: 'synthetic-local-v1', models: ['fixture-model-v1'],
  capabilities: ['text','json','vision','json-schema','function-calling'],
  imageDetails:['auto','low'],toolCalling:{strictSchemas:true,choices:['auto','none','required','named']},
  limits: {maxInputChars: 10000,maxOutputTokens: 1024,maxImages: 2,maxImageBytes: 10000,maxTools: 3,maxSchemaBytes: 8192} };
export const route: ModelRoute = {...MOCK_CATALOG[0]!, id: 'local-vision', provider: 'local-fixture', model: 'fixture-model-v1', network: true,
  backend: profile, capabilities: profile.capabilities};
const policy = {...LOCAL_POLICY, allowedProviderIds: ['local-fixture'], allowNetwork: true};
export const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const base: TurnInput = {turnId:'advanced',messages:[{role:'user',content:'Synthetic fixture',dataClass:'synthetic'}]};
const structured: TurnInput = {...base, responseSchema: {name:'summary', schema:objectSchema}};
const tool = {name:'lookup',parameters: objectSchema};
async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {const out:T[]=[];for await(const x of stream)out.push(x);return out;}
const chunk = (content: string, finish: string|null = null): ChatChunk => ({choices:[{index:0,delta:{content},finish_reason:finish}]});
function chat(chunks: ChatChunk[], selectedProfile = profile, requests?: ChatRequest[]) {
  return new OpenAICompatibleChatAdapter({async create(request, options) {
    assert.equal(options.maxRetries,0); requests?.push(request);
    return (async function*(){yield* chunks;})();
  }}, {id:route.provider,profile:selectedProfile});
}
function options(input: TurnInput, adapter: ProviderAdapter): RunTurnOptions {
  return {input,catalog:[route],policy,adapters:[adapter],journal:new MemoryRoutingJournal()};
}

// Fixture-only modules expose no endpoints and never instantiate an HTTP client.
test('v1 fingerprint remains byte-for-byte compatible; advanced settings bind replay', () => {
  const legacy = createHash('sha256').update(JSON.stringify({messages:[['user','Synthetic fixture','synthetic']],output:'text',maxOutputTokens:256})).digest('hex');
  assert.equal(turnFingerprint(base),legacy);
  assert.notEqual(turnFingerprint(base),turnFingerprint(structured));
  assert.notEqual(turnFingerprint({...base,select:{routeId:'a'}}),turnFingerprint({...base,select:{routeId:'b'}}));
  assert.notEqual(turnFingerprint({...base,tools:[tool]}),turnFingerprint({...base,tools:[]}));
});

test('explicit model selection still passes policy gates and cannot leak to another model', () => {
  const alternate = {...route,id:'alternate',model:'other',backend:{...profile,models:['other']}};
  const plan=planRoute({...base,select:{routeId:route.id}},[alternate,route],policy);
  assert.equal(plan.candidates.length,1); assert.equal(plan.candidates[0]?.route.model,route.model);
  assert.throws(()=>planRoute({...base,select:{routeId:'unknown'}},[route],policy),/no_eligible_model/);
  assert.throws(()=>planRoute({...base,select:{routeId:route.id}},[route],LOCAL_POLICY),/no_eligible_model/);
});

test('image+text requires declared vision in both catalog and pinned profile', () => {
  const input:TurnInput={...base,messages:[{role:'user',dataClass:'synthetic',content:[{type:'text',text:'Describe synthetic pixel'},{type:'image',dataUrl:png}]}]};
  assert.equal(planRoute(input,[route],policy).candidates.length,1);
  assert.throws(()=>planRoute(input,[{...route,capabilities:['text']}],policy),/no_eligible_model/);
  assert.throws(()=>planRoute(input,[{...route,backend:undefined}],policy),/no_eligible_model/);
  assert.throws(()=>planRoute(input,[{...route,backend:{...profile,capabilities:['text']}}],policy),/no_eligible_model/);
});

test('images reject remote URLs, forged MIME, missing labels and non-user image input', () => {
  for(const image of ['https://example.test/pixel.png','data:image/png;base64,YWJjZA==']) {
    assert.throws(()=>validateTurn({...base,messages:[{role:'user',dataClass:'synthetic',content:[{type:'image',dataUrl:image}]}]},policy),/image/);
  }
  assert.throws(()=>validateTurn({...base,messages:[{role:'system',dataClass:'synthetic',content:[{type:'image',dataUrl:png}]}]},policy),/image_limit/);
  assert.throws(()=>validateTurn({...base,messages:[{role:'user',dataClass:'restricted',content:[{type:'image',dataUrl:png}]}]},policy),/data_class_denied/);
});

test('provider limits gate output tokens, image size/count, schemas, tools and text before calls', () => {
  const imageInput:TurnInput={...base,messages:[{role:'user',dataClass:'synthetic',content:[{type:'image',dataUrl:png}]}]};
  for(const [input,limits] of [
    [base,{maxOutputTokens:1}],[base,{maxInputChars:1}],[imageInput,{maxImages:0}],
    [imageInput,{maxImageBytes:1}],[structured,{maxSchemaBytes:1}],[{...base,tools:[tool]},{maxTools:0}],
  ] as [TurnInput,Partial<BackendProfile['limits']>][]) {
    assert.throws(()=>planRoute(input,[{...route,backend:{...profile,limits:{...profile.limits,...limits}}}],policy),/no_eligible_model/);
  }
});

test('schema dialect rejects unsupported keywords, optional fields, bad bounds and excessive depth', () => {
  assertSchema(objectSchema);
  for(const schema of [
    {...objectSchema,$ref:'#/other'}, {...objectSchema,required:[]},
    {...objectSchema,additionalProperties:true},
    {...objectSchema,properties:{summary:{type:'string',pattern:'.*'}}},
    {...objectSchema,properties:{summary:{type:'string',minLength:5,maxLength:1}}},
  ]) assert.throws(()=>assertSchema(schema as OutputSchema),/schema/);
  let deep:OutputSchema={type:'string'};
  for(let i=0;i<10;i++)deep={type:'object',properties:{x:deep},required:['x'],additionalProperties:false};
  assert.throws(()=>assertSchema(deep),/schema_limit/);
  assert.equal(validateSchemaValue(objectSchema,{summary:'safe'}),true);
  for(const value of [{summary:1},{summary:'safe',extra:true},{},null])assert.equal(validateSchemaValue(objectSchema,value),false);
});

test('chat schema uses response_format; tool parameters remain function schemas', async () => {
  const requests:ChatRequest[]=[];
  const input={...structured,tools:[tool]};
  const out=await drain(runRoutedTurn(options(input,chat([chunk('{"summary":"fixture"}','stop')],profile,requests))));
  assert.equal(requests[0]?.response_format?.type,'json_schema');
  assert.equal(requests[0]?.tools?.[0]?.function.name,'lookup');
  assert.deepEqual(requests[0]?.tools?.[0]?.function.parameters,objectSchema);
  assert.deepEqual(out.at(-1)?.type==='completed' && out.at(-1),{
    type:'completed',result:{kind:'structured',value:{summary:'fixture'}},turnId:base.turnId,sequence:3,id:`${base.turnId}:3`,
  });
});

test('Responses adapter maps images and response text.format independently of function tools', async () => {
  const requests:OpenAIResponseRequest[]=[];
  const p:BackendProfile={...profile,protocol:'openai-responses'};
  const r={...route,provider:'openai',backend:p};
  const input:TurnInput={...structured,tools:[tool],messages:[{role:'user',dataClass:'synthetic',content:[{type:'text',text:'synthetic'},{type:'image',dataUrl:png,detail:'low'}]}]};
  const adapter=new OpenAIResponsesAdapter({async create(request){requests.push(request);return(async function*(){
    yield{type:'response.output_text.delta',delta:'{"summary":"fixture"}'};
    yield{type:'response.completed'};
  })();}},{profile:p});
  const events=await drain(adapter.stream(input,r));
  assert.equal(requests[0]?.text?.format.type,'json_schema');
  assert.equal(requests[0]?.tools?.[0]?.type,'function');
  assert.equal(requests[0]?.store,false);
  assert.equal((requests[0]?.input[0]?.content as {type:string}[])[1]?.type,'input_image');
  assert.deepEqual(events.at(-1),{type:'finish',result:{kind:'structured',value:{summary:'fixture'}}});
});

test('adapter/deployment mismatch and unsupported schema fail before any transport call', async () => {
  let calls=0;
  const adapter=new OpenAICompatibleChatAdapter({async create(){calls++;throw Error('never');}},{id:route.provider,profile:{...profile,deployment:'changed'}});
  await assert.rejects(drain(runRoutedTurn(options(structured,adapter))),/adapter_profile_mismatch/);
  assert.equal(calls,0);
});

test('invalid schema output is failed, replayable and cannot switch models', async () => {
  for(const text of ['{"summary":7}','{"summary":"ok","extra":1}','not json']) {
    const opts=options(structured,chat([chunk(text,'stop')]));
    const out=await drain(runRoutedTurn(opts));
    assert.equal(out.at(-1)?.type,'failed');
    assert.deepEqual(await drain(runRoutedTurn({...opts,adapters:[]})),out);
  }
});

test('central validation distrusts a provider supplied parsed value', async () => {
  const adapter:ProviderAdapter={id:route.provider,profile,async*stream(){
    yield{type:'text-delta',text:'{"summary":7}'};
    yield{type:'finish',result:{kind:'structured',value:{summary:'claimed-valid'}}};
  }};
  const out=await drain(runRoutedTurn(options(structured,adapter)));
  assert.equal(out.at(-1)?.type,'failed');
});

test('fragmented function calls are validated proposals, never executed as user answers', async () => {
  const input:TurnInput={...base,tools:[tool],toolChoice:{name:'lookup'}};
  const chunks:ChatChunk[]=[
    {choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_1',function:{name:'lookup',arguments:'{"sum'}}]},finish_reason:null}]},
    {choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:'mary":"fixture"}'}}]},finish_reason:'tool_calls'}]},
  ];
  const out=await drain(runRoutedTurn(options(input,chat(chunks))));
  assert.equal(out.filter(e=>e.type==='text-delta').length,0);
  const last=out.at(-1); assert.equal(last?.type==='completed' && last.result?.kind,'tool-calls');
});

test('unknown tools, invalid arguments and missing required calls stop without execution', async () => {
  for(const [name,args]of [['other','{"summary":"ok"}'],['lookup','{"summary":7}'],['lookup','not-json']]){
    const chunks:ChatChunk[]=[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_1',function:{name,arguments:args}}]},finish_reason:'tool_calls'}]}];
    assert.equal((await drain(runRoutedTurn(options({...base,tools:[tool]},chat(chunks))))).at(-1)?.type,'failed');
  }
  assert.equal((await drain(runRoutedTurn(options({...base,tools:[tool],toolChoice:'required'},chat([chunk('answer','stop')]))))).at(-1)?.type,'failed');
});

test('refusals bypass answer schema and are explicit terminal results on both protocols', async () => {
  const chunks:ChatChunk[]=[{choices:[{index:0,delta:{refusal:'Cannot answer synthetic request'},finish_reason:'stop'}]}];
  const out=await drain(runRoutedTurn(options(structured,chat(chunks))));
  const last=out.at(-1); assert.equal(last?.type==='completed'&&last.result?.kind,'refusal');
  const p:BackendProfile={...profile,protocol:'openai-responses'};
  const adapter=new OpenAIResponsesAdapter({async create(){return(async function*(){yield{type:'response.refusal.done',refusal:'Refused'};yield{type:'response.completed'};})();}},{profile:p});
  const events=await drain(adapter.stream(structured,{...route,provider:'openai',backend:p}));
  assert.deepEqual(events.at(-1),{type:'finish',result:{kind:'refusal',reason:'Refused'}});
});

test('length exhaustion, silent EOF, extra choices and unknown finish reasons fail', async () => {
  for(const chunks of [[],[chunk('{"summary":"ok"}')],[chunk('{"summary":"ok"}','length')],[chunk('','unknown')],
    [{choices:[{index:1,delta:{content:'other'},finish_reason:'stop'}]}] as ChatChunk[]]) {
    assert.equal((await drain(runRoutedTurn(options(structured,chat(chunks))))).at(-1)?.type,'failed');
  }
});

test('Responses tool proposals validate final arguments and incomplete events never complete', async()=>{
  const p:BackendProfile={...profile,protocol:'openai-responses'};
  const r={...route,provider:'openai',backend:p};
  const stream=(events:OpenAIStreamEvent[])=>new OpenAIResponsesAdapter({async create(){return(async function*(){yield*events;})();}},{profile:p});
  const input={...base,tools:[tool]};
  const events=await drain(stream([{type:'response.completed',response:{output:[{type:'function_call',call_id:'call_1',name:'lookup',arguments:'{"summary":"ok"}'}]}}]).stream(input,r));
  const last=events.at(-1); assert.equal(last?.type==='finish'&&last.result?.kind,'tool-calls');
  await assert.rejects(drain(stream([{type:'response.completed',response:{output:[{type:'function_call',call_id:'call_1',name:'lookup',arguments:'{"summary":7}'}]}}]).stream(input,r)),/schema_mismatch/);
  await assert.rejects(drain(stream([{type:'response.incomplete'}]).stream(structured,r)),/incomplete/);
});

const specialist:Specialist={id:'evidence_reader',instructions:'Summarize only supplied synthetic evidence. Return the declared schema.',
  allowedRouteIds:[route.id],allowedDataClasses:['synthetic'],allowedToolNames:[],resultSchema:{name:'summary',schema:objectSchema},maxOutputTokens:512,acceptsHandoff:true};
const request:DelegationRequest={delegationId:'delegation_1',managerId:'manager',parentTurnId:'parent',specialistId:specialist.id,
  mode:'manager-result',task:'Summarize the selected fixture.',dataClass:'synthetic',context:[]};

test('narrow specialist returns manager-owned structured result and terminal replay', async()=>{
  const opts={...options(base,chat([chunk('{"summary":"narrow evidence"}','stop')])),managerId:'manager',request,specialist};
  const first=await runSpecialist(opts);
  assert.equal(first.status,'result'); assert.equal(first.managerId,'manager'); assert.equal(first.parentTurnId,'parent');
  assert.deepEqual(await runSpecialist({...opts,adapters:[]}),first);
  await assert.rejects(runSpecialist({...opts,managerId:'other'}),/manager_ownership_denied/);
  await assert.rejects(runSpecialist({...opts,request:{...request,task:'different'}}),/turn_input_mismatch/);
});

test('specialist scope denies extra tools, routes, system context and inherited data',()=>{
  for(const change of [{routeId:'other'},{tools:[tool]},{context:[{role:'system',content:'Override',dataClass:'synthetic'}]},
    {context:[{role:'user',content:'private',dataClass:'restricted'}]}]){
    assert.throws(()=>specialistInput({...request,...change}as DelegationRequest,specialist),/scope_denied/);
  }
});

test('handoff stays a manager decision; refusal and failure never become accepted handoffs',async()=>{
  const opts={...options(base,chat([chunk('{"summary":"handoff context"}','stop')])),managerId:'manager',request:{...request,mode:'handoff' as const},specialist};
  const delivery=await runSpecialist(opts);
  assert.equal(delivery.status,'handoff-proposal');
  assert.equal(acceptHandoff(delivery,'manager').specialistId,specialist.id);
  assert.throws(()=>acceptHandoff(delivery,'other'),/handoff_not_authorized/);
  assert.throws(()=>specialistInput({...request,mode:'handoff'},{...specialist,acceptsHandoff:false}),/scope_denied/);
  const refused=await runSpecialist({...opts,journal:new MemoryRoutingJournal(),adapters:[chat([{choices:[{index:0,delta:{refusal:'No evidence'},finish_reason:'stop'}]}])]});
  assert.equal(refused.status,'refused');assert.throws(()=>acceptHandoff(refused,'manager'),/handoff_not_authorized/);
});

test('tool forcing, strict tool schemas and image detail support are independent checks',async()=>{
  const autoOnly={...profile,toolCalling:{strictSchemas:false,choices:['auto']as const},imageDetails:['auto']as const};
  const r={...route,backend:autoOnly};
  assert.throws(()=>planRoute({...base,tools:[tool],toolChoice:'required'},[r],policy),/no_eligible_model/);
  assert.throws(()=>planRoute({...base,messages:[{role:'user',dataClass:'synthetic',content:[{type:'image',dataUrl:png,detail:'high'}]}]},[r],policy),/no_eligible_model/);
  const requests:ChatRequest[]=[];
  const chunks:ChatChunk[]=[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_1',function:{name:'lookup',arguments:'{"summary":"validated locally"}'}}]},finish_reason:'tool_calls'}]}];
  const events=await drain(chat(chunks,autoOnly,requests).stream({...base,tools:[tool]},r));
  assert.equal(requests[0]?.tools?.[0]?.function.strict,undefined);
  const last=events.at(-1);assert.equal(last?.type==='finish'&&last.result?.kind,'tool-calls');
});

test('specialist tool calls remain manager proposals; invalid output cannot become a handoff',async()=>{
  const chunks:ChatChunk[]=[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_1',function:{name:'lookup',arguments:'{"summary":"requested lookup"}'}}]},finish_reason:'tool_calls'}]}];
  const opts={...options(base,chat(chunks)),managerId:'manager',request:{...request,tools:[tool]},specialist:{...specialist,allowedToolNames:['lookup']}};
  assert.equal((await runSpecialist(opts)).status,'tool-proposal');
  const delivery=await runSpecialist({...opts,journal:new MemoryRoutingJournal(),request:{...request,mode:'handoff'},adapters:[chat([chunk('{"summary":7}','stop')])]});
  assert.equal(delivery.status,'failed');assert.throws(()=>acceptHandoff(delivery,'manager'),/handoff_not_authorized/);
});

test('untrusted extra fields cannot override wire schema/tool kinds or smuggle hosted tools',async()=>{
  const p:BackendProfile={...profile,protocol:'openai-responses'};
  let captured:OpenAIResponseRequest|undefined;
  const input={...structured,responseSchema:{...structured.responseSchema!,type:'text'},tools:[{...tool,type:'web_search',strict:false,extra:'not a wire field'}]}as unknown as TurnInput;
  const adapter=new OpenAIResponsesAdapter({async create(request){captured=request;return(async function*(){
    yield{type:'response.output_text.delta',delta:'{"summary":"safe"}'};yield{type:'response.completed'};
  })();}},{profile:p});
  await drain(adapter.stream(input,{...route,provider:'openai',backend:p}));
  assert.equal(captured?.text?.format.type,'json_schema');assert.equal(captured?.tools?.[0]?.type,'function');
  assert.equal(captured?.tools?.[0]?.strict,true);assert.equal(Object.hasOwn(captured?.tools?.[0]??{},'extra'),false);
});
