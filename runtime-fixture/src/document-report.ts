import { evidenceReferences, evidenceContext, checkEvidenceContext } from './evidence';
import { moduleReference } from './report-modules';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, requireRole, tenantIdSchema, type Principal } from './contracts';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const recordId = z.literal('record-001');
const jsonbText = (value: string) => !/\u0000|[\uD800-\uDFFF]/u.test(value);
const boundedValue = z.string().min(1).max(80).refine(jsonbText);
const sourceId = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/);

export const reportSource = z
  .strictObject({
    module: moduleReference.optional(),
    sourceId,
    text: z.string().min(1).max(4096).refine(jsonbText),
    evidence: evidenceReferences.optional(),
  })
  .refine((source) => source.evidence === undefined || source.module !== undefined);
export const reportCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('run.document-report'),
  requestId: z.string().uuid(),
  source: reportSource,
});
export type ReportCommand = z.infer<typeof reportCommand>;

export const reportInput = z.strictObject({
  version: z.literal(1),
  kind: z.literal('document-report'),
  runId: z.string().uuid(),
  tenantId: tenantIdSchema,
  command: reportCommand,
  sourceDigest: sha256,
  expiresAt: z.number().int().positive(),
  evidenceContext: evidenceContext.optional(),
});
export type ReportInput = z.infer<typeof reportInput>;

/** Maintenance-produced metadata. This is never an executable report input. */
export const retiredReportInput = z.strictObject({
  version: z.literal(1),
  kind: z.literal('report-content-retired'),
  runId: z.string().uuid(),
  tenantId: tenantIdSchema,
  requestId: z.string().uuid(),
  requestHash: sha256,
  owner: z.string().min(1).max(128),
  sourceDigest: sha256,
  inputDigest: sha256,
  expiresAt: z.number().int().positive(),
  retiredAt: z.number().int().positive(),
  terminalStatus: z.enum(['succeeded', 'failed', 'expired', 'cancelled']),
  module: moduleReference.optional(),
});
export type RetiredReportInput = z.infer<typeof retiredReportInput>;

export const recordResponse = z.strictObject({ recordId, value: boundedValue });
export type RecordResponse = z.infer<typeof recordResponse>;

const sourceEvidence = z.strictObject({
  recordId,
  recordLine: z.literal('Record: record-001'),
  observedLine: z.string().min(17).max(96),
  observedValue: boundedValue,
});
const recordEvidence = recordResponse.extend({ digest: sha256 });
const resultIdentity = {
  version: z.literal(1),
  sourceId,
  sourceDigest: sha256,
};
export const reportResult = z.discriminatedUnion('status', [
  z.strictObject({
    ...resultIdentity,
    status: z.literal('needs_evidence'),
    sourceEvidence: z.null(),
  }),
  z.strictObject({ ...resultIdentity, status: z.literal('record_unavailable'), sourceEvidence }),
  z.strictObject({
    ...resultIdentity,
    status: z.enum(['matched', 'difference']),
    sourceEvidence,
    recordEvidence,
  }),
]);
export type ReportResult = z.infer<typeof reportResult>;
export type ExtractedReportSource = {
  recordId: 'record-001';
  observedValue: string;
  evidence: z.infer<typeof sourceEvidence>;
};

export function makeReportInput(principal: Principal, raw: ReportCommand): ReportInput {
  requireRole(principal, 'runner');
  const command = reportCommand.parse(raw);
  return reportInput.parse({
    version: 1,
    kind: 'document-report',
    runId: randomUUID(),
    tenantId: principal.tenantId,
    command,
    sourceDigest: digest(command.source),
    expiresAt: Date.now() + 10 * 60_000,
  });
}

/** Parse and authenticate the input's exact content before processing any evidence. */
function checkedInput(input: ReportInput): ReportInput {
  const checked = reportInput.parse(input);
  if (checked.sourceDigest !== digest(checked.command.source))
    throw new Error('report_source_digest_mismatch');
  checkEvidenceContext(checked, checked.command.source.evidence, checked.evidenceContext);
  return checked;
}

/**
 * The source is data. A complete two-line document is required; additional lines,
 * alternate record identifiers, repeated fields and control characters are ambiguous.
 * No document text ever selects an operation or becomes executable instructions.
 */
export function extractReportSource(input: ReportInput): ExtractedReportSource | undefined {
  const { text } = checkedInput(input).command.source;
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const recordLine = lines[0];
  const observedLine = lines[1];
  const prefix = 'Observed value: ';
  if (
    lines.length !== 2 ||
    recordLine !== 'Record: record-001' ||
    !observedLine?.startsWith(prefix)
  )
    return;
  const observedValue = observedLine.slice(prefix.length);
  if (
    !boundedValue.safeParse(observedValue).success ||
    !observedValue.trim() ||
    /[\p{C}\p{Zl}\p{Zp}]/u.test(observedValue) ||
    /(?:^|\s)(?:record|observed value|instruction(?:s)?|command|system|assistant|user):/i.test(
      observedValue,
    )
  )
    return;
  const evidence = sourceEvidence.parse({
    recordId: 'record-001',
    recordLine,
    observedLine,
    observedValue,
  });
  return { recordId: evidence.recordId, observedValue, evidence };
}

/** Report only an exact comparison with a valid record observation, without I/O. */
export function buildReport(input: ReportInput, record?: unknown): ReportResult {
  const checked = checkedInput(input);
  const identity = {
    version: 1 as const,
    sourceId: checked.command.source.sourceId,
    sourceDigest: checked.sourceDigest,
  };
  const source = extractReportSource(checked);
  if (!source) return { ...identity, status: 'needs_evidence', sourceEvidence: null };
  const response = recordResponse.safeParse(record);
  if (!response.success)
    return { ...identity, status: 'record_unavailable', sourceEvidence: source.evidence };
  return {
    ...identity,
    status: response.data.value === source.observedValue ? 'matched' : 'difference',
    sourceEvidence: source.evidence,
    recordEvidence: { ...response.data, digest: digest(response.data) },
  };
}

/** Reconstruct the output from the persisted source and the bounded record evidence. */
export function validateReport(input: ReportInput, report: unknown): ReportResult {
  const checked = reportResult.parse(report);
  const record =
    'recordEvidence' in checked
      ? { recordId: checked.recordEvidence.recordId, value: checked.recordEvidence.value }
      : undefined;
  const expected = buildReport(input, record);
  if (digest(expected) !== digest(checked)) throw new Error('report_evidence_mismatch');
  return checked;
}
