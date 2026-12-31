import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as upstreamRequest } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { readFile } from 'node:fs/promises';
import { once, EventEmitter } from 'node:events';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { runtimeDatabaseConfig } from '../../src/database-config';
import { runtimeProfile } from '../../src/runtime-profile';
import { Store, type ScopedProductionPolicy } from '../../src/store';
import { bindProductionPolicy, bindRetirementJournal } from '../../src/report-retirement';
import { createRunApi } from '../src/api';
import { createBearerAuth } from '../src/auth';
import { installScopedDatabaseBoundary } from '../../src/database-boundary';
import { openTenantServices, startSharedRuntime } from '../src/main';
import { runSharedDispatcher } from '../src/dispatcher-main';
import { RunService } from '../src/service';

const address = '127.0.0.1:7233',
  namespace = 'isolated-entry',
  destination = 'http://127.0.0.1:8092';
const binding = { address, namespace, destination };
const localURL = (user = 'tenant_a', database = 'scoped_test') =>
  `postgres://${user}:synthetic@127.0.0.1:15432/${database}`;
const tenantMap = [
  { tenantId: 'scope-north_1', url: localURL() },
  { tenantId: 'scope-south_2', url: localURL('tenant_b') },
];
const mode = (tenants: unknown) => ({
  RUNTIME_DATABASE_ACCESS: 'tenant-map',
  RUNTIME_DATABASE_TENANT_URLS: JSON.stringify(tenants),
});

test('explicit database mode rejects owner fallback, mixed roles, ambiguous tenant maps and nonlocal endpoints', () => {
  assert.deepEqual(
    runtimeDatabaseConfig({ RUNTIME_DATABASE_URL: localURL() }, 'scoped', 'shared-api'),
    { kind: 'local', url: localURL() },
  );
  assert.deepEqual(runtimeDatabaseConfig(mode(tenantMap), 'scoped', 'shared-api'), {
    kind: 'tenant-map',
    tenants: tenantMap,
  });
  assert.deepEqual(
    runtimeDatabaseConfig(
      { RUNTIME_DATABASE_ACCESS: 'executor', RUNTIME_DATABASE_URL: localURL('executor') },
      'scoped',
      'worker',
    ),
    { kind: 'executor', url: localURL('executor') },
  );
  for (const invalid of [
    [],
    {},
    [{ ...tenantMap[0], extra: true }],
    [tenantMap[0], tenantMap[0]],
    [tenantMap[0], { ...tenantMap[1], url: localURL() }],
    [tenantMap[0], { ...tenantMap[1], url: localURL('tenant_b', 'different') }],
    [{ ...tenantMap[0], tenantId: '../outside' }],
    [{ ...tenantMap[0], url: 'postgres://a:secret@example.invalid:1234/test' }],
  ]) {
    assert.throws(() => runtimeDatabaseConfig(mode(invalid), 'scoped', 'shared-api'), {
      message: 'runtime_database_tenant_map_invalid',
    });
  }
  for (const invalid of [
    { ...mode(tenantMap), RUNTIME_DATABASE_URL: '' },
    { ...mode(tenantMap), RUNTIME_DATABASE_ACCESS: 'executor' },
    { ...mode(tenantMap), RUNTIME_DATABASE_ACCESS: undefined },
    { RUNTIME_DATABASE_ACCESS: 'typo' },
    { RUNTIME_DATABASE_ACCESS: 'executor', RUNTIME_DATABASE_URL: localURL() },
    { RUNTIME_DATABASE_ACCESS: 'tenant-map' },
  ])
    assert.throws(() => runtimeDatabaseConfig(invalid, 'scoped', 'shared-api'));
  assert.throws(() => runtimeDatabaseConfig(mode(tenantMap), 'fixture', 'shared-api'));
  assert.throws(() => runtimeDatabaseConfig(mode(tenantMap), 'scoped', 'worker'));
  assert.throws(() => runtimeDatabaseConfig({}, 'scoped', 'dispatcher'));
  assert.throws(() =>
    runtimeDatabaseConfig(
      { ...mode(tenantMap), RUNTIME_DATABASE_ACCESS: 'executor', RUNTIME_DATABASE_URL: localURL() },
      'scoped',
      'dispatcher',
    ),
  );
  assert.throws(() => runtimeProfile({ RUN_SERVICE_MODE: 'synthetic' }, 'dispatcher'));
  const env = {
    RUN_SERVICE_MODE: 'scoped',
    TEMPORAL_ADDRESS: address,
    TEMPORAL_NAMESPACE: namespace,
    DESTINATION_URL: destination,
  };
  assert.equal(runtimeProfile(env, 'dispatcher').destination, destination);
  assert.throws(() =>
    runtimeProfile({ ...env, DESTINATION_URL: 'http://example.invalid' }, 'dispatcher'),
  );
});

test('tenant stores close partial acquisitions and API-only lifecycle listens without connecting to a scheduler', async () => {
  const events: string[] = [];
  function fake(name: string) {
    return {
      profile: 'scoped',
      pool: new EventEmitter(),
      checkReady: async () => {
        events.push('checked ' + name);
      },
      close: async () => {
        events.push('closed ' + name);
      },
    } as unknown as Store;
  }
  let count = 0;
  const abort = new AbortController();
  const open = async () => {
    if (++count === 2) throw new Error('second login rejected');
    return fake('first');
  };
  await assert.rejects(
    openTenantServices(tenantMap, binding, abort.signal, open),
    /second login rejected/,
  );
  assert.deepEqual(events, ['checked first', 'closed first']);
  events.length = 0;
  count = 0;
  await assert.rejects(
    openTenantServices(tenantMap, binding, abort.signal, async () => {
      const store = fake(String(++count));
      if (count === 2)
        store.checkReady = async () => {
          throw Error('binding mismatch');
        };
      return store;
    }),
    /binding mismatch/,
  );
  assert.deepEqual(events, ['checked 1', 'closed 1', 'closed 2']);
  events.length = 0;
  await assert.rejects(
    openTenantServices(
      tenantMap,
      binding,
      abort.signal,
      async () => fake('custom'),
      () => {
        throw Error('host registration failed');
      },
    ),
    /host registration failed/,
  );
  assert.deepEqual(events, ['closed custom']);
  events.length = 0;
  await assert.rejects(
    openTenantServices(
      tenantMap,
      binding,
      abort.signal,
      async () => fake('actual'),
      () => new RunService(fake('wrong')),
    ),
    /run_service_store_mismatch/,
  );
  assert.deepEqual(events, ['closed actual']);
  events.length = 0;
  count = 0;
  const tenant = await openTenantServices(tenantMap, binding, abort.signal, async () =>
    fake(String(++count)),
  );
  assert.equal(tenant.services.size, 2);
  const server = createServer((_req, res) => res.end('ok'));
  const runtime = await startSharedRuntime({
    server,
    host: '127.0.0.1',
    port: 0,
    initialize: tenant.checkReady,
    closeStore: tenant.close,
    setReady: (ready) => events.push(ready ? 'ready' : 'not ready'),
    onDispatchError: () => assert.fail('no dispatcher'),
  });
  assert(server.listening);
  await runtime.stop();
  await tenant.close();
  assert.deepEqual(events, [
    'checked 1',
    'checked 2',
    'checked 1',
    'checked 2',
    'ready',
    'not ready',
    'closed 1',
    'closed 2',
  ]);
});

// Load the compiled composition roots in a fresh process. Substitute only the
// infrastructure edges so the real configuration, lifecycle and host gates run.
function checkCompositionRoots(mode: 'scoped' | 'production') {
  const script = `
    const assert = require('node:assert/strict');
    const {EventEmitter} = require('node:events');
    const Module = require('node:module');
    const original = Module._load;
    const events = [];
    const kind = process.argv[2];
    const production = process.argv[3] === 'production';
    const binding = {address:'scheduler.example.invalid:7233',namespace:'synthetic-transport'};
    const database = {host:'db.example.invalid',port:5432,database:'scoped_test'};
    const url = 'postgres://synthetic:synthetic@db.example.invalid:5432/scoped_test';
    const destination = 'http://127.0.0.1:8092';
    const temporal = kind === 'api' ? binding : {...binding,authentication:{kind:'api-key',apiKey:'synthetic-key'}};
    const policy = {version:1,admission:{outstanding:8,hourly:20},reconciliation:{hourly:10},model:{hourlyUnits:25},retention:{journalId:'376100a7-1c6d-4843-b830-e15441a2eb4e',scope:'a'.repeat(64),retentionMs:86400000}};
    const transport = {...(production ? {policy} : {}),database,temporal};
    const expectedPolicy = production ? {policy} : {};
    const env = {RUN_SERVICE_MODE:production ? 'production' : 'scoped',TEMPORAL_ADDRESS:binding.address,TEMPORAL_NAMESPACE:binding.namespace,DESTINATION_URL:destination};
    const stop = () => process.emit('SIGTERM');
    let boundPolicyValid = true;
    const store = {profile:'scoped',pool:new EventEmitter(),
      checkReady:async (expected,deployment)=>{assert.deepEqual(expected,binding);assert.deepEqual(deployment,expectedPolicy);events.push('verify');if(!boundPolicyValid)throw Error('runtime_production_policy_binding_mismatch');},
      close:async()=>events.push('store close')};
    const connection = {close:async()=>events.push('connection close')};
    async function connect(options){
      assert.notEqual(kind,'api');
      assert.deepEqual(options,{address:binding.address,tls:{},apiKey:'synthetic-key'});
      events.push('authenticated connect');return connection;
    }
    const databaseBoundary = {
      openScopedDatabase:async (actualUrl,access,options)=>{
        assert.equal(kind,'api');assert.equal(actualUrl,url);
        assert.deepEqual(access,{kind:'tenant',tenantId:'scope-test'});
        assert.deepEqual(options,database);events.push('tenant open');return store;
      },
      openScopedExecutor:async (actualUrl,expected,options,deployment)=>{
        assert.notEqual(kind,'api');assert.equal(actualUrl,url);
        assert.deepEqual(expected,{...binding,destination});assert.deepEqual(options,database);assert.deepEqual(deployment,expectedPolicy);
        events.push('executor open');if(!boundPolicyValid){await store.close();throw Error('runtime_production_policy_binding_mismatch');}return store;
      },
    };
    const server = new EventEmitter();
    server.listen = (port,host)=>{assert.equal(host,'127.0.0.1');server.listening=true;events.push('listen');server.emit('listening');setImmediate(stop);};
    server.close = done=>{server.listening=false;events.push('listener close');done();};
    server.closeAllConnections = ()=>{};
    const identity = {resolve:async()=>undefined};
    const httpsOrigin = 'https://agent.example.invalid';
    const actualApi = kind === 'api' ? require(require('node:path').join(require('node:path').dirname(process.argv[1]),'api.js')) : undefined;
    const fixtureBearer = kind === 'api' ? require(require('node:path').join(require('node:path').dirname(process.argv[1]),'auth.js')).createBearerAuth(JSON.stringify([{tokenSha256:'0'.repeat(64),tenantId:'scope-test',actorId:'controlled-actor',role:'runner',expiresAt:Date.now()+60000}])) : undefined;
    const factory = actual=>{assert.equal(actual,store);return {store};};
    Module._load = function(id,...args){switch(id){
      case '../../src/database-boundary':case './database-boundary': return databaseBoundary;
      case '@temporalio/client':return {Connection:{connect},Client:class{constructor(options){assert.equal(options.namespace,binding.namespace);assert.equal(options.connection,connection);events.push('client');}}};
      case '@temporalio/worker':return {NativeConnection:{connect},Worker:{create:async options=>{
        assert.equal(options.namespace,binding.namespace);assert.equal(options.connection,connection);events.push('worker');
        return {run:async()=>{events.push('run');},getState:()=> 'STOPPED',shutdown:()=>assert.fail('unexpected shutdown')};
      }}};
      case './api':return {gatewayOrigin:actualApi?.gatewayOrigin,createRunApi:(source,options)=>{assert.equal(source.get('scope-test').store,store);assert.equal(options.auth,identity);assert.equal(options.trustedHttpsOrigin,production?httpsOrigin:undefined);return server;}};
      case './dispatch':return {dispatcher:()=>async()=>{events.push('dispatch');stop();}};
      case './telemetry':return {runnerTelemetry:()=>({stop:()=>events.push('telemetry stop')})};
      default:return original.call(this,id,...args);
    }};
    async function run(){
      const entry = require(process.argv[1]);
      if(kind==='api'){
        const apiEnv = {...env,RUNTIME_DATABASE_ACCESS:'tenant-map',RUNTIME_DATABASE_TENANT_URLS:JSON.stringify([{tenantId:'scope-test',url}])};
        const host = {transport,identity,service:factory,...(production?{trustedHttpsOrigin:httpsOrigin}:{})};
        if(production){
          for(const invalid of [
            {...host,transport:undefined},
            {...host,transport:{temporal,policy}},
            {...host,transport:{database,temporal}},
            {...host,transport:{database,policy}},
          ]) await assert.rejects(entry.runSharedApi(invalid,apiEnv),/production_requires_explicit_transport_and_policy/);
          for(const invalid of [{...host,identity:undefined},{...host,identity:fixtureBearer},{...host,service:undefined},{...host,trustedHttpsOrigin:undefined}])
            await assert.rejects(entry.runSharedApi(invalid,apiEnv),/production_requires_protected_host_api/);
          await assert.rejects(entry.runSharedApi(host,{...apiEnv,RUN_SERVICE_AUTH_TOKENS:''}),/production_requires_protected_host_api/);
          await assert.rejects(entry.runSharedApi({...host,trustedHttpsOrigin:'http://127.0.0.1'},apiEnv),/invalid_trusted_https_origin/);
          await assert.rejects(entry.runSharedApi(host,{...apiEnv,RUNTIME_DATABASE_ACCESS:'executor',RUNTIME_DATABASE_URL:url}),/runtime_database_access_invalid/);
          await assert.rejects(entry.runSharedApi(host,{...apiEnv,RUN_SERVICE_MODE:'scoped'}),/production_policy_requires_production_mode/);
          assert.deepEqual(events,[]);
          boundPolicyValid=false;
          await assert.rejects(entry.runSharedApi(host,apiEnv),/runtime_production_policy_binding_mismatch/);
          assert.deepEqual(events.splice(0),['tenant open','verify','store close']);
          boundPolicyValid=true;
        }else{
          await assert.rejects(entry.runSharedApi({transport},apiEnv),/deployment_requires_host_identity_and_service/);
          assert.deepEqual(events,[]);
        }
        await entry.runSharedApi(host,apiEnv);
        assert.deepEqual(events,['tenant open','verify','verify','listen','listener close','store close']);
      } else {
        const executorEnv={...env,RUNTIME_DATABASE_ACCESS:'executor',RUNTIME_DATABASE_URL:url};
        const run=kind==='dispatcher'?entry.runDispatcherProcess:entry.runSharedWorker;
        const hostFactory=kind==='dispatcher'?factory:()=>({});
        if(production){
          for(const invalid of [undefined,{temporal,policy},{database,temporal},{database,policy}])
            await assert.rejects(run(hostFactory,executorEnv,invalid),/production_requires_explicit_transport_and_policy/);
          await assert.rejects(run(undefined,executorEnv,transport),/production_requires_protected_host_executor/);
          await assert.rejects(run(hostFactory,{...executorEnv,RUN_SERVICE_AUTH_TOKENS:''},transport),/production_requires_protected_host_executor/);
          await assert.rejects(run(hostFactory,{...executorEnv,RUNTIME_DATABASE_ACCESS:undefined},transport),/runtime_database_access_invalid/);
          await assert.rejects(run(hostFactory,{...executorEnv,RUN_SERVICE_MODE:'scoped'},transport),/production_policy_requires_production_mode/);
          assert.deepEqual(events,[]);
          boundPolicyValid=false;
          await assert.rejects(run(hostFactory,executorEnv,transport),/runtime_production_policy_binding_mismatch/);
          assert.deepEqual(events.splice(0),['executor open','store close']);
          boundPolicyValid=true;
        }else{
          await assert.rejects(run(undefined,executorEnv,transport),kind==='dispatcher'?/deployment_requires_host_service/:/deployment_requires_host_activities/);
          assert.deepEqual(events,[]);
        }
        await run(hostFactory,executorEnv,transport);
        assert.deepEqual(events,kind==='dispatcher'?['executor open','authenticated connect','client','dispatch','connection close','store close']:['executor open','authenticated connect','worker','run','telemetry stop','connection close','store close']);
      }
      assert.equal(process.listenerCount('SIGTERM'),0);
      console.log('composition verified: '+kind);
    }
    run().catch(error=>{console.error(error);process.exitCode=1;});
  `;
  for (const [kind, entry] of [
    ['api', '../src/main'],
    ['dispatcher', '../src/dispatcher-main'],
    ['worker', '../../src/worker'],
  ] as const) {
    const result = spawnSync(process.execPath, ['-e', script, require.resolve(entry), kind, mode], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { PATH: process.env.PATH },
    });
    assert.equal(result.status, 0, `${kind}: ${result.error ?? result.stderr}`);
    assert.match(result.stdout, new RegExp(`composition verified: ${kind}`));
  }
}

test('host transport reaches the protected composition roots without API scheduler credentials', () =>
  checkCompositionRoots('scoped'));

test('production composition requires explicit protected host configuration and verified policies before readiness', () =>
  checkCompositionRoots('production'));

test('standalone dispatcher never polls before verified resources and waits for an in-flight pass during shutdown', async () => {
  const events: string[] = [];
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((done) => {
      enter = done;
    }),
    held = new Promise<void>((done) => {
      release = done;
    });
  const controller = new AbortController();
  const closing = runSharedDispatcher(
    {
      openStore: async () => {
        events.push('verified store');
        return {
          close: async () => {
            events.push('store closed');
          },
        };
      },
      connect: async () => {
        events.push('scheduler connected');
        return {
          dispatch: async () => {
            events.push('dispatch');
            enter();
            await held;
            events.push('pass complete');
          },
          close: async () => {
            events.push('scheduler closed');
          },
        };
      },
      ready: () => events.push('ready'),
      onDispatchError: () => assert.fail('unexpected dispatch error'),
    },
    controller.signal,
  );
  await entered;
  controller.abort();
  controller.abort();
  assert.deepEqual(events, ['verified store', 'scheduler connected', 'ready', 'dispatch']);
  release();
  await closing;
  assert.deepEqual(events, [
    'verified store',
    'scheduler connected',
    'ready',
    'dispatch',
    'pass complete',
    'scheduler closed',
    'store closed',
  ]);
  await assert.rejects(
    runSharedDispatcher(
      {
        openStore: async () => ({
          close: async () => {
            events.push('failed store closed');
          },
        }),
        connect: async () => {
          throw Error('connection failed');
        },
        ready: () => assert.fail('not ready'),
        onDispatchError: () => assert.fail('not running'),
      },
      new AbortController().signal,
    ),
    /connection failed/,
  );
  assert.equal(events.at(-1), 'failed store closed');
  const interrupted = new AbortController();
  let connected!: () => void, acknowledge!: () => void;
  const connecting = new Promise<void>((done) => {
      connected = done;
    }),
    pending = new Promise<void>((done) => {
      acknowledge = done;
    });
  const late = runSharedDispatcher(
    {
      openStore: async () => ({
        close: async () => {
          events.push('late store closed');
        },
      }),
      connect: async () => {
        connected();
        await pending;
        return {
          dispatch: async () => assert.fail('interrupted delivery'),
          close: async () => {
            events.push('late connection closed');
          },
        };
      },
      ready: () => assert.fail('interrupted readiness'),
      onDispatchError: () => assert.fail('not running'),
    },
    interrupted.signal,
  );
  await connecting;
  interrupted.abort();
  acknowledge();
  await late;
  assert.deepEqual(events.slice(-2), ['late connection closed', 'late store closed']);
});

test('optional dispatcher observation does not block delivery and drains without publishing after shutdown', async () => {
  const controller = new AbortController();
  const order: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  let entered!: () => void;
  const dispatched = new Promise<void>((done) => {
    entered = done;
  });
  const closing = runSharedDispatcher(
    {
      openStore: async () => ({
        close: async () => {
          order.push('store closed');
        },
      }),
      connect: async () => ({
        dispatch: async () => {
          order.push('dispatch');
          entered();
        },
        close: async () => {
          order.push('scheduler closed');
        },
      }),
      ready: () => order.push('ready'),
      onDispatchError: () => assert.fail('unexpected dispatch error'),
      observation: {
        read: async () => {
          order.push('observe');
          await held;
          return { status: 'unavailable' };
        },
        report: () => {
          assert.fail('published after shutdown');
        },
      },
    },
    controller.signal,
  );
  await dispatched;
  assert.deepEqual(order, ['ready', 'observe', 'dispatch']);
  controller.abort();
  release();
  await closing;
  assert.deepEqual(order, ['ready', 'observe', 'dispatch', 'scheduler closed', 'store closed']);
});

test('optional dispatcher observation emits fixed unavailable evidence after a failed read', async () => {
  const controller = new AbortController();
  const observed: unknown[] = [];
  let reportReady!: () => void;
  const reported = new Promise<void>((done) => {
    reportReady = done;
  });
  let ready = false;
  const closing = runSharedDispatcher(
    {
      openStore: async () => ({ close: async () => {} }),
      connect: async () => ({
        dispatch: async () => {},
        close: async () => {},
      }),
      ready: () => {
        ready = true;
      },
      onDispatchError: () => assert.fail('unexpected dispatch error'),
      observation: {
        read: async () => {
          assert(ready);
          throw Error('private source error');
        },
        report: (value) => {
          observed.push(value);
          reportReady();
        },
      },
    },
    controller.signal,
  );
  await reported;
  controller.abort();
  await closing;
  assert.deepEqual(observed, [{ status: 'unavailable' }]);
});

const db = process.env.SCOPED_ENTRY_TEST_DATABASE_URL;
async function privatePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const bound = listener.address();
  assert(bound && typeof bound !== 'string');
  await new Promise<void>((done) => listener.close(() => done()));
  return bound.port;
}
function childEntry(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  let text = '',
    error = '';
  child.stdout.on('data', (part) => (text += String(part)));
  child.stderr.on('data', (part) => (error += String(part)));
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', (code) => resolve(code)),
  );
  return {
    child,
    exited,
    contains: (event: string) => text.includes(event),
    async wait(event: string) {
      const deadline = Date.now() + 8000;
      while (
        !text.includes(event) &&
        Date.now() < deadline &&
        child.exitCode === null &&
        child.signalCode === null
      )
        await pause(20);
      assert(
        text.includes(event),
        `entrypoint missing ${event}; exited=${child.exitCode}; ${error}`,
      );
    },
  };
}
async function stopChild(item: { child: ChildProcess; exited: Promise<number | null> }) {
  if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGTERM');
  const timer = AbortSignal.timeout(5000);
  try {
    return await Promise.race([
      item.exited,
      new Promise<never>((_resolve, reject) =>
        timer.addEventListener('abort', () => reject(new Error('entrypoint did not exit')), {
          once: true,
        }),
      ),
    ]);
  } catch (error) {
    if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGKILL');
    await item.exited;
    throw error;
  }
}

// Only the scheduler/worker SDK methods are substituted in these separate child processes.
const controlledSdk = `
const Module=require('node:module'), original=Module._load;
Module._load=function(id,...args){
  if(id==='@temporalio/client'){
    const actual=original.call(this,id,...args);
    return {...actual,Connection:{connect:async()=>{if(process.env.TEST_FORBID_SCHEDULER==='1')throw Error('API scheduler connection forbidden');return {close:async()=>{}};}},Client:class{
      withDeadline(_deadline,fn){return fn();}withAbortSignal(_signal,fn){return fn();}
      workflow={start:async(_name,options)=>{console.log(JSON.stringify({event:'controlled_start',workflowId:options.workflowId}));}};
    }};
  }
  if(id==='@temporalio/worker'){
    let state='INITIALIZED',finish;
    return {NativeConnection:{connect:async()=>({close:async()=>{}})},Worker:{create:async()=>({
      getState:()=>state,run(){state='RUNNING';console.log('{"event":"controlled_worker_running"}');return new Promise(done=>{finish=done;});},
      shutdown(){state='STOPPED';finish();console.log('{"event":"controlled_worker_stopped"}');}
    })}};
  }
  return original.call(this,id,...args);
};
// The actual package entry reads require.main, so make this child entrypoint the main module.
Module._load(process.argv[1],null,true);
`;

test(
  'actual protected PostgreSQL entrypoints and production policy health fail closed on binding drift',
  { skip: !db, timeout: 30000 },
  async (t) => {
    const owner = new Store(db!, 'scoped');
    t.after(() => owner.close());
    await new RunService(owner).init();
    await owner.bindExecutor(address, namespace, destination);
    const urls: Record<string, string> = {};
    for (const role of ['entry_a_api', 'entry_b_api', 'entry_executor', 'entry_authority']) {
      const url = new URL(db!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      urls[role] = url.href;
    }
    const scopes = ['entry-north_1', 'entry-south_2'];
    await installScopedDatabaseBoundary(owner, {
      tenants: scopes.map((tenantId, index) => ({
        tenantId,
        role: index === 0 ? 'entry_a_api' : 'entry_b_api',
      })),
      executorRole: 'entry_executor',
      authorityRole: 'entry_authority',
    });
    const identities = scopes.map((tenantId) => {
      const token = randomBytes(32).toString('base64url');
      return {
        token,
        credential: {
          tenantId,
          actorId: 'entry-runner',
          role: 'runner',
          expiresAt: Date.now() + 120_000,
          tokenSha256: createHash('sha256').update(token).digest('hex'),
        },
      };
    });
    const common = {
      RUN_SERVICE_MODE: 'scoped',
      TEMPORAL_ADDRESS: address,
      TEMPORAL_NAMESPACE: namespace,
      DESTINATION_URL: destination,
    };
    const port = await privatePort();
    const api = childEntry(['-e', controlledSdk, require.resolve('../src/main')], {
      ...common,
      TEST_FORBID_SCHEDULER: '1',
      RUN_SERVICE_PORT: String(port),
      RUNTIME_DATABASE_ACCESS: 'tenant-map',
      RUNTIME_DATABASE_TENANT_URLS: JSON.stringify(
        scopes.map((tenantId, index) => ({
          tenantId,
          url: urls[index === 0 ? 'entry_a_api' : 'entry_b_api'],
        })),
      ),
      RUN_SERVICE_AUTH_TOKENS: JSON.stringify(identities.map((person) => person.credential)),
    });
    t.after(() => stopChild(api));
    await api.wait('shared_run_ready');
    const request = (path: string, index = 0, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        headers: {
          authorization: `Bearer ${identities[index]!.token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(3000),
      });
    assert.equal((await request('/health')).status, 200);
    const body = {
      version: 1,
      workflow: 'synthetic-update',
      requestId: randomUUID(),
      input: { value: 'entry integration', scenario: 'normal' },
    };
    const submitted = await request('/v1/runs', 0, body);
    assert.equal(submitted.status, 202);
    const receipt = await submitted.json();
    assert.equal((await request(`/v1/runs/${receipt.id}`, 1)).status, 404);
    assert.deepEqual((await (await request('/v1/runs', 1)).json()).runs, []);
    const executorEnv = {
      ...common,
      RUNTIME_DATABASE_ACCESS: 'executor',
      RUNTIME_DATABASE_URL: urls.entry_executor,
    };
    const dispatcher = childEntry(
      ['-e', controlledSdk, require.resolve('../src/dispatcher-main')],
      executorEnv,
    );
    t.after(() => stopChild(dispatcher));
    await dispatcher.wait('shared_dispatcher_ready');
    await dispatcher.wait(`isnt-fixture/${scopes[0]}/${receipt.id}`);
    assert.equal(await stopChild(dispatcher), 0);
    assert.equal(
      (
        await owner.pool.query('SELECT delivery_status FROM runtime_outbox WHERE reference_id=$1', [
          receipt.id,
        ])
      ).rows[0].delivery_status,
      'applied',
    );
    // Explicit protected modes must fail before declaring readiness on wrong logins.
    const deniedApi = childEntry(['-e', controlledSdk, require.resolve('../src/main')], {
      ...common,
      TEST_FORBID_SCHEDULER: '1',
      RUN_SERVICE_PORT: String(await privatePort()),
      RUNTIME_DATABASE_ACCESS: 'tenant-map',
      RUNTIME_DATABASE_TENANT_URLS: JSON.stringify([
        { tenantId: scopes[0], url: urls.entry_executor },
      ]),
      RUN_SERVICE_AUTH_TOKENS: JSON.stringify(identities.map((person) => person.credential)),
    });
    t.after(() => stopChild(deniedApi));
    const deniedDispatcher = childEntry(
      ['-e', controlledSdk, require.resolve('../src/dispatcher-main')],
      { ...executorEnv, RUNTIME_DATABASE_URL: urls.entry_a_api },
    );
    t.after(() => stopChild(deniedDispatcher));
    const deniedWorker = childEntry(['-e', controlledSdk, require.resolve('../../src/worker')], {
      ...executorEnv,
      RUNTIME_DATABASE_URL: db!,
    });
    t.after(() => stopChild(deniedWorker));
    for (const [denied, event] of [
      [deniedApi, 'shared_run_ready'],
      [deniedDispatcher, 'shared_dispatcher_ready'],
      [deniedWorker, 'controlled_worker_running'],
    ] as const) {
      const timeout = AbortSignal.timeout(5000);
      const code = await Promise.race([
        denied.exited,
        new Promise<never>((_resolve, reject) =>
          timeout.addEventListener(
            'abort',
            () => reject(Error('wrong-login entrypoint did not fail')),
            { once: true },
          ),
        ),
      ]);
      assert.equal(code, 1);
      assert.equal(denied.contains(event), false);
    }
    const worker = childEntry(
      ['-e', controlledSdk, require.resolve('../../src/worker')],
      executorEnv,
    );
    t.after(() => stopChild(worker));
    await worker.wait('controlled_worker_running');
    assert.equal(await stopChild(worker), 0);
    assert.equal(await stopChild(api), 0);

    // The policy verification is exercised with the actual protected pools and
    // HTTP health route, without connecting to an authenticated external host.
    const journal = await bindRetirementJournal(owner, randomUUID());
    const policy: ScopedProductionPolicy = {
      version: 1,
      admission: { outstanding: 8, hourly: 20 },
      reconciliation: { hourly: 10 },
      model: { hourlyUnits: 25 },
      retention: { ...journal, retentionMs: 86400000 },
    };
    await owner.bindAdmissionLimits(policy.admission);
    await owner.bindReconciliationLimits(policy.reconciliation);
    await owner.bindModelReservationBudget(policy.model);
    await bindProductionPolicy(owner, policy);
    const protectedTenants = scopes.map((tenantId, index) => ({
      tenantId,
      url: urls[index === 0 ? 'entry_a_api' : 'entry_b_api']!,
    }));
    const signal = new AbortController().signal;
    await assert.rejects(
      openTenantServices(protectedTenants, binding, signal, undefined, undefined, undefined, {}),
      /runtime_production_policy_required/,
    );
    const protectedServices = await openTenantServices(
      protectedTenants,
      binding,
      signal,
      undefined,
      undefined,
      undefined,
      { policy },
    );
    t.after(() => protectedServices.close());
    const healthServer = createRunApi(protectedServices.services, {
      auth: createBearerAuth(JSON.stringify(identities.map((person) => person.credential))),
      checkReady: protectedServices.checkReady,
      deliveryRuntime: 'controlled',
    });
    const healthRuntime = await startSharedRuntime({
      server: healthServer,
      host: '127.0.0.1',
      port: 0,
      initialize: protectedServices.checkReady,
      closeStore: protectedServices.close,
      setReady: () => {},
      onDispatchError: () => assert.fail('unexpected scheduler'),
    });
    t.after(() => healthRuntime.stop());
    const healthAddress = healthServer.address();
    assert(healthAddress && typeof healthAddress === 'object');
    const health = () =>
      fetch('http://127.0.0.1:' + healthAddress.port + '/health', {
        signal: AbortSignal.timeout(3000),
      });
    assert.equal((await health()).status, 200);
    await owner.pool.query('UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1', [
      'admission-limits-v1',
      JSON.stringify({ outstanding: 8, hourly: 19 }),
    ]);
    try {
      assert.equal((await health()).status, 503);
    } finally {
      await owner.pool.query('UPDATE public.isnt_runtime_bindings SET value=$2 WHERE name=$1', [
        'admission-limits-v1',
        JSON.stringify(policy.admission),
      ]);
    }
    assert.equal((await health()).status, 200);
    await healthRuntime.stop();
  },
);

const tlsProductionDb = process.env.SCOPED_TLS_PRODUCTION_ENTRY_TEST_DATABASE_URL;
const productionHostApi = `
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { Connection } = createRequire(process.argv[1])('@temporalio/client');
Connection.connect = async () => { throw Error('production API must not connect to scheduler'); };
const { runSharedApi } = require(process.argv[1]);
const { RunService } = require(process.argv[2]);
const credentials = JSON.parse(process.env.TEST_HOST_IDENTITIES);
const identity = {resolve(req, signal) {
  signal?.throwIfAborted();
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return undefined;
  const tokenHash = createHash('sha256').update(authorization.slice(7)).digest('hex');
  const session = credentials.find(entry => entry.hash === tokenHash);
  return session?.session;
}};
const config = JSON.parse(process.env.TEST_PRODUCTION_HOST);
const { database, temporal, policy, trustedHttpsOrigin } = config;
database.ca = readFileSync(process.env.TEST_DATABASE_CA);
assert.equal(process.env.RUN_SERVICE_AUTH_TOKENS, undefined);
runSharedApi({
  identity,
  service: store => new RunService(store),
  trustedHttpsOrigin,
  transport: {database,temporal,policy}
}).catch(() => { console.error('synthetic production host API failed'); process.exitCode = 1; });
`;

test(
  'actual production API composes trusted HTTPS gateway and protected PostgreSQL TLS with host-resolved identity',
  { skip: !tlsProductionDb, timeout: 30000 },
  async (t) => {
    const parsed = new URL(tlsProductionDb!);
    const caPath = process.env.SCOPED_TLS_TEST_CA_FILE!;
    const ca = await readFile(caPath);
    const transport = {
      host: parsed.hostname,
      port: Number(parsed.port),
      database: parsed.pathname.slice(1),
      ca,
    };
    const temporal = { address: 'scheduler.reference.invalid:7233', namespace: 'production-entry' };
    let destinationRequests = 0;
    const destinationTrap = createServer((_req, res) => {
      destinationRequests += 1;
      res.writeHead(500).end();
    });
    destinationTrap.listen(0, '127.0.0.1');
    await once(destinationTrap, 'listening');
    t.after(
      () =>
        new Promise<void>((resolve) => {
          destinationTrap.close(() => resolve());
          destinationTrap.closeAllConnections();
        }),
    );
    const destinationAddress = destinationTrap.address();
    assert(destinationAddress && typeof destinationAddress !== 'string');
    const privateDestination = 'http://127.0.0.1:' + destinationAddress.port;
    const owner = new Store(tlsProductionDb!, 'scoped', undefined, transport);
    t.after(() => owner.close());
    await new RunService(owner).init();
    await owner.bindExecutor(temporal.address, temporal.namespace, privateDestination);
    const tenants = ['production-entry-north', 'production-entry-south'];
    const roles = [
      'prod_entry_north',
      'prod_entry_south',
      'prod_entry_executor',
      'prod_entry_authority',
    ];
    const urls = new Map<string, string>();
    for (const role of roles) {
      const url = new URL(tlsProductionDb!);
      url.username = role;
      url.password = randomBytes(32).toString('hex');
      await owner.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
      urls.set(role, url.href);
    }
    await installScopedDatabaseBoundary(owner, {
      tenants: tenants.map((tenantId, index) => ({ tenantId, role: roles[index]! })),
      executorRole: roles[2]!,
      authorityRole: roles[3]!,
    });
    const journal = await bindRetirementJournal(owner, randomUUID());
    const policy: ScopedProductionPolicy = {
      version: 1,
      admission: { outstanding: 8, hourly: 20 },
      reconciliation: { hourly: 10 },
      model: { hourlyUnits: 25 },
      retention: { ...journal, retentionMs: 86400000 },
    };
    await owner.bindAdmissionLimits(policy.admission);
    await owner.bindReconciliationLimits(policy.reconciliation);
    await owner.bindModelReservationBudget(policy.model);
    await bindProductionPolicy(owner, policy);

    const people = tenants.map((tenantId) => {
      const token = randomBytes(32).toString('base64url');
      return {
        token,
        config: {
          hash: createHash('sha256').update(token).digest('hex'),
          session: {
            principal: { tenantId, actorId: 'production-host-runner', role: 'runner' },
            expiresAt: Date.now() + 120000,
          },
        },
      };
    });
    const apiPort = await privatePort();
    let authority = '';
    const gateway = httpsServer(
      {
        key: await readFile(process.env.SCOPED_TLS_PRODUCTION_GATEWAY_KEY!),
        cert: await readFile(process.env.SCOPED_TLS_PRODUCTION_GATEWAY_CERT!),
      },
      (req, res) => {
        if (
          req.headers.host !== authority ||
          (req.headers.origin !== undefined && req.headers.origin !== 'https://' + authority)
        ) {
          res.writeHead(403).end();
          return;
        }
        const upstream = upstreamRequest(
          {
            hostname: '127.0.0.1',
            port: apiPort,
            method: req.method,
            path: req.url,
            headers: {
              host: authority,
              ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
              ...(req.headers['content-type']
                ? { 'content-type': req.headers['content-type'] }
                : {}),
              ...(req.headers.origin ? { origin: req.headers.origin } : {}),
            },
          },
          (upstreamResponse) => {
            res.writeHead(upstreamResponse.statusCode ?? 502);
            upstreamResponse.pipe(res);
          },
        );
        upstream.on('error', () => res.writeHead(502).end());
        req.pipe(upstream);
      },
    );
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    t.after(
      () =>
        new Promise<void>((resolve) => {
          gateway.close(() => resolve());
          gateway.closeAllConnections();
        }),
    );
    const gatewayAddress = gateway.address();
    assert(gatewayAddress && typeof gatewayAddress !== 'string');
    const gatewayPort = gatewayAddress.port;
    authority = 'localhost:' + gatewayPort;
    const trustedHttpsOrigin = 'https://' + authority;
    const api = childEntry(
      ['-e', productionHostApi, require.resolve('../src/main'), require.resolve('../src/service')],
      {
        RUN_SERVICE_MODE: 'production',
        RUN_SERVICE_PORT: String(apiPort),
        DESTINATION_URL: privateDestination,
        RUNTIME_DATABASE_ACCESS: 'tenant-map',
        RUNTIME_DATABASE_TENANT_URLS: JSON.stringify(
          tenants.map((tenantId, index) => ({ tenantId, url: urls.get(roles[index]!) })),
        ),
        TEST_DATABASE_CA: caPath,
        TEST_HOST_IDENTITIES: JSON.stringify(people.map((person) => person.config)),
        TEST_PRODUCTION_HOST: JSON.stringify({
          database: { host: transport.host, port: transport.port, database: transport.database },
          temporal,
          policy,
          trustedHttpsOrigin,
        }),
      },
    );
    t.after(() => stopChild(api));
    await api.wait('shared_run_ready');

    async function throughGateway(path: string, token?: string, body?: unknown, origin?: string) {
      return new Promise<{ status: number; body: unknown; verified: boolean }>(
        (resolve, reject) => {
          const request = httpsRequest(
            {
              hostname: '127.0.0.1',
              port: gatewayPort,
              servername: 'localhost',
              ca,
              rejectUnauthorized: true,
              method: body === undefined ? 'GET' : 'POST',
              path,
              headers: {
                host: authority,
                ...(token ? { authorization: 'Bearer ' + token } : {}),
                ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
                ...(origin ? { origin } : {}),
              },
              timeout: 5000,
            },
            (response) => {
              const verified =
                'authorized' in response.socket && response.socket.authorized === true;
              let text = '';
              response.setEncoding('utf8').on('data', (chunk) => {
                text += chunk;
              });
              response.on('end', () => {
                try {
                  resolve({
                    status: response.statusCode!,
                    body: text ? JSON.parse(text) : undefined,
                    verified,
                  });
                } catch (error) {
                  reject(error);
                }
              });
              response.on('error', reject);
            },
          );
          request.on('error', reject);
          request.on('timeout', () => request.destroy(Error('fixture gateway deadline')));
          request.end(body === undefined ? undefined : JSON.stringify(body));
        },
      );
    }
    const health = await throughGateway('/health');
    assert.equal(health.status, 200);
    assert.equal(health.verified, true);
    const submit = {
      version: 1,
      workflow: 'document-report',
      requestId: randomUUID(),
      input: { sourceId: 'production-entry', text: 'synthetic HTTPS entry report' },
    };
    assert.equal((await throughGateway('/v1/runs', undefined, submit)).status, 401);
    assert.equal(
      (await throughGateway('/v1/runs', people[0]!.token, submit, 'https://wrong.invalid')).status,
      403,
    );
    const admitted = await throughGateway('/v1/runs', people[0]!.token, submit, trustedHttpsOrigin);
    assert.equal(admitted.status, 202);
    assert.equal(admitted.verified, true);
    assert(admitted.body && typeof admitted.body === 'object' && 'id' in admitted.body);
    const id = String(admitted.body.id);
    const duplicate = await throughGateway('/v1/chat/commands', people[0]!.token, submit);
    assert.equal(duplicate.status, 200);
    assert.deepEqual(duplicate.body, admitted.body);
    assert.equal((await throughGateway('/v1/runs/' + id, people[1]!.token)).status, 404);
    assert.equal((await throughGateway('/v1/runs/' + id, people[0]!.token)).status, 200);
    const observed = await owner.pool.query(
      'SELECT a.usename, s.ssl FROM pg_stat_activity a JOIN pg_stat_ssl s ON s.pid=a.pid WHERE a.usename=ANY($1::text[])',
      [roles.slice(0, 2)],
    );
    assert.deepEqual(
      new Set(observed.rows.filter((row) => row.ssl).map((row) => row.usename)),
      new Set(roles.slice(0, 2)),
    );
    assert(observed.rows.every((row) => row.ssl === true));
    const outbox = await owner.pool.query(
      'SELECT delivery_status FROM runtime_outbox WHERE reference_id=$1',
      [id],
    );
    assert.deepEqual(outbox.rows, [{ delivery_status: 'pending' }]);
    assert.equal(destinationRequests, 0);
    assert.equal(await stopChild(api), 0);
    assert.equal(destinationRequests, 0);
  },
);
