import { constants, closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { TelemetryError, redactForExport, type TraceRecord, type TraceSink } from './index.ts';

export interface LocalJsonlSink extends TraceSink { close(): void }
/** Single writer, metadata-only JSONL; fsync before accepting each record, file mode 0600. */
export function createLocalJsonlSink(options: { readonly path: string }): LocalJsonlSink {
  let openedFd: number | undefined;
  try {
    const path = resolve(options.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    openedFd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    const stat = fstatSync(openedFd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error('unsafe_file');
    }
    // Never silently merge a new event into a crash-truncated final JSONL record.
    if (stat.size > 0) {
      const tail = Buffer.alloc(1);
      if (readSync(openedFd, tail, 0, 1, stat.size - 1) !== 1 || tail[0] !== 10) throw new Error('incomplete_tail');
    }
  } catch {
    if (openedFd !== undefined) { try { closeSync(openedFd); } catch { /* Preserve fixed error. */ } }
    throw new TelemetryError('write_failed');
  }
  const fd = openedFd;
  let closed = false;
  return Object.freeze({
    write(record: TraceRecord): void {
      if (closed) throw new TelemetryError('write_failed');
      // Reuse the strict exporter projection, then restore only validated local UUIDs/aliases.
      const safe = redactForExport(record);
      const local = {
        ...safe,
        ...(record.sessionId === undefined ? {} : { sessionId: safeUuid(record.sessionId) }),
        ...(record.runId === undefined ? {} : { runId: safeUuid(record.runId) }),
        labels: safeLabels(record.labels),
      };
      const bytes = Buffer.from(`${JSON.stringify(local)}\n`);
      try {
        let written = 0;
        while (written < bytes.length) {
          const count = writeSync(fd, bytes, written, bytes.length - written);
          if (count <= 0) throw new Error('short_write');
          written += count;
        }
        fsyncSync(fd);
      } catch { throw new TelemetryError('write_failed'); }
    },
    flush(): void {
      if (closed) throw new TelemetryError('flush_failed');
      try { fsyncSync(fd); } catch { throw new TelemetryError('flush_failed'); }
    },
    close(): void {
      if (closed) return;
      let failed = false;
      try { fsyncSync(fd); } catch { failed = true; }
      closed = true;
      try { closeSync(fd); } catch { failed = true; }
      if (failed) throw new TelemetryError('flush_failed');
    },
  });
}
function safeUuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new TelemetryError('invalid_metadata');
  return value;
}
function safeLabels(input: TraceRecord['labels']): TraceRecord['labels'] {
  const output: Partial<Record<'route' | 'model' | 'tool' | 'evaluator', string>> = {};
  for (const key of ['route', 'model', 'tool', 'evaluator'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(value)) throw new TelemetryError('invalid_metadata');
    output[key] = value;
  }
  return output;
}
