import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import test, { type TestContext } from 'node:test';
import { runClient, type SyntheticSubmit, type ReviewDecision } from '@isnt/contracts/shared-run';

const id = '11111111-1111-4111-8111-111111111111';
const commandId = '22222222-2222-4222-8222-222222222222';
const submit: SyntheticSubmit = {version:1,requestId:id,workflow:'synthetic-update',input:{value:'fixture',scenario:'normal'}};
const decision: ReviewDecision = {version:1,requestId:commandId,type:'review.decide',proposalDigest:'a'.repeat(64),decision:'approve'};

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();assert(address&&typeof address!=='string');
  return `http://127.0.0.1:${address.port}`;
}

test('public subpath and the legacy fixture entry share one transport; all scoped requests carry only the bearer', async t => {
  const {runClient:legacy}=await import('../../../runtime-fixture/run-service/client.mjs');
  assert.equal(legacy,runClient);
  const token=randomBytes(32).toString('base64url');
  const requests: {method:string|undefined; path:string|undefined; bearer?:string; fixture?:string|string[]; body:string}[]=[];
  const origin=await listen(t,createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({method:req.method,path:req.url,bearer:req.headers.authorization,fixture:req.headers['x-fixture-identity'],body:Buffer.concat(chunks).toString('utf8')});
    if(req.url?.includes('/events')) {res.writeHead(200,{'content-type':'text/event-stream'});res.end('id: 3\nevent: run_event\ndata: {}\n\n');return;}
    res.writeHead(200,{'content-type':'application/json'});res.end('{}');
  }));
  const scoped=runClient(origin,{bearerToken:token,entry:'chat'});
  await scoped.list();
  await scoped.list({after:id});
  await scoped.submit(submit);
  await runClient(origin,{bearerToken:token,entry:'headless'}).submit(submit);
  await scoped.get(id);
  await scoped.command(id,decision);
  await scoped.commandResult(id,commandId);
  assert.match(await (await scoped.events(id,{after:2})).text(),/id: 3/);
  assert.deepEqual(requests.map(r=>[r.method,r.path]),[
    ['GET','/v1/runs'], ['GET',`/v1/runs?after=${id}`], ['POST','/v1/chat/commands'], ['POST','/v1/runs'], ['GET',`/v1/runs/${id}`],
    ['POST',`/v1/runs/${id}/commands`], ['GET',`/v1/runs/${id}/commands/${commandId}`], ['GET',`/v1/runs/${id}/events?after=2`]
  ]);
  for(const request of requests){assert.equal(request.bearer,`Bearer ${token}`);assert.equal(request.fixture,undefined);assert.ok(!request.body.includes(token));assert.ok(!request.path?.includes(token));}
  assert.deepEqual(JSON.parse(requests[2]!.body),submit);
  assert.deepEqual(JSON.parse(requests[5]!.body),decision);
  const fixture=legacy(origin,{entry:'chat'});
  await fixture.submit(submit);await fixture.command(id,decision,'reviewer-a');await fixture.commandResult(id,commandId,'reviewer-a');await fixture.events(id);
  assert.deepEqual(requests.slice(8).map(r=>r.fixture),['runner-a','reviewer-a','reviewer-a','runner-a']);
  assert.ok(requests.slice(8).every(r=>r.bearer===undefined));
});

test('scoped transport rejects actor override, relative/ambiguous origins, and unsafe path inputs before network I/O', async () => {
  const token=randomBytes(32).toString('base64url');
  const request: typeof fetch=async()=>assert.fail('unexpected network request');
  for(const base of ['', '//127.0.0.1:8095','http://localhost:8095','http://127.1:8095','http://2130706433:8095','http://127.0.0.1:8095/path','http://127.0.0.1:8095?x=2','http://127.0.0.1@attacker.invalid','http://127.0.0.1.attacker.invalid','http://127.0.0.1:99999']){
    assert.throws(()=>runClient(base,{bearerToken:token,fetch:request}),{message:'bearer_loopback_origin_required'});
  }
  // Intentionally exercise hostile JavaScript callers that bypass compile-time restrictions.
  assert.throws(()=>runClient('http://127.0.0.1',{bearerToken:token,identity:'reviewer-a',fetch:request} as never),{message:'fixture_identity_forbidden'});
  assert.throws(()=>runClient('http://127.0.0.1',{bearerToken:'too-short',fetch:request}),{message:'invalid_bearer_token'});
  assert.throws(()=>runClient('http://127.0.0.1',{bearerToken:undefined,fetch:request} as never),{message:'invalid_bearer_token'});
  const scoped=runClient('http://127.0.0.1',{bearerToken:token,fetch:request});
  await assert.rejects(Reflect.apply(scoped.command,undefined,[id,decision,'reviewer-a']),{message:'fixture_identity_forbidden'});
  await assert.rejects(Reflect.apply(scoped.commandResult,undefined,[id,commandId,'reviewer-a']),{message:'fixture_identity_forbidden'});
  assert.throws(()=>scoped.get('..'),{message:'invalid_run_id'});
  assert.throws(()=>scoped.commandResult(id,'..'),{message:'invalid_command_id'});
  assert.throws(()=>scoped.events(id,{after:'0&token=other' as never}),{message:'invalid_cursor'});
  assert.throws(()=>scoped.list({after:'0&tenant=other'}),{message:'invalid_cursor'});
});

test('scoped JSON preserves service denials and JSON/SSE fail closed on redirects', async t => {
  let forwarded=0;
  const target=await listen(t,createServer((_req,res)=>{forwarded++;res.end('unexpected');}));
  const entry=await listen(t,createServer((req,res)=>{
    if(req.url===`/v1/runs/${id}`||req.url===`/v1/runs/${id}/events?after=1`){res.writeHead(401,{'content-type':'application/json'});res.end('{"error":"authentication_required"}');return;}
    res.writeHead(307,{location:target+'/capture'});res.end();
  }));
  const scoped=runClient(entry,{bearerToken:randomBytes(32).toString('base64url')});
  await assert.rejects(scoped.get(id),{status:401,message:'authentication_required'});
  const eventDenial=await scoped.events(id,{after:1});
  assert.equal(eventDenial.status,401);assert.deepEqual(await eventDenial.json(),{error:'authentication_required'});
  await assert.rejects(scoped.submit(submit));
  await assert.rejects(scoped.events(id));
  assert.equal(forwarded,0);
});
