import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BoundaryError, digest } from './contracts';
import {
  citedOutputFields,
  evidenceCitations,
  evidenceReference,
  evidenceReferences,
  type EvidenceRef,
} from './evidence-reference';
export { evidenceReference, evidenceReferences, type EvidenceRef } from './evidence-reference';

const sha256 = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
const evidenceLimit = 16 * 1024;
const evidenceSnapshot = z.strictObject({
  reference: evidenceReference,
  // Content is the exact UTF-8 string; JSON media uses valid JSON text, not a reserialization.
  content: z
    .string()
    .max(evidenceLimit)
    .refine((s) => !s.includes('\0') && !/[\uD800-\uDFFF]/u.test(s)),
});
const catalogSnapshot = evidenceSnapshot.extend({ tenantId: z.string() });
export type EvidenceSnapshot = Readonly<{ reference: Readonly<EvidenceRef>; content: string }>;
export const evidenceContext = z.strictObject({
  digest: sha256,
  snapshots: z.array(evidenceSnapshot).min(1).max(4),
});
export type EvidenceContext = Readonly<{ digest: string; snapshots: readonly EvidenceSnapshot[] }>;
export type EvidenceBinding = Readonly<{ tenantId: string; runId: string; sourceDigest: string }>;
export type EvidenceAccess = Readonly<{
  tenantId: string;
  policy: string;
  subject: Readonly<{ id: string; digest: string }>;
}>;
/** Trusted application-owned synchronous catalog. Acquisition and I/O occur outside admission. */
export interface EvidenceCatalog {
  permits(access: EvidenceAccess, ref: Readonly<EvidenceRef>): boolean;
  resolve(
    access: EvidenceAccess,
    ref: Readonly<EvidenceRef>,
  ): (EvidenceSnapshot & { readonly tenantId: string }) | undefined;
}

function checkSnapshots(refs: EvidenceRef[], raw: unknown) {
  const snapshots = z.array(evidenceSnapshot).min(1).max(4).parse(raw);
  if (snapshots.length !== refs.length) throw new Error('evidence_binding_invalid');
  let bytes = 0;
  snapshots.forEach(({ reference, content }, index) => {
    bytes += Buffer.byteLength(content, 'utf8');
    if (
      bytes > evidenceLimit ||
      digest(reference) !== digest(refs[index]) ||
      createHash('sha256').update(content, 'utf8').digest('hex') !== reference.sha256
    ) {
      throw new Error('evidence_binding_invalid');
    }
    if (reference.mediaType === 'application/json') JSON.parse(content);
  });
  return snapshots;
}
function contextDigest(binding: EvidenceBinding, refs: EvidenceRef[]) {
  return digest([
    'evidence-context-v1',
    binding.tenantId,
    binding.runId,
    binding.sourceDigest,
    refs,
  ]);
}
export function checkEvidenceContext(
  binding: EvidenceBinding,
  refs: EvidenceRef[] | undefined,
  raw: unknown,
): EvidenceContext | undefined {
  try {
    if (refs === undefined) {
      if (raw !== undefined) throw new Error('evidence_binding_invalid');
      return;
    }
    refs = evidenceReferences.parse(refs);
    const checked = evidenceContext.parse(raw);
    if (checked.digest !== contextDigest(binding, refs))
      throw new Error('evidence_binding_invalid');
    const snapshots = checkSnapshots(refs, checked.snapshots);
    return Object.freeze({
      digest: checked.digest,
      snapshots: Object.freeze(
        snapshots.map(({ reference, content }) =>
          Object.freeze({ reference: Object.freeze(reference), content }),
        ),
      ),
    });
  } catch {
    throw new Error('evidence_binding_invalid');
  }
}
export function authorizeEvidence(
  catalog: EvidenceCatalog | undefined,
  access: EvidenceAccess,
  refs: EvidenceRef[],
) {
  const checked = evidenceReferences.safeParse(refs);
  const safeAccess = Object.freeze({ ...access, subject: Object.freeze({ ...access.subject }) });
  if (
    !checked.success ||
    !catalog ||
    !checked.data.every((ref) => catalog.permits(safeAccess, Object.freeze({ ...ref })) === true)
  ) {
    throw new BoundaryError(403, 'report_evidence_denied');
  }
}
export function resolveEvidence(
  catalog: EvidenceCatalog | undefined,
  access: EvidenceAccess,
  binding: EvidenceBinding,
  refs: EvidenceRef[],
) {
  try {
    refs = evidenceReferences.parse(refs);
    if (access.tenantId !== binding.tenantId) throw new Error('evidence_binding_invalid');
    authorizeEvidence(catalog, access, refs);
    const safeAccess = Object.freeze({ ...access, subject: Object.freeze({ ...access.subject }) });
    const snapshots = refs.map((ref) => {
      const { tenantId, ...snapshot } = catalogSnapshot.parse(
        catalog!.resolve(safeAccess, Object.freeze({ ...ref })),
      );
      if (tenantId !== access.tenantId) throw new Error('evidence_binding_invalid');
      return snapshot;
    });
    return checkEvidenceContext(binding, refs, {
      digest: contextDigest(binding, refs),
      snapshots,
    })!;
  } catch {
    throw new BoundaryError(403, 'report_evidence_denied');
  }
}

/** Integrity of locators against already verified bytes. This does not grade factual support. */
export function checkEvidenceCitations(
  context: EvidenceContext | undefined,
  output: Record<string, unknown>,
  requiredFields: readonly string[],
  raw: unknown,
) {
  if (!context) throw new Error('evidence_citation_invalid');
  const required = new Set(citedOutputFields.parse(requiredFields));
  const citations = evidenceCitations.parse(raw);
  const seen = new Set<string>();
  const covered = new Set<string>();
  for (const citation of citations) {
    if (!required.has(citation.field) || !Object.hasOwn(output, citation.field))
      throw new Error('evidence_citation_invalid');
    const key = digest([citation.field, citation.reference, citation.startByte, citation.endByte]);
    if (seen.has(key)) throw new Error('evidence_citation_invalid');
    seen.add(key);
    const snapshot = context.snapshots.find(
      (snapshot) => digest(snapshot.reference) === digest(citation.reference),
    );
    if (!snapshot) throw new Error('evidence_citation_invalid');
    const bytes = Buffer.from(snapshot.content, 'utf8');
    if (citation.startByte >= citation.endByte || citation.endByte > bytes.length)
      throw new Error('evidence_citation_invalid');
    const range = bytes.subarray(citation.startByte, citation.endByte);
    // Decoding with fatal mode requires both offsets to be UTF-8 codepoint boundaries.
    new TextDecoder('utf-8', { fatal: true }).decode(range);
    if (createHash('sha256').update(range).digest('hex') !== citation.sha256)
      throw new Error('evidence_citation_invalid');
    covered.add(citation.field);
  }
  if (covered.size !== required.size) throw new Error('evidence_citation_invalid');
  return citations;
}
