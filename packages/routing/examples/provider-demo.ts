import {
  acceptHandoff, createCompatibleChatHttpTransport, createResponsesHttpTransport, LOCAL_POLICY, MemoryRoutingJournal, MOCK_CATALOG, OpenAICompatibleChatAdapter,
  OpenAIResponsesAdapter, runRoutedTurn, runSpecialist,
} from '../src/index.ts';
import type { BackendProfile, ModelRoute, OutputSchema, Specialist, TurnInput } from '../src/index.ts';

// Pure synthetic transport demonstration; creates no HTTP client and opens no ports.
const schema:OutputSchema={type:'object',properties:{summary:{type:'string'}},required:['summary'],additionalProperties:false};
const profile:BackendProfile={protocol:'openai-chat',deployment:'synthetic-demo-v1',models:['synthetic-vision-v1'],
  capabilities:['text','json','vision','json-schema'],imageDetails:['auto'],
  limits:{maxInputChars:4096,maxOutputTokens:512,maxImages:1,maxImageBytes:1024,maxTools:0,maxSchemaBytes:4096}};
const route:ModelRoute={...MOCK_CATALOG[0]!,id:'synthetic-local',provider:'local-demo',model:profile.models[0]!,network:true,capabilities:profile.capabilities,backend:profile};
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const input:TurnInput={turnId:'synthetic-image-schema',messages:[{role:'user',dataClass:'synthetic',content:[{type:'text',text:'Describe this synthetic pixel fixture.'},{type:'image',dataUrl:png}]}],responseSchema:{name:'summary',schema}};
let chatCalls=0,responsesCalls=0;
const local=new OpenAICompatibleChatAdapter(createCompatibleChatHttpTransport({
  endpoint:'http://127.0.0.1:9999/v1/chat/completions',allowedOrigin:'http://127.0.0.1:9999',
  fetch:async(_url,init)=>{
    chatCalls++;const request=JSON.parse(init!.body as string);if(!request.response_format)throw Error('Missing schema');
    const payload={choices:[{index:0,delta:{content:'{"summary":"Synthetic one-pixel fixture; no semantic inference performed."}'},finish_reason:'stop'}]};
    return new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
  },
}),{id:route.provider,profile});
const journal=new MemoryRoutingJournal();
const opts={input,catalog:[route],policy:{...LOCAL_POLICY,allowNetwork:true,allowedProviderIds:[route.provider]},adapters:[local],journal};
for await(const event of runRoutedTurn(opts))if(event.type==='completed')console.log(JSON.stringify({example:'compatible-image-schema',result:event.result}));
const beforeReplay=chatCalls;
for await(const _event of runRoutedTurn({...opts,adapters:[]})) { /* saved terminal events */ }
console.log(JSON.stringify({example:'replay',providerCalls:chatCalls-beforeReplay}));

const remoteProfile:BackendProfile={...profile,protocol:'openai-responses'};
const remoteRoute={...route,id:'synthetic-responses',provider:'openai',backend:remoteProfile};
const remote=new OpenAIResponsesAdapter(createResponsesHttpTransport({
  endpoint:'https://provider.test/v1/responses',allowedOrigin:'https://provider.test',fetch:async()=>{
    responsesCalls++;
    const delta={type:'response.output_text.delta',delta:'{"summary":"Synthetic Responses mapping."}'};
    return new Response(`data: ${JSON.stringify(delta)}\n\ndata: {"type":"response.completed"}\n\n`,{headers:{'content-type':'text/event-stream'}});
  },
}),{profile:remoteProfile});
for await(const event of runRoutedTurn({...opts,input:{...input,turnId:'synthetic-responses'},catalog:[remoteRoute],adapters:[remote],journal:new MemoryRoutingJournal(),policy:{...opts.policy,allowedProviderIds:['openai']}}))
  if(event.type==='completed')console.log(JSON.stringify({example:'responses-image-schema',result:event.result}));

const specialist:Specialist={id:'pixel_reader',instructions:'Summarize only supplied synthetic image evidence.',allowedRouteIds:[route.id],allowedDataClasses:['synthetic'],allowedToolNames:[],resultSchema:{name:'summary',schema},maxOutputTokens:256,acceptsHandoff:true};
const delivery=await runSpecialist({...opts,managerId:'manager',specialist,
  request:{delegationId:'pixel_review',managerId:'manager',parentTurnId:'parent',specialistId:specialist.id,mode:'handoff',task:'Prepare narrow synthetic image context.',dataClass:'synthetic',context:input.messages}});
console.log(JSON.stringify({example:'specialist',status:delivery.status,owner:delivery.managerId}));
if(delivery.status==='handoff-proposal')console.log(JSON.stringify({example:'manager-accepted-record',handoff:acceptHandoff(delivery,'manager')}));
console.log(JSON.stringify({syntheticTransportCalls:{chat:chatCalls,responses:responsesCalls},realBackendCalls:0}));
