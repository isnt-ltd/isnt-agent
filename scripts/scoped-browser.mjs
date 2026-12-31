// Disposable browser integration only. The regular shared API always constructs a Temporal Client.
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FixtureGroupStopError, runScopedCommand } from './scoped-command.mjs';
import { startScopedPostgres } from './disposable-postgres.mjs';
import {
  createFixtureCleanupStack,
  BrowserCleanupError,
  armPostCleanupWatchdog,
} from './scoped-browser-cleanup.mjs';

const mode = process.argv[2];
const exampleRegion =
  mode === '--serve' && process.argv.length === 4 && process.argv[3] === '--example-region';
if (!['--check', '--serve'].includes(mode) || (process.argv.length !== 3 && !exampleRegion)) {
  throw new Error('Usage: node scripts/scoped-browser.mjs --check | --serve [--example-region]');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = join(root, 'runtime-fixture');
const load = createRequire(import.meta.url);
const shutdown = new AbortController();
const { signal } = shutdown;
function interrupt() {
  shutdown.abort();
  if (mode === '--check') process.exitCode = 1;
}
const resources = createFixtureCleanupStack(() => {
  canRemove = false;
});
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function close(server) {
  if (!server?.listening) return;
  const done = new Promise((resolveClose) => server.close(resolveClose));
  server.closeAllConnections?.();
  await done;
}
function credential(tenantId, actorId, role, expiresAt) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    entry: {
      tenantId,
      actorId,
      role,
      expiresAt,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
    },
  };
}

// Only scheduling is controlled. Admission, proposals, authorization, activities,
// destination HTTP requests, effect ledger, receipts and replay use the shipping code.
function controlledClient(base, workflowId, capability, reportEvidence, roleWithdrawal) {
  const runs = new Map(),
    updates = new Map();
  async function update(id, name, options) {
    const run = runs.get(id);
    const input = run?.input;
    const [command] = options.args;
    if (!input || command !== options.updateId) throw new Error('invalid_fixture_delivery');
    if (run.capability) {
      capability.recordScheduler(name, { input, command });
      if (name === 'reviseProposal') {
        const revised = await base.reviseCapability(input, command);
        capability.recordScheduler('revised', revised);
        runs.set(id, {
          input: capability.capabilityWorkflowReference.parse(revised),
          capability: true,
        });
        return revised.proposalDigest;
      }
      if (name !== 'reviewDecision') throw new Error('unsupported_fixture_update');
      const decision = await base.decideCapability(input, command);
      capability.recordScheduler('decision', decision);
      if (decision === 'approve') {
        capability.recordScheduler('write', input);
        const result = await base.writeCapability(input);
        capability.recordScheduler('writeOutcome', result);
        capability.recordScheduler('retryWrite', input);
        const replay = await base.writeCapability(input);
        capability.recordScheduler('retryOutcome', replay);
        if (replay.status !== result.status) throw new Error('inconsistent_fixture_replay');
        capability.recordScheduler('transition', { input, status: result.status, result });
        await base.transitionCapability(input, result.status, result);
      }
      return decision;
    }
    if (name === 'reviseProposal') {
      const revised = await base.revise(input, command);
      runs.set(id, { input: revised, capability: false });
      return revised.proposalDigest;
    }
    if (name !== 'reviewDecision') throw new Error('unsupported_fixture_update');
    const decision = await base.decide(input, command);
    if (decision === 'approve') {
      const withdrawing = roleWithdrawal?.runId === input.runId;
      if (withdrawing) await roleWithdrawal.revoke();
      try {
        const result = await base.write(input);
        if (withdrawing) throw new Error('withdrawn_role_claim_succeeded');
        await base.transition(input, result.status, result);
      } catch (error) {
        if (!withdrawing || error?.code !== 'role_revoked') throw error;
        // Mirror the native failure projection after the real claim rejects.
        await base.transition(input, 'failed');
      }
    }
    return decision;
  }
  return {
    // This client does not simulate RPC deadlines, worker death or Temporal history.
    withDeadline: (_deadline, call) => call(),
    withAbortSignal: (_signal, call) => call(),
    workflow: {
      async start(name, options) {
        const [input] = options.args;
        if (name === 'documentReport') {
          if (
            typeof input !== 'string' ||
            options.args.length !== 2 ||
            !options.workflowId.endsWith('/' + input)
          )
            throw new Error('invalid_fixture_workflow');
          if (!updates.has(options.workflowId)) {
            reportEvidence?.recordStart(options.args);
            const report = base.documentReport(input, options.args[1]).catch((error) => {
              updates.delete(options.workflowId);
              throw error;
            });
            updates.set(options.workflowId, report);
          }
          await updates.get(options.workflowId);
          return;
        }
        if (name === 'reconcileEffect') {
          if (options.workflowId !== 'isnt-reconcile/' + input)
            throw new Error('invalid_fixture_workflow');
          if (!updates.has(options.workflowId)) {
            const lookup = base.reconcileReceipt(input).catch((error) => {
              updates.delete(options.workflowId);
              throw error;
            });
            updates.set(options.workflowId, lookup);
          }
          await updates.get(options.workflowId);
          return;
        }
        if (name === 'reviewedCapability') {
          const ref = capability.capabilityWorkflowReference.parse(input);
          if (options.args.length !== 1 || !options.workflowId.endsWith('/' + ref.runId))
            throw new Error('invalid_fixture_workflow');
          if (!runs.has(options.workflowId)) {
            capability.recordScheduler('start', options.args);
            await base.prepareCapability(ref);
            runs.set(options.workflowId, { input: ref, capability: true });
          }
          return;
        }
        if (name !== 'reviewedUpdate' || options.workflowId !== workflowId(input))
          throw new Error('invalid_fixture_workflow');
        if (!runs.has(options.workflowId)) {
          await base.prepare(input);
          runs.set(options.workflowId, { input, capability: false });
        }
      },
      getHandle(id) {
        return {
          async cancel() {
            runs.delete(id);
          },
          async executeUpdate(name, options) {
            const key = id + '/' + options.updateId;
            if (!updates.has(key)) {
              const delivery = update(id, name, options).catch((error) => {
                updates.delete(key);
                throw error;
              });
              updates.set(key, delivery);
            }
            return updates.get(key);
          },
        };
      },
    },
  };
}

let temporary;
let canRemove = true;
try {
  temporary = await mkdtemp(join(tmpdir(), 'isnt-scoped-ui-'));
  resources.defer(() => {
    if (canRemove) return rm(temporary, { force: true, recursive: true });
    console.log('Launcher cleanup: private directory retained');
  }, 'private directory');
  const build = join(temporary, 'dist');
  const web = join(temporary, 'web');
  const buildWeb = (pin) =>
    runScopedCommand(
      'npm',
      [
        'run',
        'build',
        '--workspace',
        '@isnt/web',
        '--',
        '--configLoader',
        'runner',
        '--outDir',
        web,
      ],
      root,
      signal,
      { ...process.env, VITE_ISNT_EXAMPLE_REGION_PIN: pin ? JSON.stringify(pin) : '' },
    );
  if (!exampleRegion) await buildWeb();
  await runScopedCommand(
    'npm',
    ['--prefix', runtime, 'run', 'build:shared', '--', '--outDir', build],
    root,
    signal,
  );
  await symlink(join(runtime, 'node_modules'), join(temporary, 'node_modules'), 'dir');
  signal.throwIfAborted();
  const { Store } = load(join(build, 'src/store.js'));
  const { RunService } = load(join(build, 'run-service/src/service.js'));
  const { createRunApi } = load(join(build, 'run-service/src/api.js'));
  const { createBearerAuth } = load(join(build, 'run-service/src/auth.js'));
  const { loadBrowserAssets } = load(join(build, 'run-service/src/browser-assets.js'));
  const { dispatcher } = load(join(build, 'src/dispatch.js'));
  const { activities } = load(join(build, 'src/activities.js'));
  const { destination } = load(join(build, 'src/destination.js'));
  const { workflowId } = load(join(build, 'src/contracts.js'));
  let region, regionReader;
  if (exampleRegion) {
    const path = join(build, 'run-service/src/examples/region-agent.js');
    const { createRegionApplication, regionFixtureReader } = load(path);
    const implementation = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    region = createRegionApplication(implementation, 'tenant-a');
    regionReader = regionFixtureReader('tenant-a', 'North');
    await buildWeb(region.application.pins.reports[0]);
    signal.throwIfAborted();
  }
  const probe = createServer();
  resources.defer(() => close(probe), 'port probe');
  const port = Number(new URL(await listen(probe)).port);
  await close(probe);
  signal.throwIfAborted();
  const cluster = await startScopedPostgres(temporary, port, signal, (owned) => {
    resources.defer(() => {
      try {
        owned.stop();
      } catch (error) {
        canRemove = false;
        throw new Error(
          'Could not confirm private database shutdown. Fixture retained at ' + temporary,
          { cause: error },
        );
      }
    }, 'private database');
  });
  signal.throwIfAborted();
  const database = cluster.createDatabase('scoped_browser');
  const store = new Store(database, 'scoped');
  resources.defer(() => store.close(), 'owner store');
  const service = new RunService(store);
  await service.init();
  signal.throwIfAborted();
  const target = destination(
    join(temporary, 'destination.sqlite'),
    undefined,
    mode === '--serve' && !exampleRegion ? { initialRecordValue: '10 boxes' } : undefined,
  );
  resources.defer(() => target.close(), 'destination ledger');
  resources.defer(() => close(target.server), 'destination listener');
  const targetUrl = await listen(target.server);
  let activityDestination = targetUrl;
  const unavailableReceipts = new Set();
  if (mode === '--check') {
    // Browser-test-owned loss of acknowledgement after the destination commits.
    // The independent stats and receipt probes still use the original destination.
    const gate = createHttpServer((req, res) => {
      void (async () => {
        const path = req.url ?? '';
        const write = req.method === 'POST' && path === '/effects';
        const read =
          req.method === 'GET' &&
          /^\/(?:records\/tenant-[ab]\/record-001|effects\/tenant-[ab]\/[a-f0-9-]{36})$/.test(path);
        if (!write && !read) {
          res.writeHead(404).end();
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 4096) {
            req.destroy();
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        const body = Buffer.concat(chunks);
        const operation = write ? JSON.parse(body.toString()).operationId : path.split('/').at(-1);
        if (req.method === 'GET' && unavailableReceipts.has(operation)) {
          res.writeHead(503).end();
          return;
        }
        const response = await fetch(targetUrl + path, {
          method: req.method,
          ...(write && { headers: { 'content-type': 'application/json' }, body }),
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        });
        const data = Buffer.from(await response.arrayBuffer());
        if (req.method === 'POST' && response.ok && unavailableReceipts.has(operation)) {
          res.writeHead(503).end();
          return;
        }
        res.writeHead(response.status, { 'content-type': 'application/json' }).end(data);
      })().catch(() => res.destroy());
    });
    resources.defer(() => close(gate), 'destination acknowledgment gate');
    activityDestination = await listen(gate);
  }

  let capability,
    reportEvidence,
    roleWithdrawal,
    tenantServices = service,
    executorStore = store,
    dispatchService = service;
  if (region) {
    const { protectedBrowserServices } = await import('./scoped-browser-capability.mjs');
    ({ tenantServices, executorStore, dispatchService } = await protectedBrowserServices(
      build,
      store,
      database,
      activityDestination,
      undefined,
      undefined,
      resources,
      region.application,
    ));
  } else if (mode === '--check') {
    const { browserCapability, browserReportEvidence, protectedBrowserServices } =
      await import('./scoped-browser-capability.mjs');
    capability = browserCapability(build, temporary, activityDestination, resources);
    reportEvidence = browserReportEvidence(build);
    let authorityStore;
    ({ tenantServices, executorStore, authorityStore, dispatchService } =
      await protectedBrowserServices(
        build,
        store,
        database,
        activityDestination,
        capability.registry,
        reportEvidence.registry,
        resources,
      ));
    roleWithdrawal = {
      runId: undefined,
      arm(runId) {
        if (this.runId) throw new Error('withdrawal_fixture_already_armed');
        this.runId = runId;
      },
      revoke: () =>
        authorityStore.revokeRole({ tenantId: 'tenant-a', actorId: 'taylor', role: 'reviewer' }),
    };
  }
  const expiresAt = Date.now() + 15 * 60_000;
  const people = {
    runner: credential('tenant-a', 'alex', 'runner', expiresAt),
    reviewer: credential('tenant-a', 'robin', 'reviewer', expiresAt),
    selfReviewer: credential('tenant-a', 'alex', 'reviewer', expiresAt),
    otherTenant: credential('tenant-b', 'blair', 'reviewer', expiresAt),
    otherRunner: credential('tenant-a', 'dana', 'runner', expiresAt),
    ...(mode === '--check' && {
      otherTenantRunner: credential('tenant-b', 'casey', 'runner', expiresAt),
      withdrawnReviewer: credential('tenant-a', 'taylor', 'reviewer', expiresAt),
    }),
  };
  const tokens = Object.fromEntries(
    Object.entries(people).map(([name, value]) => [name, value.token]),
  );
  signal.throwIfAborted();
  const api = createRunApi(tenantServices, {
    auth: createBearerAuth(JSON.stringify(Object.values(people).map((person) => person.entry))),
    browserAssets: await loadBrowserAssets(web),
    deliveryRuntime: 'controlled',
  });
  let activeDelivery;
  resources.defer(() => activeDelivery, 'active dispatcher delivery');
  resources.defer(() => close(api), 'API listener');
  signal.throwIfAborted();
  const origin = await listen(api);
  const base = region
    ? region.application.worker(executorStore, {
        destination: activityDestination,
        read: regionReader,
      })
    : activities(
        executorStore,
        activityDestination,
        undefined,
        reportEvidence?.registry,
        capability?.executor,
      );
  const dispatch = dispatcher(
    dispatchService,
    controlledClient(base, workflowId, capability, reportEvidence, roleWithdrawal),
  );
  const interval = setInterval(() => {
    if (!activeDelivery)
      activeDelivery = dispatch()
        .catch(() => console.error('Controlled dispatch unavailable'))
        .finally(() => {
          activeDelivery = undefined;
        });
  }, 50);

  resources.defer(() => clearInterval(interval), 'dispatcher interval');
  signal.throwIfAborted();
  if (mode === '--check') {
    const parent = join(root, '.artifacts');
    await mkdir(parent, { recursive: true });
    const evidenceDir = await mkdtemp(join(parent, 'scoped-browser-check-'));
    console.log('Browser evidence directory', evidenceDir);
    const { verifyBrowserJourney } = await import('./scoped-browser-journey.mjs');
    await verifyBrowserJourney({
      origin,
      tokens,
      targetUrl,
      evidenceDir,
      store,
      signal,
      unavailableReceipts,
      capability,
      reportEvidence,
      roleWithdrawal,
    });
    console.log('Launcher checkpoint: browser journey returned');
  } else {
    const tokenFile = join(temporary, 'browser-test-tokens.json');
    resources.defer(() => rm(tokenFile, { force: true }), 'private token file');
    await writeFile(
      tokenFile,
      JSON.stringify({ runner: tokens.runner, reviewer: tokens.reviewer }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    signal.throwIfAborted();
    if (region) {
      const requestFile = join(temporary, 'region-request.json');
      await writeFile(
        requestFile,
        JSON.stringify(region.submission('North', randomUUID()), null, 2) + '\n',
        {
          mode: 0o600,
          flag: 'wx',
        },
      );
      signal.throwIfAborted();
      console.log('Pinned region example request file:', requestFile);
    }
    console.log('Controlled Temporal delivery. Open', origin + '/shared-run.html?mode=scoped');
    console.log('Separate temporary runner and reviewer credentials are in', tokenFile);
    console.log(
      'Press Control-C to close this fixture. It closes automatically at credential expiry.',
    );
    await delay(Math.max(0, expiresAt - Date.now()), undefined, { signal });
  }
} catch (error) {
  if (error instanceof BrowserCleanupError && error.unconfirmed) canRemove = false;
  if (error instanceof FixtureGroupStopError) {
    canRemove = false;
    throw new Error('Could not confirm command shutdown. Fixture retained at ' + temporary, {
      cause: error,
    });
  }
  if (!signal.aborted || (error !== signal.reason && error.cause !== signal.reason)) throw error;
} finally {
  try {
    console.log('Launcher cleanup: stack started');
    await resources.disposeAsync();
    console.log('Launcher cleanup: stack finished');
    if (canRemove) {
      armPostCleanupWatchdog();
      console.log('Launcher cleanup: natural exit watchdog armed');
    }
  } catch {
    throw new Error('Could not confirm fixture shutdown. Fixture retained at ' + temporary);
  } finally {
    if (!canRemove) console.error('Fixture retained at ' + temporary);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
