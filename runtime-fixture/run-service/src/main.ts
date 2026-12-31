import { Client, Connection } from '@temporalio/client';
import type { Server } from 'node:http';
import { Store, type ScopedPostgresTransport, type ScopedProductionPolicy } from '../../src/store';
import { openScopedDatabase } from '../../src/database-boundary';
import { runtimeDatabaseConfig, type TenantDatabase } from '../../src/database-config';
import {
  runtimeProfile,
  scopedDeploymentTransport,
  scopedDeploymentPolicy,
  type ScopedApiDeploymentTransport,
} from '../../src/runtime-profile';
import { RunService } from './service';
import { createBearerAuth, isFixtureBearerAuth, type HostIdentityResolver } from './auth';
import { createRunApi, gatewayOrigin } from './api';
import { dispatcher } from './dispatch';
import { loadBrowserAssets } from './browser-assets';

interface RuntimeResources {
  server: Server;
  host: string;
  port: number;
  initialize: () => Promise<void>;
  connect?: () => Promise<{ dispatch: () => Promise<void>; close: () => Promise<void> }>;
  closeStore: () => Promise<void>;
  setReady: (ready: boolean) => void;
  onDispatchError: () => void;
  signal?: AbortSignal;
}

/** Delivery starts only after initialization, connection and listener acknowledgment. */
export async function startSharedRuntime(resources: RuntimeResources) {
  const { server, host, port, signal } = resources;
  let connection: Awaited<ReturnType<NonNullable<RuntimeResources['connect']>>> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let delivery: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  function stop() {
    if (!closing)
      closing = (async () => {
        resources.setReady(false);
        clearInterval(timer);
        try {
          if (server.listening)
            await new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
              server.closeAllConnections();
            });
        } finally {
          try {
            await delivery;
          } finally {
            try {
              await connection?.close();
            } finally {
              await resources.closeStore();
            }
          }
        }
      })();
    return closing;
  }
  try {
    signal?.throwIfAborted();
    await resources.initialize();
    signal?.throwIfAborted();
    connection = await resources.connect?.();
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(port, host);
      } catch (error) {
        server.off('error', onError);
        server.off('listening', onListening);
        reject(error);
      }
    });
    signal?.throwIfAborted();
    resources.setReady(true);
    if (connection)
      timer = setInterval(() => {
        if (delivery) return;
        delivery = Promise.resolve()
          .then(() => connection!.dispatch())
          .catch(() => resources.onDispatchError())
          .finally(() => {
            delivery = undefined;
          });
      }, 100);
    return { stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}

export type RunServiceFactory = (store: Store) => RunService;

function bindService(store: Store, factory: RunServiceFactory): RunService {
  const service = factory(store);
  if (service.store !== store) throw new Error('run_service_store_mismatch');
  return service;
}

export interface SharedApiHost {
  identity?: HostIdentityResolver;
  service?: RunServiceFactory;
  /** Public HTTPS origin terminated by a host-owned loopback gateway. */
  trustedHttpsOrigin?: string;
  /** Explicit authenticated transports supplied by the application host. */
  transport?: ScopedApiDeploymentTransport;
}

/** Open one verified, non-owner Store for each configured tenant. No migration or scheduler access. */
export async function openTenantServices(
  tenants: readonly TenantDatabase[],
  expected: { address: string; namespace: string },
  signal: AbortSignal,
  open = openScopedDatabase,
  factory: RunServiceFactory = (store) => new RunService(store),
  transport?: ScopedPostgresTransport,
  deployment?: { policy?: ScopedProductionPolicy },
) {
  if (!tenants.length || new Set(tenants.map((tenant) => tenant.tenantId)).size !== tenants.length)
    throw new Error('runtime_database_tenant_map_invalid');
  const services = new Map<string, RunService>();
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing)
      closing = (async () => {
        const results = await Promise.allSettled(
          [...services.values()].map((service) => service.store.close()),
        );
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (errors.length) throw new AggregateError(errors, 'tenant_store_cleanup_failed');
      })();
    return closing;
  }
  async function checkReady() {
    for (const service of services.values()) await service.store.checkReady(expected, deployment);
  }
  try {
    for (const tenant of tenants) {
      signal.throwIfAborted();
      const access = { kind: 'tenant' as const, tenantId: tenant.tenantId };
      const store = transport
        ? await open(tenant.url, access, transport)
        : await open(tenant.url, access);
      try {
        services.set(tenant.tenantId, bindService(store, factory));
      } catch (error) {
        try {
          await store.close();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'tenant_store_startup_failed', {
            cause: error,
          });
        }
        throw error;
      }
      store.pool.on('error', () => console.error('{"event":"shared_database_idle_error"}'));
      signal.throwIfAborted();
      await store.checkReady(expected, deployment);
    }
    signal.throwIfAborted();
    return { services, checkReady, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'tenant_store_startup_failed', { cause: error });
    }
    throw error;
  }
}

export async function runSharedApi(host: SharedApiHost = {}, env: NodeJS.ProcessEnv = process.env) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, onSignal);
  try {
    const transport = scopedDeploymentTransport(host.transport);
    const { profile, production, address, namespace } = runtimeProfile(
      env,
      'shared-api',
      transport?.temporal,
    );
    const deployment = scopedDeploymentPolicy(production, transport);
    const database = runtimeDatabaseConfig(env, profile, 'shared-api', transport?.database);
    if (database.kind === 'executor') throw new Error('runtime_database_access_invalid');
    if (host.identity && profile !== 'scoped') throw new Error('scoped_host_identity_required');
    if (production) {
      if (
        database.kind !== 'tenant-map' ||
        !host.identity ||
        typeof host.identity.resolve !== 'function' ||
        isFixtureBearerAuth(host.identity) ||
        typeof host.service !== 'function' ||
        env.RUN_SERVICE_AUTH_TOKENS !== undefined ||
        typeof host.trustedHttpsOrigin !== 'string'
      )
        throw new Error('production_requires_protected_host_api');
      gatewayOrigin(host.trustedHttpsOrigin);
    }
    if (
      transport &&
      (profile !== 'scoped' || database.kind !== 'tenant-map' || !host.identity || !host.service)
    )
      throw new Error('deployment_requires_host_identity_and_service');
    if (
      host.trustedHttpsOrigin !== undefined &&
      (profile !== 'scoped' || database.kind !== 'tenant-map' || !host.identity)
    )
      throw new Error('trusted_https_requires_host_identity_and_tenant_map');
    const factory = host.service ?? ((store: Store) => new RunService(store));
    const options =
      profile === 'scoped'
        ? { auth: host.identity ?? createBearerAuth(env.RUN_SERVICE_AUTH_TOKENS) }
        : {};
    const port = Number(env.RUN_SERVICE_PORT ?? 8095);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('invalid_run_service_port');
    const web = env.RUN_SERVICE_WEB_DIST;
    if (web && profile !== 'scoped') throw new Error('scoped_browser_requires_auth');
    const browserAssets = web ? await loadBrowserAssets(web) : undefined;
    controller.signal.throwIfAborted();
    const expected = { address, namespace };
    let source: RunService | ReadonlyMap<string, RunService>;
    let initialize: () => Promise<void>,
      checkReady: () => Promise<void>,
      closeStore: () => Promise<void>;
    let connect: RuntimeResources['connect'];
    if (database.kind === 'tenant-map') {
      const tenants = await openTenantServices(
        database.tenants,
        expected,
        controller.signal,
        openScopedDatabase,
        factory,
        database.transport,
        deployment,
      );
      source = tenants.services;
      initialize = tenants.checkReady;
      checkReady = tenants.checkReady;
      closeStore = tenants.close;
    } else {
      const store = new Store(database.url, profile);
      let service: RunService;
      try {
        service = bindService(store, factory);
      } catch (error) {
        try {
          await store.close();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'shared_api_startup_failed', { cause: error });
        }
        throw error;
      }
      store.pool.on('error', () => console.error('{"event":"shared_database_idle_error"}'));
      source = service;
      closeStore = () => store.close();
      checkReady = () => store.checkReady(expected, deployment);
      initialize = async () => {
        await store.assertNoProductionPolicy();
        await service.init();
        controller.signal.throwIfAborted();
        await store.bindExecutor(address, namespace);
        await checkReady();
      };
      connect = async () => {
        const connection = await Connection.connect({ address });
        try {
          return {
            dispatch: dispatcher(service, new Client({ connection, namespace })),
            close: () => connection.close(),
          };
        } catch (error) {
          await connection.close();
          throw error;
        }
      };
    }
    let ready = false;
    let server: Server;
    try {
      server = createRunApi(source, {
        ...options,
        ...(host.trustedHttpsOrigin !== undefined
          ? { trustedHttpsOrigin: host.trustedHttpsOrigin }
          : {}),
        ...(browserAssets ? { browserAssets } : {}),
        checkReady: async () => {
          if (!ready) throw new Error('shared_run_not_ready');
          await checkReady();
          if (!ready) throw new Error('shared_run_not_ready');
        },
      });
    } catch (error) {
      try {
        await closeStore();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'shared_api_startup_failed', { cause: error });
      }
      throw error;
    }
    const runtime = await startSharedRuntime({
      server,
      host: profile === 'scoped' ? '127.0.0.1' : '0.0.0.0',
      port,
      signal: controller.signal,
      initialize,
      ...(connect ? { connect } : {}),
      closeStore,
      setReady: (value) => {
        ready = value;
        if (value)
          console.log(
            JSON.stringify({
              event: 'shared_run_ready',
              mode: env.RUN_SERVICE_MODE,
              access: database.kind,
            }),
          );
      },
      onDispatchError: () => console.error('{"event":"shared_dispatch_unavailable"}'),
    });
    if (!controller.signal.aborted)
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    await runtime.stop();
  } catch (error) {
    if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, onSignal);
  }
}
if (require.main === module)
  void runSharedApi().catch(() => {
    console.error('{"event":"shared_run_failed"}');
    process.exitCode = 1;
  });
