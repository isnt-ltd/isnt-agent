import { Worker } from 'node:worker_threads';
import { validTraceId } from './run-trace';
import { exporterConfig } from './telemetry-config';
export type Operation = 'fixture_read' | 'fixture_write';
export type Outcome = 'succeeded' | 'failed' | 'refused';
export type TelemetryMessage =
  | { kind: 'start'; token: number; operation: Operation; traceId?: string }
  | { kind: 'end'; token: number; outcome: Outcome };
/** Optional metadata only. The exporter thread cannot hold an Activity on network I/O. */
export function runnerTelemetry(
  enabled = process.env.RUNTIME_TELEMETRY_ENABLED === 'true',
  transport?: (message: TelemetryMessage) => void,
  env = process.env,
) {
  let exporter: Worker | undefined,
    sequence = 0,
    stopped = false,
    exited = false,
    sourceDropped = 0;
  let closing: Promise<void> | undefined;
  const pending = new Set<number>();
  if (enabled && !transport)
    try {
      exporter = new Worker(require.resolve('./telemetry-exporter'), {
        workerData: exporterConfig(env),
        env: {},
      });
      exporter.on('message', (message: unknown) => {
        if (
          message &&
          typeof message === 'object' &&
          'ack' in message &&
          typeof message.ack === 'number'
        )
          pending.delete(message.ack);
        if (message && typeof message === 'object' && 'diagnostics' in message) {
          if (message.diagnostics === 'unavailable')
            console.error('{"event":"runtime_telemetry_diagnostics_unavailable"}');
          else if (message.diagnostics === 'recovered')
            console.error('{"event":"runtime_telemetry_diagnostics_recovered"}');
        }
      });
      exporter.on('error', () => {
        stopped = true;
        pending.clear();
        console.error('{"event":"runtime_telemetry_exporter_failed"}');
      });
      exporter.on('exit', () => {
        stopped = true;
        exited = true;
        pending.clear();
      });
      exporter.unref();
    } catch {
      stopped = true;
      console.error('{"event":"runtime_telemetry_configuration_failed"}');
    }
  function post(message: TelemetryMessage) {
    if (transport) transport(message);
    else exporter!.postMessage(message);
  }
  function dropped() {
    sourceDropped++;
    // Coalesce notifications when the bounded Activity-side mailbox is full.
    if (exporter && !stopped && (sourceDropped === 1 || sourceDropped % 64 === 0))
      try {
        exporter.postMessage({ kind: 'source-dropped', count: sourceDropped });
      } catch {}
  }
  function start(operation: Operation, traceId?: string) {
    if (
      !enabled ||
      (!exporter && !transport) ||
      stopped ||
      (traceId !== undefined && !validTraceId(traceId))
    )
      return { end(_outcome: Outcome) {} };
    if (pending.size >= 64) {
      dropped();
      return { end(_outcome: Outcome) {} };
    }
    const token = ++sequence;
    pending.add(token);
    try {
      post({ kind: 'start', token, operation, ...(traceId === undefined ? {} : { traceId }) });
    } catch {
      pending.delete(token);
      dropped();
      return { end(_outcome: Outcome) {} };
    }
    let ended = false;
    return {
      end(outcome: Outcome) {
        if (ended) return;
        ended = true;
        try {
          post({ kind: 'end', token, outcome });
          if (transport) pending.delete(token);
        } catch {
          pending.delete(token);
          dropped();
        }
      },
    };
  }
  function stop(): Promise<void> {
    if (closing) return closing;
    stopped = true;
    pending.clear();
    if (!exporter || exited) return Promise.resolve();
    const worker = exporter;
    closing = (async () => {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          worker.off('message', onMessage);
          worker.off('exit', done);
          resolve();
        };
        const onMessage = (message: unknown) => {
          if (message && typeof message === 'object' && 'stopped' in message) done();
        };
        const timer = setTimeout(done, 6000);
        worker.once('exit', done);
        worker.on('message', onMessage);
        try {
          worker.postMessage({ kind: 'stop', sourceDropped });
        } catch {
          done();
        }
      });
      await worker.terminate().catch(() => {});
    })();
    return closing;
  }
  return {
    async measure<T>(
      operation: Operation,
      work: () => Promise<T>,
      outcome: (value: T) => Outcome = () => 'succeeded',
      traceId?: string,
    ): Promise<T> {
      const span = start(operation, traceId);
      try {
        const result = await work();
        let status: Outcome = 'failed';
        try {
          status = outcome(result);
        } catch {}
        span.end(status);
        return result;
      } catch (error) {
        span.end('failed');
        throw error;
      }
    },
    stop,
  };
}
export type RunnerTelemetry = ReturnType<typeof runnerTelemetry>;
