import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { preview } from 'vite';
import { runClient } from '../../../packages/contracts/src/shared-run.mjs';
import { startScopedPostgres } from '../../../scripts/disposable-postgres.mjs';
import { FixtureGroupStopError } from '../../../scripts/scoped-command.mjs';
import { Store } from '../../../runtime-fixture/src/store.ts';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../../runtime-fixture/src/database-boundary.ts';
import { BoundaryError, type Principal } from '../../../runtime-fixture/src/contracts.ts';
import { RunService } from '../../../runtime-fixture/run-service/src/service.ts';
import { createRunApi } from '../../../runtime-fixture/run-service/src/api.ts';
import { dispatcher } from '../../../runtime-fixture/run-service/src/dispatch.ts';
import { prepareDiscovery, type PreparedDiscovery } from '../server/discovery-data.ts';
import { openAiVisionDecider } from '../server/vision.ts';
import { configureParcelSourceHints } from '../server/parcel-catalog.ts';
import { createPoolSharkApplication } from './application.ts';
import { DiscoveryJobs, discoveryMiddleware, type JobAdapters } from './jobs.ts';
import { publicDemo, publicOrigin } from './public.ts';
import { coordinatePreviewClose } from './preview-shutdown.ts';

const principal: Principal = {
  tenantId: 'pool-shark-local',
  actorId: 'local-operator',
  role: 'runner',
};
const binding = {
  address: '127.0.0.1:7233',
  namespace: 'pool-shark-controlled-local',
  destination: 'http://127.0.0.1:1',
};
const isPublic = process.env.POOL_SHARK_PUBLIC === '1';
const origin = isPublic ? publicOrigin(process.env.POOL_SHARK_PUBLIC_ORIGIN) : undefined;
const bindHost =
  isPublic && process.env.POOL_SHARK_PUBLIC_BIND === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
const port = Number(process.env.POOL_SHARK_PORT ?? 5194);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('Invalid local preview port.');

configureParcelSourceHints(
  process.env.POOL_SHARK_SOURCE_CACHE ?? join(homedir(), '.cache', 'pool-shark', 'parcel-sources'),
);
const controller = new AbortController();
const stop = () => controller.abort();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
let finishCleanup!: () => void;
const cleanupDone = new Promise<void>((resolve) => {
  finishCleanup = resolve;
});

const temp = await mkdtemp(join(tmpdir(), 'isnt-pool-shark-local-'));
type OwnedCluster = { createDatabase(name: string): string; stop(): void };
let cluster: OwnedCluster | undefined;
const stores: Store[] = [];
let api: ReturnType<typeof createRunApi> | undefined;
let jobs: DiscoveryJobs | undefined;
let demo: ReturnType<typeof publicDemo> | undefined;
let closePreview: (() => Promise<void>) | undefined;
let ownershipUncertain = false;

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const addr = probe.address();
  if (!addr || typeof addr === 'string') throw new Error('Private port unavailable.');
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return addr.port;
}

async function appDigest() {
  const hash = createHash('sha256');
  for (const path of [
    'host/application.ts',
    'server/discovery-data.ts',
    'server/imagery.ts',
    'server/properties.ts',
    'server/property-features.ts',
    'server/parcel-catalog.ts',
    'server/parcel-hints.ts',
    'server/bounded-json.ts',
    'src/campaign.ts',
    'src/coverage.ts',
    'src/discovery.ts',
    'package-lock.json',
  ]) {
    const file = await readFile(resolve(path));
    hash.update(path);
    hash.update('\0');
    hash.update(file);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function closeServer(server: NonNullable<typeof api>) {
  if ('closeAllConnections' in server) server.closeAllConnections();
  if (server.listening)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
}

try {
  const publicPage = origin ? await readFile(resolve('dist/index.html')) : undefined;
  if (publicPage && !publicPage.toString('utf8').includes('/poolshark/assets/'))
    throw new Error('Build Pool Shark with POOL_SHARK_PUBLIC=1 before starting public mode.');
  process.env.LC_ALL = 'C';
  process.env.LANG = 'C';
  const dbPort = await freePort();
  controller.signal.throwIfAborted();
  const instance = await startScopedPostgres(
    temp,
    dbPort,
    controller.signal,
    (owned: OwnedCluster) => {
      cluster = owned;
    },
  );
  controller.signal.throwIfAborted();
  const database = instance.createDatabase('pool_shark_local');
  const migration = new Store(database, 'scoped');
  stores.push(migration);
  await new RunService(migration).init();
  await migration.bindExecutor(binding.address, binding.namespace, binding.destination);
  async function login(role: string) {
    const url = new URL(database);
    url.username = role;
    url.password = randomBytes(32).toString('hex');
    await migration.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}'`);
    return url.href;
  }
  const tenantUrl = await login('pool_shark_api');
  const executorUrl = await login('pool_shark_executor');
  await login('pool_shark_authority');
  await migration.pool.query('REVOKE CONNECT ON DATABASE pool_shark_local FROM PUBLIC');
  await migration.pool.query(
    'GRANT CONNECT ON DATABASE pool_shark_local TO pool_shark_api, pool_shark_executor, pool_shark_authority',
  );
  await installScopedDatabaseBoundary(migration, {
    tenants: [{ tenantId: principal.tenantId, role: 'pool_shark_api' }],
    executorRole: 'pool_shark_executor',
    authorityRole: 'pool_shark_authority',
  });
  const tenant = await openScopedDatabase(tenantUrl, {
    kind: 'tenant',
    tenantId: principal.tenantId,
  });
  stores.push(tenant);
  const executor = await openScopedExecutor(executorUrl, binding);
  stores.push(executor);
  controller.signal.throwIfAborted();

  const prepared = new Map<string, PreparedDiscovery>();
  const agent = createPoolSharkApplication(await appDigest(), principal.tenantId, prepared);
  const worker = agent.application.worker(executor, {
    destination: binding.destination,
    read: agent.read,
  });
  // This local profile drives the real outbox and activity through a controlled scheduler interface.
  const deliver = dispatcher(agent.application.dispatcher(executor), {
    withDeadline: (_deadline: number, fn: () => Promise<unknown>) => fn(),
    withAbortSignal: (_signal: AbortSignal, fn: () => Promise<unknown>) => fn(),
    workflow: {
      async start(name: string, options: { args: [string, string] }) {
        if (name !== 'documentReport') throw new Error('unsupported_local_discovery_workflow');
        return worker.documentReport(...options.args);
      },
    },
  } as unknown as Parameters<typeof dispatcher>[1]);
  const token = randomBytes(32).toString('base64url');
  api = createRunApi(new Map([[principal.tenantId, agent.application.service(tenant)]]), {
    auth: {
      resolve(request) {
        if (request.headers.authorization !== 'Bearer ' + token)
          throw new BoundaryError(401, 'unauthenticated');
        return { principal, expiresAt: Date.now() + 60000 };
      },
    },
    deliveryRuntime: 'controlled',
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const addr = api.address();
  if (!addr || typeof addr === 'string') throw new Error('Private agent API unavailable.');
  const client = runClient(`http://127.0.0.1:${addr.port}`, { bearerToken: token });
  const adapters: JobAdapters = {
    prepare: prepareDiscovery,
    async submit(area, id, staging) {
      return (await client.submit(agent.submission(area, id, staging.imageryDigest))).id;
    },
    deliver,
    get: (id) => client.get(id),
  };
  if (origin && publicPage) {
    demo = publicDemo({
      origin,
      page: publicPage,
      createJobs: () => new DiscoveryJobs(adapters, prepared, undefined, 3, 120_000),
    });
  } else
    jobs = new DiscoveryJobs(
      adapters,
      prepared,
      process.env.POOL_SHARK_VISION === '1' && process.env.OPENAI_API_KEY
        ? openAiVisionDecider(process.env.OPENAI_API_KEY)
        : undefined,
    );

  controller.signal.throwIfAborted();
  await preview({
    configFile: resolve('vite.config.ts'),
    ...(isPublic ? { configLoader: 'runner' as const } : {}),
    mode: 'discovery',
    preview: {
      host: bindHost,
      port,
      strictPort: true,
      ...(origin ? { allowedHosts: [new URL(origin).hostname], cors: false } : {}),
    },
    plugins: [
      {
        name: 'pool-shark-local-discovery',
        configurePreviewServer(server) {
          // Vite may call close() and then process.exit(). Keep its exit behind
          // host cleanup, while host cleanup calls the original close directly.
          closePreview = coordinatePreviewClose(server, stop, cleanupDone);
          server.middlewares.use(demo ? demo.middleware : discoveryMiddleware(jobs!));
        },
      },
    ],
  });
  controller.signal.throwIfAborted();
  console.log(
    origin
      ? `Pool Shark public demo: ${origin}/poolshark/ (port ${port})`
      : `Pool Shark: http://127.0.0.1:${port}/ (local PostgreSQL, controlled framework delivery, real public discovery data)`,
  );
  await new Promise<void>((resolve) => {
    if (controller.signal.aborted) resolve();
    else controller.signal.addEventListener('abort', () => resolve(), { once: true });
  });
} catch (error) {
  ownershipUncertain = error instanceof FixtureGroupStopError;
  if (!controller.signal.aborted) {
    console.error(
      'Pool Shark local discovery startup failed. Check the framework dependencies, PostgreSQL tools and preview port.',
    );
    process.exitCode = 1;
  }
} finally {
  controller.abort();
  const errors: unknown[] = [];
  async function cleanup(action: () => Promise<unknown> | unknown) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (closePreview) await cleanup(closePreview);
  if (demo) await cleanup(() => demo!.close());
  if (jobs) await cleanup(() => jobs!.close());
  if (api) await cleanup(() => closeServer(api!));
  for (const store of stores.reverse()) await cleanup(() => store.close());
  if (cluster) await cleanup(() => cluster!.stop());
  if (!errors.length && !ownershipUncertain)
    await cleanup(() => rm(temp, { recursive: true, force: true }));
  if (errors.length || ownershipUncertain) {
    console.error(
      'Local discovery cleanup requires inspection of its private temporary directory.',
    );
    process.exitCode = 1;
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, stop);
  finishCleanup();
}
