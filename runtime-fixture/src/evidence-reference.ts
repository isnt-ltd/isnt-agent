import { z } from 'zod';
const sha256 = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
export const evidenceReference = z.strictObject({
  version: z.literal(1),
  sourceId: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  mediaType: z.enum(['text/plain', 'application/json']),
  sha256,
});
export type EvidenceRef = z.infer<typeof evidenceReference>;
export const evidenceReferences = z
  .array(evidenceReference)
  .min(1)
  .max(4)
  .refine(
    (refs) =>
      new Set(refs.map((ref) => JSON.stringify([ref.sourceId, ref.revision]))).size === refs.length,
  );

/** A top-level typed output field and an exact byte range of a pinned snapshot. */
export const citedOutputField = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$(?![\s\S])/);
export const citedOutputFields = z
  .array(citedOutputField)
  .min(1)
  .max(16)
  .refine((fields) => new Set(fields).size === fields.length);
export const evidenceCitation = z.strictObject({
  field: citedOutputField,
  reference: evidenceReference,
  startByte: z.number().int().min(0).max(16384),
  endByte: z.number().int().positive().max(16384),
  sha256,
});
export const evidenceCitations = z.array(evidenceCitation).min(1).max(16);
export type EvidenceCitation = z.infer<typeof evidenceCitation>;
