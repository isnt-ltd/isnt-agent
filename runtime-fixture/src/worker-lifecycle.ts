interface Closable {
  close(): Promise<void>;
}
interface Telemetry {
  stop(): void;
}
interface ManagedWorker {
  getState(): string;
  run(): Promise<void>;
  shutdown(): void;
}
interface WorkerResources<S extends Closable, C extends Closable, T extends Telemetry> {
  createStore(): S | Promise<S>;
  initialize(store: S, signal: AbortSignal): Promise<void>;
  connect(): Promise<C>;
  createTelemetry(): T;
  createWorker(store: S, connection: C, telemetry: T, signal: AbortSignal): Promise<ManagedWorker>;
}

/** Own each returned resource until the SDK worker drains and releases its connection reference. */
export async function runWorkerLifecycle<
  S extends Closable,
  C extends Closable,
  T extends Telemetry,
>(resources: WorkerResources<S, C, T>, signal: AbortSignal): Promise<void> {
  let store: S | undefined,
    connection: C | undefined,
    telemetry: T | undefined,
    worker: ManagedWorker | undefined;
  const failures: unknown[] = [];
  const stopWorker = () => {
    // SDK shutdown is valid only in RUNNING. The SDK's own signal handler may
    // have initiated graceful shutdown first.
    if (worker?.getState() === 'RUNNING') worker.shutdown();
  };
  signal.addEventListener('abort', stopWorker);
  try {
    signal.throwIfAborted();
    store = await resources.createStore();
    signal.throwIfAborted();
    await resources.initialize(store, signal);
    signal.throwIfAborted();
    connection = await resources.connect();
    signal.throwIfAborted();
    telemetry = resources.createTelemetry();
    signal.throwIfAborted();
    worker = await resources.createWorker(store, connection, telemetry, signal);
    // The SDK cannot dispose an INITIALIZED worker via shutdown(), and a
    // NativeConnection cannot close while that worker holds a reference. If
    // creation finishes after interruption, start and immediately drain it.
    const running = worker.run();
    if (signal.aborted) stopWorker();
    await running;
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) failures.push(error);
  } finally {
    signal.removeEventListener('abort', stopWorker);
    // Every cleanup is attempted even when a preceding cleanup fails. Never
    // close the native connection before run() has finished SDK finalization.
    for (const cleanup of [
      () => telemetry?.stop(),
      () => connection?.close(),
      () => store?.close(),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'worker_lifecycle_failed', { cause: failures[0] });
}
