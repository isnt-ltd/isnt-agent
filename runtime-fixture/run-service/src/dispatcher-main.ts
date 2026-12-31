import { Client, Connection } from '@temporalio/client';
import { setTimeout as pause } from 'node:timers/promises';
import {
  runtimeProfile,
  scopedDeploymentTransport,
  scopedDeploymentPolicy,
  type ScopedExecutorDeploymentTransport,
} from '../../src/runtime-profile';
import { runtimeDatabaseConfig } from '../../src/database-config';
import {
  openScopedExecutor,
  readScopedOperationalSnapshot,
  type ScopedOperationalSnapshot,
} from '../../src/database-boundary';
import { RunService } from './service';
import type { RunServiceFactory } from './main';
import type { Store } from '../../src/store';
import { dispatcher } from './dispatch';

interface DispatchResources<S extends { close(): Promise<void> }> {
  openStore(): Promise<S>;
  connect(store: S): Promise<{ dispatch: () => Promise<void>; close: () => Promise<void> }>;
  ready(): void;
  onDispatchError(): void;
  observation?: {
    read(store: S): Promise<ScopedOperationalSnapshot>;
    // Trusted synchronous/nonblocking host sink. Never await a sink result.
    report(snapshot: ScopedOperationalSnapshot): undefined;
  };
}

/** A dispatcher owns no HTTP listener or tenant-store credentials. Drain the current pass on shutdown. */
export async function runSharedDispatcher<S extends { close(): Promise<void> }>(
  resources: DispatchResources<S>,
  signal: AbortSignal,
) {
  let store: S | undefined,
    connection: Awaited<ReturnType<DispatchResources<S>['connect']>> | undefined;
  const errors: unknown[] = [];
  let observationTimer: ReturnType<typeof setInterval> | undefined;
  let observation: Promise<void> | undefined;
  const sample = () => {
    const source = resources.observation;
    const current = store;
    if (!source || !current || observation || signal.aborted) return;
    observation = (async () => {
      let snapshot: ScopedOperationalSnapshot;
      try {
        snapshot = await source.read(current);
      } catch {
        snapshot = { status: 'unavailable' };
      }
      if (!signal.aborted) {
        try {
          const result: unknown = source.report(snapshot);
          if (result !== undefined) {
            // JS hosts can violate the synchronous contract. Report it without
            // awaiting or leaving a rejected thenable unobserved.
            console.error('{"event":"shared_dispatch_observation_sink_error"}');
            void Promise.resolve(result).catch(() => {});
          }
        } catch {
          console.error('{"event":"shared_dispatch_observation_sink_error"}');
        }
      }
    })().finally(() => {
      observation = undefined;
    });
  };
  try {
    signal.throwIfAborted();
    store = await resources.openStore();
    signal.throwIfAborted();
    connection = await resources.connect(store);
    signal.throwIfAborted();
    resources.ready();
    if (resources.observation) {
      sample();
      observationTimer = setInterval(sample, 30_000);
    }
    while (!signal.aborted) {
      try {
        await connection.dispatch();
      } catch {
        resources.onDispatchError();
      }
      if (!signal.aborted)
        await pause(100, undefined, { signal }).catch((error) => {
          if (!signal.aborted || error?.name !== 'AbortError') throw error;
        });
    }
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) errors.push(error);
  } finally {
    clearInterval(observationTimer);
    await observation;
    for (const close of [() => connection?.close(), () => store?.close()]) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, 'shared_dispatcher_failed', { cause: errors[0] });
}

export async function runDispatcherProcess(
  factory?: RunServiceFactory,
  env: NodeJS.ProcessEnv = process.env,
  deployment?: ScopedExecutorDeploymentTransport,
  onOperationalSnapshot?: (snapshot: ScopedOperationalSnapshot) => undefined,
) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, onSignal);
  try {
    const transport = scopedDeploymentTransport(deployment);
    const { profile, production, address, namespace, destination, temporalConnection } =
      runtimeProfile(env, 'dispatcher', transport?.temporal);
    const policy = scopedDeploymentPolicy(production, transport);
    const database = runtimeDatabaseConfig(env, profile, 'dispatcher', transport?.database);
    if (database.kind !== 'executor') throw new Error('runtime_database_access_invalid');
    if (production && (typeof factory !== 'function' || env.RUN_SERVICE_AUTH_TOKENS !== undefined))
      throw new Error('production_requires_protected_host_executor');
    if (transport && !factory) throw new Error('deployment_requires_host_service');
    const serviceFactory = factory ?? ((store: Store) => new RunService(store));
    await runSharedDispatcher(
      {
        openStore: () =>
          openScopedExecutor(
            database.url,
            { address, namespace, destination },
            database.transport,
            policy,
          ),
        async connect(store) {
          const service = serviceFactory(store);
          if (service.store !== store) throw new Error('run_service_store_mismatch');
          const connection = await Connection.connect(temporalConnection ?? { address });
          try {
            return {
              dispatch: dispatcher(service, new Client({ connection, namespace })),
              close: () => connection.close(),
            };
          } catch (error) {
            await connection.close();
            throw error;
          }
        },
        ...(onOperationalSnapshot
          ? { observation: { read: readScopedOperationalSnapshot, report: onOperationalSnapshot } }
          : {}),
        ready: () => console.log('{"event":"shared_dispatcher_ready"}'),
        onDispatchError: () => console.error('{"event":"shared_dispatch_unavailable"}'),
      },
      controller.signal,
    );
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, onSignal);
  }
}
if (require.main === module)
  void runDispatcherProcess().catch(() => {
    console.error('{"event":"shared_dispatcher_failed"}');
    process.exitCode = 1;
  });
