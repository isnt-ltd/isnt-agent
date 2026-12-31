import { z } from 'zod';
import { citedOutputFields } from './evidence-reference';
import {
  BoundaryError,
  boundCapabilityReceipt,
  capabilityJson,
  capabilityEvidenceBinding,
  capabilityReference,
  digest,
  type CapabilityEffect,
  type CapabilityCommand,
  type CapabilityJson,
  type CapabilityReference,
  type CapabilityWorkflowInput,
} from './contracts';
import {
  authorizeEvidence,
  checkEvidenceContext,
  checkEvidenceCitations,
  resolveEvidence,
  type EvidenceBinding,
  type EvidenceCatalog,
  type EvidenceContext,
} from './evidence';
const sha = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
const manifestSchema = z
  .strictObject({
    id: capabilityReference.shape.id,
    implementationSha256: sha,
    contractSha256: sha,
    destinationBindingDigest: sha,
    deadlineMs: z.number().int().min(10).max(5000),
    evidencePolicy: capabilityReference.shape.id.optional(),
    citedArgumentFields: citedOutputFields.optional(),
  })
  .refine(
    (manifest) =>
      manifest.citedArgumentFields === undefined || manifest.evidencePolicy !== undefined,
  );
export type ReviewedCapabilityManifest = z.infer<typeof manifestSchema>;
export interface ReviewedCapabilityDescriptor {
  manifest: ReviewedCapabilityManifest;
  resource: z.ZodType<CapabilityJson>;
  args: z.ZodType<CapabilityJson>;
  receipt: z.ZodType<CapabilityJson>;
  matchesReceipt(effect: Readonly<CapabilityEffect>, evidence: Readonly<CapabilityJson>): boolean;
}
export const reviewedCapabilityReference = (
  manifest: ReviewedCapabilityManifest,
): CapabilityReference => {
  const checked = manifestSchema.parse(manifest);
  return Object.freeze({ id: checked.id, digest: digest(checked) });
};
export const reviewedDestinationBinding = (origin: string) =>
  digest(['reviewed-destination-v1', origin]);
function exact(schema: z.ZodType<CapabilityJson>, value: unknown) {
  const checked = capabilityJson.parse(value);
  const typed = schema.safeParse(checked);
  if (!typed.success || digest(typed.data) !== digest(checked))
    throw new BoundaryError(400, 'invalid_capability_material');
  return checked;
}
/** Descriptors and tenant policy are host-owned; no executor handlers are provided to the API. */
export class ReviewedCapabilityRegistry {
  readonly #entries = new Map<string, ReviewedCapabilityDescriptor>();
  private readonly evidenceCatalog?: EvidenceCatalog;
  constructor(
    descriptors: readonly ReviewedCapabilityDescriptor[],
    readonly permits: (
      tenant: string,
      ref: CapabilityReference,
      resource: Readonly<CapabilityJson>,
      args: Readonly<CapabilityJson>,
    ) => boolean,
    evidenceCatalog?: EvidenceCatalog,
  ) {
    if (evidenceCatalog)
      this.evidenceCatalog = Object.freeze({
        permits: evidenceCatalog.permits.bind(evidenceCatalog),
        resolve: evidenceCatalog.resolve.bind(evidenceCatalog),
      });
    for (const source of descriptors) {
      const manifest = manifestSchema.parse(source.manifest);
      if (manifest.citedArgumentFields) Object.freeze(manifest.citedArgumentFields);
      Object.freeze(manifest);
      if (this.#entries.has(manifest.id)) throw new Error('duplicate_reviewed_capability');
      this.#entries.set(
        manifest.id,
        Object.freeze({ ...source, manifest, matchesReceipt: source.matchesReceipt.bind(source) }),
      );
    }
  }
  resolve(ref: CapabilityReference) {
    const entry = this.#entries.get(ref.id);
    if (!entry || reviewedCapabilityReference(entry.manifest).digest !== ref.digest)
      throw new BoundaryError(403, 'reviewed_capability_denied');
    return entry;
  }
  validate(
    tenant: string,
    effect: Pick<CapabilityEffect, 'capability' | 'resource' | 'args' | 'evidence' | 'citations'>,
    authorize: boolean,
  ) {
    const entry = this.resolve(effect.capability);
    exact(entry.resource, effect.resource);
    exact(entry.args, effect.args);
    if (Boolean(entry.manifest.evidencePolicy) !== Boolean(effect.evidence))
      throw new BoundaryError(403, 'reviewed_evidence_denied');
    const fields = entry.manifest.citedArgumentFields;
    if (
      Boolean(fields) !== Boolean(effect.citations) ||
      (fields &&
        effect.citations &&
        (effect.citations.some(
          (citation) =>
            !fields.includes(citation.field) || !Object.hasOwn(effect.args, citation.field),
        ) ||
          fields.some((field) => !effect.citations!.some((citation) => citation.field === field))))
    )
      throw new BoundaryError(400, 'invalid_capability_citations');
    if (authorize && effect.evidence) {
      try {
        authorizeEvidence(
          this.evidenceCatalog,
          { tenantId: tenant, policy: entry.manifest.evidencePolicy!, subject: effect.capability },
          effect.evidence,
        );
      } catch {
        throw new BoundaryError(403, 'reviewed_evidence_denied');
      }
    }
    if (
      authorize &&
      this.permits(
        tenant,
        Object.freeze({ ...effect.capability }),
        freeze(structuredClone(effect.resource)),
        freeze(structuredClone(effect.args)),
      ) !== true
    )
      throw new BoundaryError(403, 'reviewed_capability_denied');
    return entry;
  }
  validateCitationContext(
    effect: Pick<CapabilityEffect, 'capability' | 'args' | 'citations'>,
    context: EvidenceContext | undefined,
  ) {
    const fields = this.resolve(effect.capability).manifest.citedArgumentFields;
    if (Boolean(fields) !== Boolean(effect.citations))
      throw new BoundaryError(400, 'invalid_capability_citations');
    if (fields) {
      try {
        checkEvidenceCitations(context, effect.args, fields, effect.citations);
      } catch {
        throw new BoundaryError(400, 'invalid_capability_citations');
      }
    }
  }
  resolveContext(command: CapabilityCommand, binding: EvidenceBinding) {
    const entry = this.validate(binding.tenantId, command, true);
    if (!command.evidence) return undefined;
    try {
      const context = resolveEvidence(
        this.evidenceCatalog,
        {
          tenantId: binding.tenantId,
          policy: entry.manifest.evidencePolicy!,
          subject: command.capability,
        },
        binding,
        command.evidence,
      );
      this.validateCitationContext(command, context);
      return context;
    } catch (error) {
      if (error instanceof BoundaryError && error.code === 'invalid_capability_citations')
        throw error;
      throw new BoundaryError(403, 'reviewed_evidence_denied');
    }
  }
  receipt(input: CapabilityWorkflowInput, value: unknown) {
    const entry = this.validate(input.tenantId, input.effect, false);
    const receipt = boundCapabilityReceipt(input, value);
    exact(entry.receipt, receipt.evidence);
    if (
      entry.matchesReceipt(
        freeze(structuredClone(input.effect)),
        freeze(structuredClone(receipt.evidence)),
      ) !== true
    )
      throw new Error('receipt_mismatch');
    return receipt;
  }
}
export interface ReviewedCapabilityInvocation {
  effect: Readonly<CapabilityEffect>;
  proposalDigest: string;
  signal: AbortSignal;
  evidenceContext?: EvidenceContext;
}
export interface ReviewedCapabilityAdapter {
  capability: CapabilityReference;
  dispatch(invocation: ReviewedCapabilityInvocation): Promise<unknown>;
  lookupReceipt(invocation: ReviewedCapabilityInvocation): Promise<unknown | undefined>;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/** Only the worker receives the trusted adapter functions; caller data never chooses a URL or credentials. */
export class ReviewedReceiptInvalid extends Error {
  constructor() {
    super('reviewed_receipt_invalid');
  }
}
export class ReviewedCapabilityExecutor {
  readonly #adapters = new Map<string, ReviewedCapabilityAdapter>();
  constructor(
    readonly registry: ReviewedCapabilityRegistry,
    adapters: readonly ReviewedCapabilityAdapter[],
  ) {
    for (const adapter of adapters) {
      registry.resolve(adapter.capability);
      if (this.#adapters.has(adapter.capability.id)) throw new Error('duplicate_reviewed_adapter');
      this.#adapters.set(
        adapter.capability.id,
        Object.freeze({
          capability: Object.freeze({ ...adapter.capability }),
          dispatch: adapter.dispatch.bind(adapter),
          lookupReceipt: adapter.lookupReceipt.bind(adapter),
        }),
      );
    }
  }
  assertAdapter(input: CapabilityWorkflowInput) {
    const adapter = this.#adapters.get(input.effect.capability.id);
    if (!adapter || digest(adapter.capability) !== digest(input.effect.capability))
      throw new Error('reviewed_adapter_denied');
    return adapter;
  }
  async invoke(
    input: CapabilityWorkflowInput,
    kind: 'dispatch' | 'lookupReceipt',
    context?: EvidenceContext,
  ) {
    const entry = this.registry.validate(input.tenantId, input.effect, kind === 'dispatch');
    const evidence =
      kind === 'dispatch'
        ? checkEvidenceContext(
            capabilityEvidenceBinding(input, input.command),
            input.command.evidence,
            context,
          )
        : undefined;
    if (kind === 'dispatch' && evidence?.digest !== input.effect.contextDigest)
      throw new Error('evidence_binding_invalid');
    if (kind === 'dispatch') this.registry.validateCitationContext(input.effect, evidence);
    if (kind === 'lookupReceipt' && context !== undefined)
      throw new Error('evidence_binding_invalid');
    const adapter = this.assertAdapter(input);
    const controller = new AbortController();
    const signal = controller.signal;
    const limit =
      kind === 'dispatch'
        ? Math.min(entry.manifest.deadlineMs, input.expiresAt - Date.now())
        : entry.manifest.deadlineMs;
    if (limit <= 0) throw new Error('capability_deadline');
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      const value = await Promise.race([
        adapter[kind]({
          effect: freeze(structuredClone(input.effect)),
          proposalDigest: input.proposalDigest,
          signal,
          ...(evidence ? { evidenceContext: evidence } : {}),
        }),
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('capability_deadline')), {
            once: true,
          }),
        ),
      ]);
      if (value === undefined) return undefined;
      try {
        return this.registry.receipt(input, value);
      } catch {
        throw new ReviewedReceiptInvalid();
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
