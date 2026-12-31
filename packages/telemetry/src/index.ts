/** Metadata-only telemetry. Content is intentionally not representable. */
export const SPAN_KINDS = [
  'agent', 'model', 'tool', 'retrieval', 'review', 'evaluation', 'storage', 'stream',
] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];
export const SPAN_STATUSES = ['ok', 'error', 'cancelled', 'refused', 'escalated'] as const;
export type SpanStatus = (typeof SPAN_STATUSES)[number];
export const ERROR_CODES = [
  'timeout', 'rate_limit', 'invalid_output', 'missing_evidence', 'policy_refusal',
  'cancelled', 'internal', 'storage_failure',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export const METRIC_NAMES = [
  'firstTokenMs', 'queueMs', 'reviewWaitMs', 'retryCount', 'eventCount',
  'evidenceCount', 'missingEvidenceCount', 'evaluationScore',
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];
export type SpanMetrics = Readonly<Partial<Record<MetricName, number>>>;
export const USAGE_NAMES = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'costUsd'] as const;
/** Omit unknown usage. Zero means measured zero, not unknown. Cost is supplied, never inferred. */
export type SpanUsage = Readonly<Partial<Record<(typeof USAGE_NAMES)[number], number>>>;
export const LABEL_NAMES = ['route', 'model', 'tool', 'evaluator'] as const;
export type LabelName = (typeof LABEL_NAMES)[number];
export type SpanLabels = Readonly<Partial<Record<LabelName, string>>>;
export type LabelCatalog = Readonly<Partial<Record<LabelName, readonly string[]>>>;

export interface TraceContext {
  readonly traceId: string;
  /** Random application UUIDs only. Never names, email addresses, or document identifiers. */
  readonly sessionId?: string;
  readonly runId?: string;
}
interface SpanBase extends TraceContext {
  readonly schemaVersion: 1;
  readonly recordId: string;
  readonly sequence: number;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: SpanKind;
  readonly labels: SpanLabels;
  readonly startedAtMs: number;
}
export interface SpanStarted extends SpanBase { readonly type: 'span.started' }
export interface SpanEnded extends SpanBase {
  readonly type: 'span.ended';
  readonly endedAtMs: number;
  readonly durationMs: number;
  readonly status: SpanStatus;
  readonly errorCode?: ErrorCode;
  readonly usage: SpanUsage;
  readonly metrics: SpanMetrics;
}
export type TraceRecord = SpanStarted | SpanEnded;

/** Synchronous acceptance. A durable sink must throw if it cannot persist a record. */
export interface TraceSink {
  write(record: TraceRecord): void;
  flush?(): void;
}
export const noopSink: TraceSink = Object.freeze({ write(_record: TraceRecord): void {} });
export interface StartSpan {
  readonly kind: SpanKind;
  /** Must identify a previously started span in this trace. */
  readonly parentSpanId?: string;
  /** Values must be predeclared static aliases in the telemetry label catalog. */
  readonly labels?: SpanLabels;
}
export interface EndSpan {
  readonly status: SpanStatus;
  readonly errorCode?: ErrorCode;
  readonly usage?: SpanUsage;
  readonly metrics?: SpanMetrics;
}
export interface SpanHandle {
  readonly spanId: string;
  readonly traceId: string;
  /** Returns false after successful end. A failed write retries the same immutable record. */
  end(result: EndSpan): boolean;
}
export interface TraceHandle {
  readonly context: TraceContext;
  startSpan(input: StartSpan): SpanHandle;
}
export interface Telemetry {
  startTrace(context?: Pick<TraceContext, 'sessionId' | 'runId'>): TraceHandle;
  flush(): void;
}
export interface TelemetryOptions {
  readonly sink?: TraceSink;
  readonly labels?: LabelCatalog;
  /** Injectable clocks for deterministic tests; duration uses the monotonic clock. */
  readonly clock?: { readonly wallTimeMs: () => number; readonly monotonicMs: () => number };
}
export class TelemetryError extends Error {
  readonly code: 'invalid_metadata' | 'write_failed' | 'flush_failed';
  constructor(code: TelemetryError['code']) {
    super(`Telemetry ${code}`);
    this.name = 'TelemetryError';
    this.code = code;
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function invalid(): never { throw new TelemetryError('invalid_metadata'); }
function uuid(value: unknown): string {
  return typeof value === 'string' && UUID.test(value) ? value : invalid();
}
function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : invalid();
}
function member<T extends string>(value: unknown, values: readonly T[]): T {
  return typeof value === 'string' && values.includes(value as T) ? value as T : invalid();
}
function metrics(input: SpanMetrics = {}): SpanMetrics {
  const out: Partial<Record<MetricName, number>> = {};
  for (const key of METRIC_NAMES) {
    const value = input[key];
    if (value === undefined) continue;
    finite(value);
    if (key.endsWith('Count') && !Number.isSafeInteger(value)) invalid();
    if (key === 'evaluationScore' && value > 1) invalid();
    out[key] = value;
  }
  return Object.freeze(out);
}
function usage(input: SpanUsage = {}): SpanUsage {
  const out: Partial<Record<(typeof USAGE_NAMES)[number], number>> = {};
  for (const key of USAGE_NAMES) {
    const value = input[key];
    if (value === undefined) continue;
    finite(value);
    if (key !== 'costUsd' && !Number.isSafeInteger(value)) invalid();
    out[key] = value;
  }
  if (out.cachedInputTokens !== undefined && out.inputTokens !== undefined && out.cachedInputTokens > out.inputTokens) invalid();
  return Object.freeze(out);
}
function labels(input: SpanLabels, catalog: LabelCatalog): SpanLabels {
  const out: Partial<Record<LabelName, string>> = {};
  for (const key of LABEL_NAMES) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(value) || !catalog[key]?.includes(value)) invalid();
    out[key] = value;
  }
  return Object.freeze(out);
}

export function createTelemetry(options: TelemetryOptions = {}): Telemetry {
  const sink = options.sink ?? noopSink;
  // Snapshot configuration so later mutation cannot widen the accepted aliases.
  const catalog: Partial<Record<LabelName, readonly string[]>> = {};
  for (const key of LABEL_NAMES) catalog[key] = Object.freeze([...(options.labels?.[key] ?? [])]);
  const clock = options.clock ?? { wallTimeMs: () => Date.now(), monotonicMs: () => performance.now() };
  let sequence = 0;
  function write(record: TraceRecord): void {
    try {
      const returned: unknown = sink.write(record);
      if (returned && typeof returned === 'object' && 'then' in returned) {
        // A Promise cannot acknowledge a synchronous durable write. Observe rejection.
        void Promise.resolve(returned).catch(() => {});
        throw new TelemetryError('write_failed');
      }
    } catch { throw new TelemetryError('write_failed'); }
  }
  return Object.freeze({
    startTrace(input: Pick<TraceContext, 'sessionId' | 'runId'> = {}): TraceHandle {
      const context: TraceContext = Object.freeze({
        traceId: globalThis.crypto.randomUUID(),
        ...(input.sessionId === undefined ? {} : { sessionId: uuid(input.sessionId) }),
        ...(input.runId === undefined ? {} : { runId: uuid(input.runId) }),
      });
      const spanIds = new Set<string>();
      return Object.freeze({
        context,
        startSpan(input: StartSpan): SpanHandle {
          const parentSpanId = input.parentSpanId;
          if (parentSpanId !== undefined && !spanIds.has(uuid(parentSpanId))) invalid();
          const base = Object.freeze({
            ...context,
            schemaVersion: 1 as const,
            spanId: globalThis.crypto.randomUUID(),
            ...(parentSpanId === undefined ? {} : { parentSpanId }),
            kind: member(input.kind, SPAN_KINDS),
            labels: labels(input.labels ?? {}, catalog),
            startedAtMs: finite(clock.wallTimeMs()),
          });
          const started = finite(clock.monotonicMs());
          write(Object.freeze({ ...base, recordId: globalThis.crypto.randomUUID(), sequence: ++sequence, type: 'span.started' }));
          spanIds.add(base.spanId);
          let ended = false;
          let pendingEnd: SpanEnded | undefined;
          return Object.freeze({
            spanId: base.spanId,
            traceId: context.traceId,
            end(result: EndSpan): boolean {
              if (ended) return false;
              const record: SpanEnded = pendingEnd ?? Object.freeze({
                ...base,
                recordId: globalThis.crypto.randomUUID(),
                sequence: ++sequence,
                type: 'span.ended',
                endedAtMs: finite(clock.wallTimeMs()),
                durationMs: Math.max(0, finite(clock.monotonicMs()) - started),
                status: member(result.status, SPAN_STATUSES),
                ...(result.errorCode === undefined ? {} : { errorCode: member(result.errorCode, ERROR_CODES) }),
                usage: usage(result.usage),
                metrics: metrics(result.metrics),
              });
              pendingEnd = record;
              write(record);
              ended = true;
              return true;
            },
          });
        },
      });
    },
    flush(): void {
      try {
        const returned: unknown = sink.flush?.();
        if (returned && typeof returned === 'object' && 'then' in returned) {
          void Promise.resolve(returned).catch(() => {});
          throw new TelemetryError('flush_failed');
        }
      } catch { throw new TelemetryError('flush_failed'); }
    },
  });
}

/** Copy only approved fields. The exporter never receives local correlation IDs or labels. */
export type RedactedTraceRecord = (
  | Omit<SpanStarted, 'sessionId' | 'runId' | 'labels'>
  | Omit<SpanEnded, 'sessionId' | 'runId' | 'labels'>
) & {
  readonly labels: Readonly<Record<string, never>>;
};
export function redactForExport(record: TraceRecord): RedactedTraceRecord {
  // Reconstruct rather than spread: even unknown runtime fields cannot escape.
  const base = {
    schemaVersion: 1 as const,
    recordId: uuid(record.recordId),
    sequence: finite(record.sequence),
    traceId: uuid(record.traceId),
    spanId: uuid(record.spanId),
    ...(record.parentSpanId === undefined ? {} : { parentSpanId: uuid(record.parentSpanId) }),
    kind: member(record.kind, SPAN_KINDS),
    labels: Object.freeze({}),
    startedAtMs: finite(record.startedAtMs),
  };
  if (record.type === 'span.started') return Object.freeze({ ...base, type: 'span.started' });
  if (record.type !== 'span.ended') invalid();
  return Object.freeze({
    ...base,
    type: 'span.ended',
    endedAtMs: finite(record.endedAtMs),
    durationMs: finite(record.durationMs),
    status: member(record.status, SPAN_STATUSES),
    ...(record.errorCode === undefined ? {} : { errorCode: member(record.errorCode, ERROR_CODES) }),
    usage: usage(record.usage),
    metrics: metrics(record.metrics),
  });
}
export interface RedactedExportOptions {
  /** Must be explicitly true. No environment-variable auto-enablement. */
  readonly enabled: boolean;
  /** User-provided adapter. This package has no vendor SDK or network transport. */
  readonly send: (records: readonly RedactedTraceRecord[]) => void | Promise<void>;
}
export async function exportRedacted(records: readonly TraceRecord[], options: RedactedExportOptions): Promise<void> {
  if (options.enabled !== true) return;
  await options.send(Object.freeze(records.map(redactForExport)));
}

export interface SpanSummary {
  readonly completed: number;
  readonly statuses: Readonly<Record<SpanStatus, number>>;
  readonly durationMs: { readonly p50: number | null; readonly p95: number | null };
  readonly usageTotals: SpanUsage;
  readonly usageKnownSpans: Readonly<Record<(typeof USAGE_NAMES)[number], number>>;
}
/** Exact local percentiles over completed spans. Call per kind to keep denominators meaningful. */
export function summarizeSpans(records: readonly TraceRecord[], kind: SpanKind): SpanSummary {
  const spans = new Map<string, SpanEnded>();
  for (const record of records) {
    if (record.type === 'span.ended' && record.kind === kind) spans.set(`${record.traceId}:${record.spanId}`, record);
  }
  const durations = [...spans.values()].map(record => record.durationMs).sort((a, b) => a - b);
  const statuses: Record<SpanStatus, number> = { ok: 0, error: 0, cancelled: 0, refused: 0, escalated: 0 };
  const usageTotals: Partial<Record<(typeof USAGE_NAMES)[number], number>> = {};
  const usageKnownSpans = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 };
  for (const record of spans.values()) {
    statuses[record.status]++;
    for (const key of USAGE_NAMES) {
      if (record.usage[key] === undefined) continue;
      usageTotals[key] = (usageTotals[key] ?? 0) + record.usage[key];
      usageKnownSpans[key]++;
    }
  }
  const percentile = (p: number): number | null => durations[Math.ceil(durations.length * p) - 1] ?? null;
  return Object.freeze({
    completed: spans.size,
    statuses: Object.freeze(statuses),
    durationMs: Object.freeze({ p50: percentile(0.5), p95: percentile(0.95) }),
    usageTotals: Object.freeze(usageTotals),
    usageKnownSpans: Object.freeze(usageKnownSpans),
  });
}
