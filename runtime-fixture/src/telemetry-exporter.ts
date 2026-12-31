import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { writeFile, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Operation, Outcome } from './telemetry';
import { validTraceId } from './run-trace';
import type { ExporterConfig } from './telemetry-config';
interface Span {
  traceId: string;
  spanId: string;
  end(value: { outcome: Outcome }): boolean;
}
interface Hook {
  start(value: { operation: Operation; traceId?: string }): Span;
  flush(): Promise<{ exported: number; dropped: number; failedExports: number }>;
}
type Factory = (options: { enabled: true; endpoint: string }) => Hook;
if (!parentPort) throw new Error('exporter_requires_worker_thread');
const port = parentPort;
const loaded: unknown = require(resolve(__dirname, '../../observability/hook.mjs'));
if (
  !loaded ||
  typeof loaded !== 'object' ||
  !('createFixtureTelemetry' in loaded) ||
  typeof loaded.createFixtureTelemetry !== 'function'
)
  throw new Error('invalid_fixture_hook');
const config = workerData as ExporterConfig;
const hook = (loaded.createFixtureTelemetry as Factory)({
  enabled: true,
  endpoint: config.endpoint,
});
const active = new Map<number, { operation: Operation; span: Span }>();
const recent: { operation: Operation; outcome: Outcome; traceId: string; spanId: string }[] = [];
let exported = 0,
  hookDropped = 0,
  localDropped = 0,
  sourceDropped = 0,
  failedExports = 0,
  unexpectedFailures = 0,
  stopping = false;
let flushing: Promise<void> | undefined,
  writing: Promise<void> | undefined,
  dirty = false;
let diagnosticsUnavailable = false;
function snapshot(): Promise<void> {
  dirty = true;
  if (writing) return writing;
  writing = (async () => {
    while (dirty) {
      dirty = false;
      const temporary = config.diagnosticsPath + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(
          temporary,
          JSON.stringify({
            enabled: true,
            ready: !stopping,
            exported,
            dropped: hookDropped + localDropped + sourceDropped,
            failedExports: failedExports + unexpectedFailures,
            recent,
          }),
          { mode: 0o600, flag: 'wx' },
        );
        await rename(temporary, config.diagnosticsPath);
        if (diagnosticsUnavailable) {
          diagnosticsUnavailable = false;
          port.postMessage({ diagnostics: 'recovered' });
        }
      } catch {
        if (!diagnosticsUnavailable) {
          diagnosticsUnavailable = true;
          port.postMessage({ diagnostics: 'unavailable' });
        }
        await unlink(temporary).catch(() => {});
      }
    }
  })().finally(() => {
    writing = undefined;
  });
  return writing;
}
function flush(): Promise<void> {
  if (flushing) return flushing;
  flushing = hook
    .flush()
    .then((result) => {
      exported += result.exported;
      // Hook failure and drop counters are cumulative; exported is a batch count.
      hookDropped = result.dropped;
      failedExports = result.failedExports;
    })
    .catch(() => {
      unexpectedFailures++;
    })
    .finally(() => {
      flushing = undefined;
      void snapshot();
    });
  return flushing;
}
port.on('message', (message: unknown) => {
  if (!message || typeof message !== 'object' || !('kind' in message)) return;
  if (
    message.kind === 'source-dropped' &&
    'count' in message &&
    typeof message.count === 'number' &&
    Number.isSafeInteger(message.count) &&
    message.count >= sourceDropped
  ) {
    sourceDropped = message.count;
    void snapshot();
    return;
  }
  if (message.kind === 'stop') {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    if (
      'sourceDropped' in message &&
      typeof message.sourceDropped === 'number' &&
      Number.isSafeInteger(message.sourceDropped)
    )
      sourceDropped = Math.max(sourceDropped, message.sourceDropped);
    void (async () => {
      await flushing;
      await flush();
      await snapshot();
      port.postMessage({ stopped: true });
    })();
    return;
  }
  if (
    stopping ||
    !('token' in message) ||
    typeof message.token !== 'number' ||
    !Number.isSafeInteger(message.token)
  )
    return;
  try {
    if (
      message.kind === 'start' &&
      'operation' in message &&
      (message.operation === 'fixture_read' || message.operation === 'fixture_write') &&
      active.size < 64
    ) {
      const traceId = 'traceId' in message ? message.traceId : undefined;
      if (traceId !== undefined && !validTraceId(traceId)) throw new Error('invalid_trace_id');
      active.set(message.token, {
        operation: message.operation,
        span: hook.start({
          operation: message.operation,
          ...(traceId === undefined ? {} : { traceId }),
        }),
      });
    } else if (
      message.kind === 'end' &&
      'outcome' in message &&
      (message.outcome === 'succeeded' ||
        message.outcome === 'failed' ||
        message.outcome === 'refused')
    ) {
      const item = active.get(message.token);
      active.delete(message.token);
      if (item) {
        item.span.end({ outcome: message.outcome });
        recent.push({
          operation: item.operation,
          outcome: message.outcome,
          traceId: item.span.traceId,
          spanId: item.span.spanId,
        });
        if (recent.length > 16) recent.shift();
      }
      port.postMessage({ ack: message.token });
      void snapshot();
    }
  } catch {
    localDropped++;
    port.postMessage({ ack: message.token });
  }
});
const timer = setInterval(() => {
  void flush();
}, 500);
timer.unref();
void snapshot();
