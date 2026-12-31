import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { runWorkerLifecycle } from '../src/worker-lifecycle';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const stages = [
  'store.create',
  'store.init',
  'connect',
  'telemetry.create',
  'worker.create',
  'worker.run',
] as const;
const cleanup = ['telemetry.stop', 'connection.close', 'store.close'];

function fixture(
  options: { failure?: string; cleanupFailures?: string[]; hold?: string; holdRun?: boolean } = {},
) {
  const events: string[] = [];
  const controller = new AbortController();
  const entered = deferred(),
    runEntered = deferred(),
    release = deferred(),
    drained = deferred();
  const failure = new Error('injected_primary_failure');
  const cleanupErrors = (options.cleanupFailures ?? []).map((name) => new Error(name));
  let state = 'INITIALIZED';
  function record(name: string) {
    events.push(name);
    if (options.failure === name) throw failure;
    const index = options.cleanupFailures?.indexOf(name) ?? -1;
    if (index >= 0) throw cleanupErrors[index];
  }
  async function step(name: string) {
    record(name);
    if (options.hold === name) {
      entered.resolve();
      await release.promise;
    }
  }
  const store = { close: async () => record('store.close') };
  const connection = {
    close: async () => {
      assert(
        ['INITIALIZED', 'STOPPED', 'FAILED'].includes(state),
        'connection closed while worker still owns reference',
      );
      record('connection.close');
    },
  };
  const telemetry = { stop: () => record('telemetry.stop') };
  const worker = {
    getState: () => state,
    async run() {
      assert.equal(state, 'INITIALIZED');
      state = 'RUNNING';
      try {
        record('worker.run');
        if (options.holdRun) {
          runEntered.resolve();
          await drained.promise;
        }
        state = 'STOPPED';
        events.push('worker.drained');
      } catch (error) {
        state = 'FAILED';
        throw error;
      }
    },
    shutdown() {
      assert.equal(state, 'RUNNING');
      record('worker.shutdown');
      state = 'DRAINING';
    },
  };
  const resources = {
    async createStore() {
      await step('store.create');
      return store;
    },
    async initialize() {
      await step('store.init');
    },
    async connect() {
      await step('connect');
      return connection;
    },
    createTelemetry() {
      record('telemetry.create');
      return telemetry;
    },
    async createWorker() {
      await step('worker.create');
      return worker;
    },
  };
  return {
    controller,
    events,
    failure,
    cleanupErrors,
    entered,
    runEntered,
    release,
    drained,
    worker,
    run: () => runWorkerLifecycle(resources, controller.signal),
  };
}

test('failure at each startup/run stage releases all acquired resources in reverse order', async () => {
  const expected = [
    [],
    ['store.close'],
    ['store.close'],
    ['connection.close', 'store.close'],
    cleanup,
    cleanup,
  ];
  for (const [index, failure] of stages.entries()) {
    const f = fixture({ failure });
    await assert.rejects(f.run(), (error) => error === f.failure);
    assert.deepEqual(f.events, [...stages.slice(0, index + 1), ...expected[index]!], failure);
  }
});

test('run drains before telemetry, connection and store close; cleanup failures do not mask execution failure', async () => {
  const complete = fixture();
  await complete.run();
  assert.deepEqual(complete.events, [...stages, 'worker.drained', ...cleanup]);
  const f = fixture({ failure: 'worker.run', cleanupFailures: cleanup });
  await assert.rejects(f.run(), (error: unknown) => {
    assert(error instanceof AggregateError);
    assert.equal(error.cause, f.failure);
    assert.deepEqual(error.errors, [f.failure, ...f.cleanupErrors]);
    return true;
  });
  assert.deepEqual(f.events, [...stages, ...cleanup]);
  const cleanupOnly = fixture({ cleanupFailures: ['connection.close'] });
  await assert.rejects(cleanupOnly.run(), (error) => error === cleanupOnly.cleanupErrors[0]);
  assert.deepEqual(cleanupOnly.events, [...stages, 'worker.drained', ...cleanup]);
});

test('abort before startup and while acquiring a store, initializing or connecting waits for returned resources then closes them', async () => {
  const pre = fixture();
  pre.controller.abort();
  await pre.run();
  assert.deepEqual(pre.events, []);
  for (const [hold, expected] of [
    ['store.create', ['store.create', 'store.close']],
    ['store.init', ['store.create', 'store.init', 'store.close']],
    ['connect', ['store.create', 'store.init', 'connect', 'connection.close', 'store.close']],
  ] as const) {
    const f = fixture({ hold });
    const running = f.run();
    await f.entered.promise;
    f.controller.abort();
    f.controller.abort();
    assert.equal(f.events.at(-1), hold);
    f.release.resolve();
    await running;
    assert.deepEqual(f.events, expected);
  }
});

test('worker creation finishing after abort starts and drains the initialized worker exactly once', async () => {
  const f = fixture({ hold: 'worker.create', holdRun: true });
  const running = f.run();
  await f.entered.promise;
  f.controller.abort();
  f.release.resolve();
  await f.runEntered.promise;
  assert.deepEqual(f.events, [...stages, 'worker.shutdown']);
  f.controller.abort();
  f.drained.resolve();
  await running;
  assert.deepEqual(f.events, [...stages, 'worker.shutdown', 'worker.drained', ...cleanup]);
});

test('abort during run requests graceful drain, and SDK-first shutdown is not requested twice', async () => {
  for (const sdkFirst of [false, true]) {
    const f = fixture({ holdRun: true });
    const running = f.run();
    await f.runEntered.promise;
    if (sdkFirst) f.worker.shutdown();
    f.controller.abort();
    f.controller.abort();
    assert.deepEqual(f.events, [...stages, 'worker.shutdown']);
    f.drained.resolve();
    await running;
    assert.deepEqual(f.events, [...stages, 'worker.shutdown', 'worker.drained', ...cleanup]);
  }
});

// Exercise signal wiring in the compiled entrypoint. Its resources are supplied
// by this test child only, so no Temporal or database connection is attempted.
test('worker entrypoint catches startup signals, drains a late worker, and removes signal handlers', () => {
  const script = `
    const Module=require('node:module');const original=Module._load;
    const events=[];let state='INITIALIZED',finish;
    const stage=process.argv[2];
    const step=name=>{events.push(name);if(name===stage)process.emit('SIGTERM');};
    const store={assertNoProductionPolicy:async()=>{},init:async()=>step('store.init'),bindExecutor:async()=>step('store.bind'),close:async()=>step('store.close')};
    const connection={close:async()=>step('connection.close')};
    const telemetry={stop:()=>step('telemetry.stop')};
    const worker={getState:()=>state,run(){state='RUNNING';return new Promise(done=>{finish=done;step('worker.run');});},shutdown(){if(state!=='RUNNING')throw Error('duplicate_shutdown');state='STOPPED';step('worker.shutdown');finish();}};
    Module._load=function(id,...args){switch(id){
      case '@temporalio/worker':return {NativeConnection:{connect:async()=>{step('connect');return connection;}},Worker:{create:async()=>{step('worker.create');return worker;}}};
      case './store':return {Store:function(){step('store.create');return store;}};
      case './runtime-profile':return {scopedDeploymentTransport:value=>value,scopedDeploymentPolicy:()=>({}),runtimeProfile:()=>({profile:'scoped',revision:'v2',address:'controlled',namespace:'fixture',destination:'controlled'})};
      case './telemetry':return {runnerTelemetry:()=>{step('telemetry.create');return telemetry;}};
      case './activities':return {activities:()=>({})};
      case './contracts':return {taskQueue:'fixture'};
      case './operator-store':return {OperatorStore:class{}};
      case './operator-activities':return {operatorActivities:()=>({})};
      default:return original.call(this,id,...args);
    }};
    process.on('exit',()=>console.log(JSON.stringify({events,remaining:process.listenerCount('SIGTERM')})));
    require(process.argv[1]).runSharedWorker().catch(error=>{console.error(error);process.exitCode=1;});
  `;
  for (const [stage, expected] of [
    ['store.init', ['store.create', 'store.init', 'store.close']],
    [
      'worker.create',
      [
        'store.create',
        'store.init',
        'store.bind',
        'connect',
        'telemetry.create',
        'worker.create',
        'worker.run',
        'worker.shutdown',
        ...cleanup,
      ],
    ],
    [
      'worker.run',
      [
        'store.create',
        'store.init',
        'store.bind',
        'connect',
        'telemetry.create',
        'worker.create',
        'worker.run',
        'worker.shutdown',
        ...cleanup,
      ],
    ],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      ['-e', script, require.resolve('../src/worker'), stage],
      { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)!), {
      events: expected,
      remaining: 0,
    });
  }
});
