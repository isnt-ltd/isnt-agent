import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scripts = fileURLToPath(new URL('.', import.meta.url));
// Explicitly opt into a saved source snapshot when reproducing a regression.
const source = process.env.SCOPED_BROWSER_LIFECYCLE_SOURCE || scripts;
const timeout = 10_000;

async function until(callback, description) {
  const deadline = Date.now() + timeout;
  do {
    const result = await callback();
    if (result) return result;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

function alive(pid) {
  try {
    const state = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return !!state.trim() && !state.trim().startsWith('Z');
  } catch {
    return false;
  }
}

function matchesFixture(pid, root) {
  if (!alive(pid)) return false;
  try {
    const command = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return command.includes(root);
  } catch {
    return false;
  }
}

async function fixture(t, scenario, mode = '--serve') {
  const root = await mkdtemp(join(tmpdir(), 'scoped-lifecycle-test-'));
  const bin = join(root, 'bin');
  const scratch = join(root, 'tmp');
  const eventsPath = join(root, 'events');
  await mkdir(bin);
  await mkdir(scratch);
  await mkdir(join(root, 'runtime-fixture', 'node_modules'), { recursive: true });
  await cp(source, join(root, 'scripts'), { recursive: true });
  await writeFile(eventsPath, '');
  const events = async () =>
    (await readFile(eventsPath, 'utf8')).trim().split('\n').filter(Boolean);
  const put = async (path, code, mode = 0o600) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, code, { mode });
  };
  const executable = (name, body) => put(join(bin, name), `#!${process.execPath}\n${body}`, 0o700);
  const record = `const record = line => require('node:fs').appendFileSync(process.env.EVENTS, line + '\\n');`;
  await executable(
    'npm',
    `
    ${record}
    const fs = require('node:fs');
    const path = require('node:path');
    const {spawn} = require('node:child_process');
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--outDir') + 1];
    if (args.includes('@isnt/web')) {
      record('web-build');
      fs.mkdirSync(output, {recursive:true});
      if (['interrupt','orphan','build-failure','group-denied'].includes(process.env.SCENARIO)) {
        const descendant = spawn(process.execPath, ['-e',
          ${JSON.stringify(`${record}\nrecord('descendant-ready:' + process.pid); setInterval(() => {}, 1000);`)},
          process.env.FIXTURE_ROOT
        ], {stdio:'ignore'});
        descendant.unref();
        const ready = () => fs.readFileSync(process.env.EVENTS,'utf8').includes('descendant-ready:' + descendant.pid);
        const wait = setInterval(() => {
          if (!ready()) return;
          clearInterval(wait);
          record('build-ready:' + process.pid);
          if (process.env.SCENARIO === 'orphan') process.exit(0);
          if (process.env.SCENARIO === 'build-failure') process.exit(42);
          setInterval(() => {},1000);
        },10);
      }
    } else {
      record('runtime-build');
      fs.cpSync(path.join(process.env.FIXTURE_ROOT,'compiled'),output,{recursive:true});
    }
  `,
  );
  await executable('pg_config', `console.log(${JSON.stringify(bin)});`);
  await executable(
    'initdb',
    `${record}
    record('initdb');
    require('node:fs').mkdirSync(process.argv[process.argv.indexOf('-D')+1],{recursive:true});
    if (process.env.SCENARIO === 'init-denied') {
      const file = process.argv.find(arg => arg.startsWith('--pwfile=')).slice('--pwfile='.length);
      require('node:fs').unlinkSync(file);
      require('node:fs').mkdirSync(file); // force unlink to fail without retaining any password
    }
    if (['init-interrupt','init-denied'].includes(process.env.SCENARIO)) {
      record('init-ready:' + process.pid);
      setInterval(() => {}, 1000);
    }`,
  );
  await executable('createdb', `${record}\nrecord('createdb');`);
  await executable(
    'pg_ctl',
    `${record}
    const fs = require('node:fs');
    const path = require('node:path');
    const dataDirectory = process.argv[process.argv.indexOf('-D')+1];
    const pidfile = path.join(dataDirectory,'postmaster.pid');
    if (process.argv.includes('start')) {
      const reportedDirectory = process.env.SCENARIO === 'wrong-data-path' ? process.env.FIXTURE_ROOT : dataDirectory;
      // A real postmaster records its PID and data directory on separate lines.
      fs.writeFileSync(pidfile, String(process.pid) + '\\n' + fs.realpathSync(reportedDirectory) + '\\n');
      record('pg_ctl:start');
      record('pg-ready:' + process.pid);
      if (process.env.SCENARIO === 'pg-failure') process.exit(42);
      if (process.env.SCENARIO === 'pg-interrupt') {
        const gate = path.join(process.env.FIXTURE_ROOT,'release-pg');
        const wait = setInterval(() => { if (fs.existsSync(gate)) clearInterval(wait); },10);
      }
    } else if (process.argv.includes('stop')) {
      record('pg_ctl:stop');
      if (process.env.SCENARIO === 'stop-failure') process.exit(1);
      fs.rmSync(pidfile,{force:true});
    } else if (process.argv.includes('status')) {
      process.exit(fs.existsSync(pidfile) ? 0 : 3);
    }
  `,
  );
  // Fake compiled entry points use real in-process loopback servers, no database or browser.
  const compiled = join(root, 'compiled');
  for (const [file, body] of Object.entries({
    'src/store.js': `exports.Store = class { async close() { record('store-close'); } };`,
    'run-service/src/service.js': `exports.RunService = class { async init() { record('service-init'); } };`,
    'run-service/src/api.js': `exports.createRunApi = () => require('node:http').createServer();`,
    'run-service/src/auth.js': `exports.createBearerAuth = () => () => {};`,
    'run-service/src/browser-assets.js': `exports.loadBrowserAssets = async () => { if (process.env.SCENARIO === 'startup-failure') throw Error('injected startup failure'); };`,
    'src/dispatch.js': `exports.dispatcher = () => async () => {};`,
    'src/activities.js': `exports.activities = () => ({});`,
    'src/destination.js': `exports.destination = () => ({server:require('node:http').createServer(), close() { record('target-close'); }});`,
    'src/contracts.js': `exports.workflowId = () => 'stub';`,
  }))
    await put(join(compiled, file), `${record}\n${body}`);
  const options = [];
  if (['group-denied', 'init-denied'].includes(scenario)) {
    const hook = join(root, 'denied.mjs');
    await put(
      hook,
      `import { readFileSync } from 'node:fs';
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (process.env.SCENARIO === 'group-denied' || readFileSync(process.env.EVENTS,'utf8').split('\\n').includes('init-ready:' + (-pid))) {
          throw Object.assign(new Error('simulated signal denial'), {code:'EPERM'});
        }
        return kill(pid, signal);
      };`,
    );
    options.push('--import', hook);
  }
  const launcher = spawn(
    process.execPath,
    [...options, join(root, 'scripts', 'scoped-browser.mjs'), mode],
    {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: bin,
        TMPDIR: scratch,
        EVENTS: eventsPath,
        SCENARIO: scenario,
        FIXTURE_ROOT: root,
      },
    },
  );
  let output = '';
  for (const stream of [launcher.stdout, launcher.stderr])
    stream.on('data', (chunk) => {
      output += chunk;
    });
  let result;
  launcher.once('exit', (code, signal) => {
    result = { code, signal };
  });
  t.after(async () => {
    // Both PID records come from descendants created by this test, and the launcher
    // is a new process group. Clean up only those owned children if assertions fail.
    const owned = [
      launcher.pid,
      ...(await events())
        .filter((line) => /^(build|descendant|pg|init)-ready:/.test(line))
        .map((line) => Number(line.split(':')[1])),
    ];
    if (matchesFixture(launcher.pid, root))
      try {
        process.kill(-launcher.pid, 'SIGKILL');
      } catch {}
    for (const pid of owned) {
      if (matchesFixture(pid, root))
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
    }
    await until(() => owned.every((pid) => !matchesFixture(pid, root)), 'owned process cleanup');
    await rm(root, { recursive: true, force: true });
  });
  return {
    scratch,
    events,
    signal: (signal) => launcher.kill(signal),
    waitReady: () =>
      until(() => output.includes('Press Control-C'), `launcher readiness (${output})`),
    waitBuild: async () => {
      await until(
        async () => (await events()).some((line) => line.startsWith('build-ready:')),
        'fake build readiness',
      );
      const logs = await events();
      return Number(logs.find((line) => line.startsWith('descendant-ready:')).split(':')[1]);
    },
    waitPg: () =>
      until(async () => (await events()).includes('pg_ctl:start'), 'fake postgres start'),
    releasePg: () => writeFile(join(root, 'release-pg'), ''),
    get output() {
      return output;
    },
    waitExit: () => until(() => result, `launcher exit (${output})`),
  };
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`startup ${signal} stops the build descendant and removes the temp directory`, async (t) => {
    const run = await fixture(t, 'interrupt');
    const descendant = await run.waitBuild();
    assert.ok(alive(descendant));
    assert.equal(run.signal(signal), true);
    const exit = await run.waitExit();
    const snapshot = {
      exit,
      remaining: await readdir(run.scratch),
      descendantAlive: alive(descendant),
    };
    assert.deepEqual(snapshot, {
      exit: { code: 0, signal: null },
      remaining: [],
      descendantAlive: false,
    });
    assert.ok(!(await run.events()).includes('runtime-build'));
  });
}

test('interrupted --check fails without starting later setup', async (t) => {
  const run = await fixture(t, 'interrupt', '--check');
  const descendant = await run.waitBuild();
  run.signal('SIGTERM');
  const exit = await run.waitExit();
  assert.ok(Number.isInteger(exit.code) && exit.code !== 0);
  assert.equal(alive(descendant), false);
  assert.deepEqual(await readdir(run.scratch), []);
  assert.ok(!(await run.events()).includes('runtime-build'));
});

test('successful build leader exit reclaims its remaining descendant', async (t) => {
  const run = await fixture(t, 'orphan');
  const descendant = await run.waitBuild();
  await run.waitReady();
  await until(() => !alive(descendant), 'build descendant exit after leader');
  run.signal('SIGTERM');
  assert.deepEqual(await run.waitExit(), { code: 0, signal: null });
  assert.deepEqual(await readdir(run.scratch), []);
});

test('failed build cleans up its descendant and temporary directory without starting postgres', async (t) => {
  const run = await fixture(t, 'build-failure');
  const descendant = await run.waitBuild();
  const exit = await run.waitExit();
  assert.ok(Number.isInteger(exit.code) && exit.code !== 0);
  await until(() => !alive(descendant), 'failed build descendant exit');
  assert.deepEqual(await readdir(run.scratch), []);
  assert.ok(!(await run.events()).includes('pg_ctl:start'));
});

test('signal during postgres startup settles the startup command and stops the private cluster', async (t) => {
  const run = await fixture(t, 'pg-interrupt');
  await run.waitPg();
  run.signal('SIGTERM');
  run.signal('SIGINT');
  await run.releasePg();
  assert.deepEqual(await run.waitExit(), { code: 0, signal: null });
  const events = await run.events();
  assert.equal(events.filter((event) => event === 'pg_ctl:stop').length, 1);
  assert.ok(!events.includes('createdb'));
  assert.ok(!run.output.includes('Press Control-C'));
  assert.deepEqual(await readdir(run.scratch), []);
});

test('signal during initdb ends initialization without starting a database', async (t) => {
  const run = await fixture(t, 'init-interrupt');
  const pid = await until(
    async () =>
      Number((await run.events()).find((line) => line.startsWith('init-ready:'))?.split(':')[1]),
    'initdb',
  );
  run.signal('SIGTERM');
  assert.deepEqual(await run.waitExit(), { code: 0, signal: null });
  assert.equal(alive(pid), false);
  assert.ok(!(await run.events()).includes('pg_ctl:start'));
  assert.deepEqual(await readdir(run.scratch), []);
});

test('unconfirmed database stop reports the retained directory and removes the token file', async (t) => {
  const run = await fixture(t, 'stop-failure');
  await run.waitReady();
  run.signal('SIGTERM');
  assert.notEqual((await run.waitExit()).code, 0);
  const dirs = await readdir(run.scratch);
  assert.equal(dirs.length, 1);
  const retained = join(run.scratch, dirs[0]);
  assert.ok(run.output.includes('Fixture retained at ' + retained));
  assert.ok(!(await readdir(retained)).includes('browser-test-tokens.json'));
  assert.ok((await readdir(join(retained, 'db'))).includes('postmaster.pid'));
});

test('a mismatched private database PID record never invokes stop and retains the fixture', async (t) => {
  const run = await fixture(t, 'wrong-data-path');
  await run.waitReady();
  run.signal('SIGTERM');
  assert.notEqual((await run.waitExit()).code, 0);
  const dirs = await readdir(run.scratch);
  assert.equal(dirs.length, 1);
  const retained = join(run.scratch, dirs[0]);
  assert.ok(run.output.includes('Fixture retained at ' + retained));
  assert.ok(!(await run.events()).includes('pg_ctl:stop'));
  assert.ok(!(await readdir(retained)).includes('browser-test-tokens.json'));
  assert.ok((await readdir(join(retained, 'db'))).includes('postmaster.pid'));
});

test('simulated group signal denial exits with the retained path and skips later setup', async (t) => {
  const run = await fixture(t, 'group-denied');
  await run.waitBuild();
  run.signal('SIGTERM');
  const exit = await run.waitExit();
  assert.ok(Number.isInteger(exit.code) && exit.code !== 0);
  const dirs = await readdir(run.scratch);
  assert.equal(dirs.length, 1);
  assert.ok(
    run.output.includes(
      'Could not confirm command shutdown. Fixture retained at ' + join(run.scratch, dirs[0]),
    ),
  );
  assert.ok(!(await run.events()).includes('runtime-build'));
});

test('initdb signal denial survives simultaneous password-file cleanup failure', async (t) => {
  const run = await fixture(t, 'init-denied');
  await until(
    async () => (await run.events()).some((line) => line.startsWith('init-ready:')),
    'initdb',
  );
  run.signal('SIGTERM');
  const exit = await run.waitExit();
  assert.ok(Number.isInteger(exit.code) && exit.code !== 0);
  const dirs = await readdir(run.scratch);
  assert.equal(dirs.length, 1);
  assert.ok(run.output.includes('Could not remove private initialization password file'));
  assert.ok(
    run.output.includes(
      'Could not confirm command shutdown. Fixture retained at ' + join(run.scratch, dirs[0]),
    ),
  );
  assert.ok(!(await run.events()).includes('pg_ctl:start'));
});

test('postgres start failure stops the partially started private cluster', async (t) => {
  const run = await fixture(t, 'pg-failure');
  const exit = await run.waitExit();
  assert.ok(Number.isInteger(exit.code) && exit.code !== 0);
  const events = await run.events();
  assert.equal(events.filter((event) => event === 'pg_ctl:stop').length, 1);
  assert.ok(!events.includes('createdb'));
  assert.deepEqual(await readdir(run.scratch), []);
});

test('startup failure after postgres start closes the acquired resources', async (t) => {
  const run = await fixture(t, 'startup-failure');
  const exit = await run.waitExit();
  assert.ok(Number.isInteger(exit.code) && exit.code !== 0);
  assert.deepEqual((await run.events()).slice(-3), ['target-close', 'store-close', 'pg_ctl:stop']);
  assert.deepEqual(await readdir(run.scratch), []);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`ready launcher shuts down on ${signal}`, async (t) => {
    const run = await fixture(t, 'normal');
    await run.waitReady();
    run.signal(signal);
    assert.deepEqual(await run.waitExit(), { code: 0, signal: null });
    assert.deepEqual((await run.events()).slice(-3), [
      'target-close',
      'store-close',
      'pg_ctl:stop',
    ]);
    assert.deepEqual(await readdir(run.scratch), []);
  });
}
