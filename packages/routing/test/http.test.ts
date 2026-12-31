import assert from 'node:assert/strict';
import {test} from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {createCompatibleChatHttpTransport,createResponsesHttpTransport} from '../src/index.ts';
import type {OpenAIResponseRequest, HttpTransportTiming, ChatRequest} from '../src/index.ts';

const request:OpenAIResponseRequest={model:'synthetic-model',input:[{role:'user',content:'Synthetic fixture'}],stream:true,store:false,max_output_tokens:10};
const call={maxRetries:0 as const,timeout:1000};
const endpoint='https://provider.test/v1/responses';
const base={endpoint,allowedOrigin:'https://provider.test'};
async function drain<T>(stream:AsyncIterable<T>):Promise<T[]>{const out:T[]=[];for await(const x of stream)out.push(x);return out;}
function response(data:string,oneByte=false,onCancel=()=>{}) {
  const bytes=new TextEncoder().encode(data);let offset=0;
  return new Response(new ReadableStream<Uint8Array>({pull(controller){
    if(offset===bytes.length){controller.close();return;}
    const end=oneByte?offset+1:bytes.length;controller.enqueue(bytes.slice(offset,end));offset=end;
  },cancel:onCancel}),{headers:{'content-type':'text/event-stream; charset=utf-8'}});
}

test('configured HTTP transport preserves request, disables redirects and incrementally parses UTF-8 CRLF SSE',async()=>{
  let calls=0;
  const transport=createResponsesHttpTransport({...base,headers:{'X-Synthetic-Fixture':'yes'},fetch:async(url,init)=>{
    calls++;assert.equal(url,endpoint);assert.equal(init?.redirect,'error');assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(init?.body as string),request);assert.equal(init?.headers&&new Headers(init.headers).get('x-synthetic-fixture'),'yes');
    assert.ok(init?.signal);
    return response(': comment\r\n\r\nevent: delta\r\ndata: {"type":"response.output_text.delta","delta":"café"}\r\n\r\ndata: {"type":"response.completed"}\r\n\r\n',true);
  }});
  assert.equal(calls,0); // construction never opens a connection
  const events=await drain(await transport.create(request,call));
  assert.deepEqual(events,[{type:'response.output_text.delta',delta:'café'},{type:'response.completed'}]);
  assert.equal(calls,1);
});

test('compatible HTTP transport recognizes DONE and closes a reader on early return',async()=>{
  let canceled=false;
  const transport=createCompatibleChatHttpTransport({endpoint:'http://127.0.0.1:9999/v1/chat/completions',allowedOrigin:'http://127.0.0.1:9999',fetch:async()=>new Response(new ReadableStream<Uint8Array>({
    start(controller){controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));},cancel(){canceled=true;},
  }),{headers:{'content-type':'text/event-stream'}})});
  const stream=await transport.create({model:'synthetic',messages:[],stream:true,max_tokens:1},call);
  for await(const item of stream){assert.deepEqual(item,{choices:[]});break;}
  assert.equal(canceled,true);
  const completed=createCompatibleChatHttpTransport({endpoint:'http://127.0.0.1:9999/v1/chat/completions',allowedOrigin:'http://127.0.0.1:9999',fetch:async()=>response('data: {"choices":[]}\n\ndata: [DONE]\n\n')});
  assert.deepEqual(await drain(await completed.create({model:'synthetic',messages:[],stream:true,max_tokens:1},call)),[{choices:[]}]);
});

test('HTTP endpoint allowlist rejects wrong origins, credentials, query, insecure remote and wrong protocol paths',()=>{
  for(const candidate of [
    'https://different.test/v1/responses','https://name:password@provider.test/v1/responses',
    'https://provider.test/v1/responses?key=synthetic','http://provider.test/v1/responses',
    'https://provider.test/v1/chat/completions',
  ])assert.throws(()=>createResponsesHttpTransport({...base,endpoint:candidate}),/endpoint_denied/);
});

test('HTTP errors retain only status, not provider body; SSE/shape/EOF/size errors fail',async()=>{
  const denied=createResponsesHttpTransport({...base,fetch:async()=>new Response('synthetic sensitive body',{status:429})});
  const deniedTiming: HttpTransportTiming[] = [];
  await assert.rejects(denied.create(request,{...call,onTiming:t=>deniedTiming.push(t)}),(e:unknown)=>e instanceof Error&&'status'in e&&e.status===429&&!e.message.includes('sensitive'));
  assert.equal(deniedTiming.length,1);
  assert.equal(deniedTiming[0]?.status,429);
  assert.equal(deniedTiming[0]?.errorStage,'headers');
  assert.equal(deniedTiming[0]?.errorCategory,'http_status');
  assert.equal(deniedTiming[0]?.firstBytesMs,undefined);
  assert.ok(!JSON.stringify(deniedTiming).includes('sensitive'));
  const wrongType=createResponsesHttpTransport({...base,fetch:async()=>new Response('{}')});
  await assert.rejects(wrongType.create(request,call),/provider_stream_required/);
  for(const [data,code]of [
    ['data: not-json\n\n','invalid_sse_json'],['data: {"type":"response.completed"}','incomplete_sse_frame'],
    ['data: {"choices":[]}\n\n','invalid_provider_event'],['data: '+ 'x'.repeat(1_048_577),'provider_frame_limit'],
  ]){
    const transport=createResponsesHttpTransport({...base,fetch:async()=>response(data!)});
    await assert.rejects(drain(await transport.create(request,call)),new RegExp(code!));
  }
});

test('HTTP transport propagates cancellation and rejects retry/timeout options',async()=>{
  let calls=0;
  const transport=createResponsesHttpTransport({...base,fetch:async(_url,init)=>{
    calls++;init?.signal?.throwIfAborted();return response('data: [DONE]\n\n');
  }});
  const controller=new AbortController();controller.abort();
  await assert.rejects(transport.create(request,{...call,signal:controller.signal}),/abort/i);
  await assert.rejects(transport.create(request,{...call,maxRetries:1}as never),/invalid_transport_options/);
  assert.equal(calls,0);
});


const chatRequest: ChatRequest = { model:'synthetic', messages:[], stream:true, max_tokens:1 };
const role = 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n';
const content = 'data: {"choices":[{"index":0,"delta":{"content":"fixture_text"},"finish_reason":null}]}\n\n';
const finish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

async function localProvider(handler: (res: ServerResponse) => void) {
  let requests = 0;
  const server = createServer((req,res) => {
    requests++;
    req.resume();
    handler(res);
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const allowedOrigin = 'http://127.0.0.1:' + address.port;
  return {
    transport: createCompatibleChatHttpTransport({allowedOrigin,endpoint:allowedOrigin+'/v1/chat/completions'}),
    count: () => requests,
    close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

function streamHeaders(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.flushHeaders();
}

test('absolute HTTP deadline distinguishes stalls before headers, after headers and between frames', async () => {
  for (const phase of ['fetch','body','between'] as const) {
    const fixture = await localProvider(res => {
      if (phase === 'fetch') return;
      streamHeaders(res);
      if (phase === 'between') res.write(role);
    });
    const observations: HttpTransportTiming[] = [];
    try {
      await assert.rejects(async () => drain(await fixture.transport.create(chatRequest, {
        maxRetries:0, timeout:150, onTiming: timing => observations.push(timing),
      })), /provider_deadline/);
      assert.equal(fixture.count(),1);
      assert.equal(observations.length,1);
      const timing = observations[0]!;
      assert.equal(timing.outcome,'failed');
      assert.equal(timing.errorCategory,'deadline');
      assert.equal(timing.errorStage,phase === 'fetch' ? 'fetch' : 'body');
      assert.equal(timing.status,phase === 'fetch' ? undefined : 200);
      assert.equal(timing.headersMs === undefined, phase === 'fetch');
      assert.equal(timing.firstBytesMs === undefined, phase !== 'between');
      assert.equal(timing.firstSseDataMs === undefined, phase !== 'between');
      assert.equal(timing.firstContentMs,undefined);
      assert.equal(timing.streamCompletedMs,undefined);
      assert.ok(timing.elapsedMs >= 125 && timing.elapsedMs < 1200,timing.elapsedMs.toString());
    } finally { await fixture.close(); }
  }
});

test('timely chat reports distinct milestone arrivals without retaining content', async () => {
  const fixture = await localProvider(res => {
    streamHeaders(res);
    void (async () => {
      await delay(20); res.write(': heartbeat\n\n');
      await delay(20); res.write(role);
      await delay(20); res.write(content);
      await delay(20); res.end(finish);
    })();
  });
  const observations: HttpTransportTiming[] = [];
  try {
    const chunks = await drain(await fixture.transport.create(chatRequest, {
      maxRetries:0, timeout:1000, onTiming: timing => observations.push(timing),
    }));
    assert.equal(chunks.length,3);
    assert.equal(fixture.count(),1);
    assert.equal(observations.length,1);
    const timing = observations[0]!;
    assert.equal(timing.outcome,'completed');
    assert.equal(timing.status,200);
    const offsets = [timing.headersMs,timing.firstBytesMs,timing.firstSseDataMs,timing.firstContentMs,timing.streamCompletedMs,timing.elapsedMs];
    assert.ok(offsets.every(offset => typeof offset === 'number'));
    assert.ok(offsets.slice(1,5).every((offset,index) => offset! > offsets[index]!));
    assert.ok(timing.elapsedMs >= timing.streamCompletedMs!);
    assert.ok(!JSON.stringify(timing).includes('fixture_text'));
  } finally { await fixture.close(); }
});

test('HTTP malformed frames and explicit provider errors report bounded categories', async () => {
  for (const [payload,stage,category] of [
    ['data: fixture_sensitive_invalid\n\n','sse','invalid_sse'],
    ['data: {"choices":[{"delta":null}]}\n\n','event','invalid_event'],
    ['data: {"error":{"message":"fixture_sensitive_error"}}\n\n','event','provider_error']
  ] as const) {
    const fixture = await localProvider(res => { streamHeaders(res); res.end(payload); });
    const observations: HttpTransportTiming[] = [];
    try {
      await assert.rejects(async () => drain(await fixture.transport.create(chatRequest, {
        maxRetries:0, timeout:1000, onTiming: timing => observations.push(timing),
      })), /invalid_sse_json|invalid_provider_event/);
      assert.equal(fixture.count(),1);
      assert.equal(observations.length,1);
      assert.equal(observations[0]!.errorStage,stage);
      assert.equal(observations[0]!.errorCategory,category);
      assert.equal(observations[0]!.status,200);
      assert.ok(!JSON.stringify(observations).includes('fixture_sensitive'));
    } finally { await fixture.close(); }
  }
});

test('HTTP connection failure and caller abort are distinct from deadline', async () => {
  const fixture = await localProvider(() => {});
  const observations: HttpTransportTiming[] = [];
  try {
    const controller = new AbortController();
    const pending = fixture.transport.create(chatRequest, {maxRetries:0,timeout:1000,signal:controller.signal,onTiming:t => observations.push(t)});
    await delay(25);
    controller.abort('synthetic caller secret');
    await assert.rejects(pending,/aborted/);
    assert.equal(observations[0]?.errorCategory,'aborted');
    assert.equal(observations[0]?.errorStage,'fetch');
    assert.equal(fixture.count(),1);
  } finally { await fixture.close(); }
  await assert.rejects(fixture.transport.create(chatRequest, {maxRetries:0,timeout:1000,onTiming:t => observations.push(t)}),/provider_connection/);
  assert.equal(observations[1]?.errorCategory,'connection');
  assert.equal(observations[1]?.errorStage,'fetch');
  assert.ok(!JSON.stringify(observations).includes('secret'));
});

test('header wait consumes the same absolute deadline as content wait', async () => {
  const fixture = await localProvider(res => {
    void (async () => {
      await delay(125);
      if (res.destroyed) return;
      streamHeaders(res);
      res.write(role);
      await delay(175);
      if (!res.destroyed) res.end(content + finish);
    })();
  });
  const observations: HttpTransportTiming[] = [];
  try {
    await assert.rejects(async () => drain(await fixture.transport.create(chatRequest, {
      maxRetries:0, timeout:250, onTiming: timing => observations.push(timing),
    })), /provider_deadline/);
    assert.equal(fixture.count(),1);
    assert.equal(observations.length,1);
    const timing = observations[0]!;
    assert.equal(timing.errorStage,'body');
    assert.equal(timing.errorCategory,'deadline');
    assert.ok(timing.headersMs! >= 100);
    assert.ok(timing.firstSseDataMs! >= timing.headersMs!);
    assert.ok(timing.elapsedMs - timing.headersMs! < 250);
    assert.equal(timing.firstContentMs,undefined);
  } finally { await fixture.close(); }
});

test('a redirect failure is a generic fetch failure and never follows the redirect', async () => {
  const fixture = await localProvider(res => {
    res.writeHead(302, { Location: '/private-redirect-target' });
    res.end();
  });
  const observations: HttpTransportTiming[] = [];
  try {
    await assert.rejects(fixture.transport.create(chatRequest, {
      maxRetries:0, timeout:1000, onTiming: timing => observations.push(timing),
    }), /provider_request_failed/);
    assert.equal(fixture.count(),1);
    assert.equal(observations[0]?.errorStage,'fetch');
    assert.equal(observations[0]?.errorCategory,'fetch_error');
    assert.ok(!JSON.stringify(observations).includes('private-redirect-target'));
  } finally { await fixture.close(); }
});

test('deadline interrupts a noncompliant injected fetch or read even if cleanup stalls', async () => {
  // A referenced timer keeps the process alive even though AbortSignal.timeout is unref'd.
  const keepAlive = setTimeout(() => {},1000);
  try {
    for (const phase of ['fetch','body'] as const) {
      const observations: HttpTransportTiming[] = [];
      let calls = 0;
      const transport = createResponsesHttpTransport({...base, fetch: async () => {
        calls++;
        if (phase === 'fetch') return new Promise<Response>(() => {});
        return new Response(new ReadableStream<Uint8Array>({
          pull() { return new Promise<void>(() => {}); },
          cancel() { return new Promise<void>(() => {}); },
        }), {headers:{'content-type':'text/event-stream'}});
      }});
      await assert.rejects(async () => drain(await transport.create(request, {
        maxRetries:0,timeout:30,onTiming:timing => observations.push(timing),
      })), /provider_deadline/);
      assert.equal(calls,1);
      assert.equal(observations[0]?.errorStage,phase);
    }
  } finally { clearTimeout(keepAlive); }
});
