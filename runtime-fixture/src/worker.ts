import { NativeConnection, Worker } from '@temporalio/worker';
import { activities, instrumentActivities, type Activities } from './activities';
import { runnerTelemetry, type RunnerTelemetry } from './telemetry';
import { taskQueue } from './contracts';
import {
  runtimeProfile,
  scopedDeploymentTransport,
  scopedDeploymentPolicy,
  type ScopedExecutorDeploymentTransport,
} from './runtime-profile';
import { Store } from './store';
import { OperatorStore } from './operator-store';
import { operatorActivities } from './operator-activities';
import { runtimeDatabaseConfig } from './database-config';
import { openScopedExecutor } from './database-boundary';
import { runWorkerLifecycle } from './worker-lifecycle';

export type ScopedActivityFactory = (
  store: Store,
  destination: string,
  telemetry: RunnerTelemetry,
) => Activities;

export async function runSharedWorker(
  factory?: ScopedActivityFactory,
  env: NodeJS.ProcessEnv = process.env,
  deployment?: ScopedExecutorDeploymentTransport,
) {
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGUSR2'] as const;
  const onSignal = () => controller.abort();
  for (const signal of signals) process.on(signal, onSignal);
  try {
    const transport = scopedDeploymentTransport(deployment);
    const { profile, production, address, namespace, revision, destination, temporalConnection } =
      runtimeProfile(env, 'worker', transport?.temporal);
    const policy = scopedDeploymentPolicy(production, transport);
    const database = runtimeDatabaseConfig(env, profile, 'worker', transport?.database);
    if (database.kind === 'tenant-map') throw new Error('runtime_database_access_invalid');
    if (
      production &&
      (database.kind !== 'executor' ||
        typeof factory !== 'function' ||
        env.RUN_SERVICE_AUTH_TOKENS !== undefined)
    )
      throw new Error('production_requires_protected_host_executor');
    if (factory && profile !== 'scoped') throw new Error('scoped_host_activities_required');
    if (transport && (profile !== 'scoped' || database.kind !== 'executor' || !factory))
      throw new Error('deployment_requires_host_activities');
    await runWorkerLifecycle(
      {
        createStore: () =>
          database.kind === 'executor'
            ? openScopedExecutor(
                database.url,
                { address, namespace, destination },
                database.transport,
                policy,
              )
            : new Store(database.url, profile),
        async initialize(store, signal) {
          if (database.kind === 'executor') return;
          await store.assertNoProductionPolicy();
          await store.init();
          signal.throwIfAborted();
          await store.bindExecutor(address, namespace, destination);
        },
        connect: () => NativeConnection.connect(temporalConnection ?? { address }),
        createTelemetry() {
          console.log(JSON.stringify({ event: 'runtime_worker_revision', revision }));
          return runnerTelemetry(env.RUNTIME_TELEMETRY_ENABLED === 'true', undefined, env);
        },
        async createWorker(store, connection, telemetry, signal) {
          const base =
            profile === 'scoped'
              ? (factory ?? activities)(store, destination, telemetry)
              : instrumentActivities(activities(store, destination), telemetry);
          let registered: Record<string, Function> = base;
          if (profile === 'fixture') {
            const operator = new OperatorStore(store);
            await operator.init();
            registered = { ...base, ...operatorActivities(operator, base, destination) };
          }
          signal.throwIfAborted();
          const workflowModule =
            profile === 'scoped'
              ? './scoped-workflows'
              : revision === 'v1'
                ? './workflows-v1'
                : './workflows';
          return Worker.create({
            connection,
            namespace,
            taskQueue,
            workflowsPath: require.resolve(workflowModule),
            activities: registered,
            maxConcurrentActivityTaskExecutions: 4,
            shutdownGraceTime: '5s',
          });
        },
      },
      controller.signal,
    );
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}
if (require.main === module)
  void runSharedWorker().catch(() => {
    console.error(JSON.stringify({ event: 'worker_failed' }));
    process.exitCode = 1;
  });
