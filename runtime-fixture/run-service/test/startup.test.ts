import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { startSharedRuntime } from '../src/main';
import { createRunApi } from '../src/api';
import type { RunService } from '../src/service';

async function listen(server:Server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert(address&&typeof address!=='string');
  return address.port;
}
async function close(server:Server){
  if(server.listening)await new Promise<void>(resolve=>{
    server.close(()=>resolve());server.closeAllConnections();
  });
}

test('an occupied listener prevents delivery and releases initialized resources',async t=>{
  const occupied=createServer();
  const port=await listen(occupied);
  t.after(()=>close(occupied));
  const server=createServer();
  const sequence:string[]=[];
  await assert.rejects(startSharedRuntime({
    server,host:'127.0.0.1',port,
    initialize:async()=>{sequence.push('initialized');},
    connect:async()=>{sequence.push('connected');return {
      dispatch:async()=>{sequence.push('dispatch');},
      close:async()=>{sequence.push('connection closed');},
    };},
    closeStore:async()=>{sequence.push('store closed');},
    setReady:ready=>sequence.push(ready?'ready':'not ready'),
    onDispatchError:()=>assert.fail('unexpected delivery'),
  }),{code:'EADDRINUSE'});
  await pause(125);
  assert.equal(server.listening,false);
  assert.deepEqual(sequence,['initialized','connected','not ready','connection closed','store closed']);
});

test('delivery starts after listener acknowledgment and shutdown awaits in-flight delivery',async t=>{
  const server=createServer();
  const sequence:string[]=[];
  let release!:()=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const held=new Promise<void>(resolve=>{release=resolve;});
  const runtime=await startSharedRuntime({
    server,host:'127.0.0.1',port:0,
    initialize:async()=>{sequence.push('initialized');},
    connect:async()=>{sequence.push('connected');return {
      dispatch:async()=>{sequence.push('dispatch');entered();await held;sequence.push('delivery completed');},
      close:async()=>{sequence.push('connection closed');},
    };},
    closeStore:async()=>{sequence.push('store closed');},
    setReady:ready=>{
      if(ready)assert.equal(server.listening,true);
      sequence.push(ready?'ready':'not ready');
    },
    onDispatchError:()=>assert.fail('unexpected delivery error'),
  });
  t.after(async()=>{release();await runtime.stop();});
  await started;
  const stopping=runtime.stop();
  assert.equal(runtime.stop(),stopping);
  await pause(125);
  assert.equal(server.listening,false);
  assert.deepEqual(sequence,['initialized','connected','ready','dispatch','not ready']);
  release();
  await stopping;
  assert.deepEqual(sequence,['initialized','connected','ready','dispatch','not ready','delivery completed','connection closed','store closed']);
});

test('initialization, connection, and early startup interruption close the store without delivery',async()=>{
  for(const fault of ['initialize','connect','abort'] as const){
    const server=createServer();
    const controller=new AbortController();
    const sequence:string[]=[];
    const error=new Error('injected '+fault);
    await assert.rejects(startSharedRuntime({
      server,host:'127.0.0.1',port:0,signal:controller.signal,
      initialize:async()=>{
        sequence.push('initialized');
        if(fault==='initialize')throw error;
        if(fault==='abort')controller.abort(error);
      },
      connect:async()=>{sequence.push('connect');throw error;},
      closeStore:async()=>{sequence.push('store closed');},
      setReady:ready=>sequence.push(ready?'ready':'not ready'),
      onDispatchError:()=>assert.fail('unexpected delivery'),
    }),value=>value===error);
    assert.equal(server.listening,false);
    assert.deepEqual(sequence,['initialized',...(fault==='connect'?['connect']:[]),'not ready','store closed']);
  }
});

test('health requires lifecycle readiness and successful store validation',async t=>{
  let ready=false,available=true,checks=0;
  const service={
    store:{profile:'fixture',checkReady:async()=>{checks++;if(!available)throw new Error('database unavailable');}},
  } as unknown as RunService;
  const server=createRunApi(service,{checkReady:async()=>{
    if(!ready)throw new Error('not ready');
    await service.store.checkReady();
  }});
  const port=await listen(server);
  t.after(()=>close(server));
  const probe=()=>fetch(`http://127.0.0.1:${port}/health`);
  assert.equal((await probe()).status,503);
  assert.equal(checks,0);
  ready=true;available=false;
  assert.equal((await probe()).status,503);
  assert.equal(checks,1);
  available=true;
  const healthy=await probe();
  assert.equal(healthy.status,200);
  assert.deepEqual(await healthy.json(),{mode:'synthetic',runtime:'temporal',contract:1});
});
