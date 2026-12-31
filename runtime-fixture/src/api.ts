import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Client, Connection } from '@temporalio/client';
import { dispatcher } from './dispatch';
import { z } from 'zod';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {OperatorStore} from './operator-store';
import {caseCommand,operatorCommand} from './operator-contracts';
import { BoundaryError, identity, reviewCommand, reviseCommand, runCommand } from './contracts';
import { Store } from './store';

function json(response:ServerResponse,status:number,value:unknown) {response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(value));}
async function body(request:IncomingMessage) {
  if(request.headers['content-type']!=='application/json')throw new BoundaryError(415,'json_required');
  let text='';for await(const chunk of request){text+=String(chunk);if(Buffer.byteLength(text)>8192)throw new BoundaryError(413,'body_limit');}
  try{return JSON.parse(text) as unknown;}catch{throw new BoundaryError(400,'invalid_json');}
}
async function main() {
  if(process.env.RUNTIME_FIXTURE_MODE!=='synthetic')throw new Error('synthetic_mode_required');
  const store=new Store(process.env.RUNTIME_DATABASE_URL!);
  const operator=new OperatorStore(store);
  const operatorEnabled=process.env.OPERATOR_ENABLED==='true';
  let connection:Connection;
  try{await store.init();await operator.init();await store.checkReady();connection=await Connection.connect({address:process.env.TEMPORAL_ADDRESS??'temporal:7233'});}
  catch(error){await store.close();throw error;}
  const client=new Client({connection});
  let stopping=false;
  const deliver=dispatcher({store,operator},client);
  async function dispatch(){if(!stopping)await deliver();}
  const server=createServer((request,response)=>{void handle(request,response).catch(e=>{
    const known=e instanceof BoundaryError;
    json(response,known?e.status:e instanceof z.ZodError?400:503,{error:known?e.code:e instanceof z.ZodError?'invalid_command':'service_unavailable'});
  });});
  server.requestTimeout=10_000;server.headersTimeout=10_000;
  async function handle(request:IncomingMessage,response:ServerResponse) {
    const url=new URL(request.url??'/','http://localhost');
    if(request.headers.origin&&!(operatorEnabled&&url.pathname.startsWith('/operator')&&['http://127.0.0.1:8091','http://localhost:8091'].includes(request.headers.origin)))throw new BoundaryError(403,'browser_origin_disabled');
    if(url.pathname.startsWith('/operator')){
      if(!operatorEnabled)throw new BoundaryError(404,'operator_disabled');
      const staticFiles:Record<string,[string,string]>={'/operator':['operator/index.html','text/html'],'/operator/app.js':['operator-dist/app.js','application/javascript'],'/operator/app.css':['operator-dist/app.css','text/css']};
      const file=staticFiles[url.pathname];if(request.method==='GET'&&file){response.writeHead(200,{'content-type':file[1],'cache-control':'no-store'});response.end(readFileSync(resolve(__dirname,'../..',file[0])));return;}
      const p=identity(request.headers['x-fixture-identity']);
      if(request.method==='GET'&&url.pathname==='/operator/inbox'){json(response,200,await operator.inbox(p,url.searchParams.has('batch')?z.string().uuid().parse(url.searchParams.get('batch')):undefined));return;}
      if(request.method==='POST'&&url.pathname==='/operator/cases'){const result=await operator.create(p,caseCommand.parse(await body(request)));json(response,result.created?202:200,{id:result.input.runId});return;}
      const commandMatch=/^\/operator\/commands\/([a-f0-9-]{36})$/.exec(url.pathname);
      if(request.method==='GET'&&commandMatch){const command=await operator.command(z.string().uuid().parse(commandMatch[1]),p);json(response,200,{id:command.id,result:command.result});return;}
      const actionMatch=/^\/operator\/items\/([a-f0-9-]{36})\/commands$/.exec(url.pathname);
      if(request.method==='POST'&&actionMatch){const result=await operator.submit(z.string().uuid().parse(actionMatch[1]),p,operatorCommand.parse(await body(request)));json(response,result.created?202:200,{commandId:result.id});return;}
      throw new BoundaryError(404,'not_found');
    }
    if(request.method==='GET'&&url.pathname==='/health') {await store.checkReady();json(response,200,{mode:'synthetic',persistence:'postgres',runtime:'temporal'});return;}
    const principal=identity(request.headers['x-fixture-identity']);
    if(request.method==='POST'&&url.pathname==='/runs') {
      const result=await store.admit(principal,runCommand.parse(await body(request)));
      json(response,result.created?202:200,{id:result.input.runId,operationId:result.input.operationId});return;
    }
    const match=/^\/runs\/([a-f0-9-]{36})(\/(?:review|revise))?$/.exec(url.pathname);
    if(match) {
      const id=z.string().uuid().parse(match[1]);
      if(request.method==='GET'&&!match[2]){json(response,200,await store.snapshot(id,principal));return;}
      if(request.method==='POST'&&await operator.meta(id))throw new BoundaryError(409,'use_operator_command_path');
      if(request.method==='POST'&&match[2]==='/review'){const result=await store.decide(id,principal,reviewCommand.parse(await body(request)));json(response,result.created?202:200,{decisionId:result.id});return;}
      if(request.method==='POST'&&match[2]==='/revise'){const result=await store.revise(id,principal,reviseCommand.parse(await body(request)));json(response,result.created?202:200,{revisionId:result.id,proposalDigest:result.input.proposalDigest,operationId:result.input.operationId});return;}
    }
    throw new BoundaryError(404,'not_found');
  }
  try{const listening=once(server,'listening');server.listen(8091,'0.0.0.0');await listening;}
  catch(error){await connection.close().finally(()=>store.close());throw error;}
  console.log('{"event":"runtime_api_ready","mode":"synthetic"}');
  const timer=setInterval(()=>{void dispatch().catch(()=>console.error('{"event":"outbox_unavailable"}'));},250);
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{
    if(stopping)return;stopping=true;clearInterval(timer);server.close(()=>{void (async()=>{await connection.close();await store.close();})().catch(()=>{process.exitCode=1;});});
  });
}
void main().catch(()=>{console.error('{"event":"runtime_api_failed"}');process.exitCode=1;});
