import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { evidenceReferences, evidenceCitations } from './evidence-reference';
import type { EvidenceContext, EvidenceBinding } from './evidence';

const requestId = z.string().uuid();
// Internal scope keys are host-resolved, canonical, bounded ASCII path segments.
export const tenantIdSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$(?![\s\S])/);
export type TenantId = z.infer<typeof tenantIdSchema>;
export const runCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('run.synthetic-update'),
  requestId,
  recordId: z.literal('record-001'),
  value: z.string().min(1).max(80),
  safety: z.enum(['idempotent', 'non_repeatable']),
  scenario: z.enum(['normal', 'commit_then_hold']),
});
export type RunCommand = z.infer<typeof runCommand>;
export const reviewCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('review.decide'),
  requestId,
  proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approve', 'reject']),
});
export type ReviewCommand = z.infer<typeof reviewCommand>;
export const reviseCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('proposal.revise'),
  requestId,
  expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
  nextValue: z.string().min(1).max(80),
});
export type ReviseCommand = z.infer<typeof reviseCommand>;
export const reconcileCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('effect.reconcile'),
  requestId,
  proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  operationId: requestId,
});
export type ReconcileCommand = z.infer<typeof reconcileCommand>;
export const cancelCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('run.cancel'),
  requestId,
  expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CancelCommand = z.infer<typeof cancelCommand>;
export const effectCommand = z.strictObject({
  version: z.literal(1),
  type: z.literal('effect.synthetic-write'),
  operationId: z.string().uuid(),
  tenantId: tenantIdSchema,
  recordId: z.literal('record-001'),
  value: z.string().min(1).max(80),
  safety: z.enum(['idempotent', 'non_repeatable']),
  scenario: z.enum(['normal', 'commit_then_hold']),
});
export type EffectCommand = z.infer<typeof effectCommand>;
export const receiptSchema = z.strictObject({
  operationId: requestId,
  tenantId: tenantIdSchema,
  recordId: z.literal('record-001'),
  value: z.string(),
  receiptId: z.number().int().positive(),
});
export type Receipt = z.infer<typeof receiptSchema>;
export const reconciliationResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('receipt_found'), receipt: receiptSchema }),
  z.strictObject({
    status: z.enum(['receipt_missing', 'lookup_unavailable', 'receipt_invalid', 'lookup_expired']),
  }),
]);
export type ReconciliationResult = z.infer<typeof reconciliationResult>;
export interface Principal {
  tenantId: TenantId;
  actorId: string;
  role: 'runner' | 'reviewer';
}
// Public local fixture identities. These are deliberately not production authentication.
const principals: Readonly<Record<string, Principal>> = Object.freeze({
  'runner-a': { tenantId: 'tenant-a', actorId: 'fixture-runner-a', role: 'runner' },
  'reviewer-a': { tenantId: 'tenant-a', actorId: 'fixture-reviewer-a', role: 'reviewer' },
  'runner-b': { tenantId: 'tenant-b', actorId: 'fixture-runner-b', role: 'runner' },
  'reviewer-b': { tenantId: 'tenant-b', actorId: 'fixture-reviewer-b', role: 'reviewer' },
});
export class BoundaryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export function identity(value: unknown): Principal {
  if (typeof value !== 'string' || !Object.hasOwn(principals, value))
    throw new BoundaryError(401, 'fixture_identity_required');
  return { ...principals[value]! };
}
export function requireRole(principal: Principal, role: Principal['role']) {
  if (principal.role !== role) throw new BoundaryError(403, 'capability_denied');
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map(
          (key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key]),
        )
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
export function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
export interface WorkflowInput {
  version: 1;
  runId: string;
  tenantId: Principal['tenantId'];
  operationId: string;
  command: RunCommand;
  effect: EffectCommand;
  proposalDigest: string;
  expiresAt: number;
}
export function boundReceipt(
  input: Pick<WorkflowInput, 'tenantId' | 'operationId' | 'command'>,
  value: unknown,
): Receipt {
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) throw new Error('receipt_invalid');
  const receipt = parsed.data;
  if (
    receipt.operationId !== input.operationId ||
    receipt.tenantId !== input.tenantId ||
    receipt.recordId !== input.command.recordId ||
    receipt.value !== input.command.value
  )
    throw new Error('receipt_mismatch');
  return receipt;
}
export function makeInput(principal: Principal, command: RunCommand): WorkflowInput {
  const tenantId = tenantIdSchema.parse(principal.tenantId);
  const runId = randomUUID(),
    operationId = randomUUID();
  const effect: EffectCommand = {
    version: 1,
    type: 'effect.synthetic-write',
    operationId,
    tenantId,
    recordId: command.recordId,
    value: command.value,
    safety: command.safety,
    scenario: command.scenario,
  };
  return {
    version: 1,
    runId,
    tenantId,
    operationId,
    command,
    effect,
    proposalDigest: digest(effect),
    expiresAt: Date.now() + 10 * 60_000,
  };
}
export const receiptOutcome = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), receipt: receiptSchema }),
  z.strictObject({ status: z.literal('unknown_external_result') }),
]);
export type EffectOutcome = z.infer<typeof receiptOutcome>;
export type RunState =
  | 'admitted'
  | 'awaiting_review'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'cancelled'
  | 'succeeded'
  | 'unknown_external_result'
  | 'failed';
export const workflowId = (input: Pick<WorkflowInput, 'tenantId' | 'runId'>) =>
  `isnt-fixture/${tenantIdSchema.parse(input.tenantId)}/${input.runId}`;
export const taskQueue = 'isnt-runtime-fixture-v1';

/** New reviewed capability contracts leave the historical fixture shapes unchanged. */
const capabilityDigest = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
export const capabilityReference = z.strictObject({
  id: z
    .string()
    .max(80)
    .regex(/^[a-z][a-z0-9_-]*@[1-9][0-9]*$(?![\s\S])/),
  digest: capabilityDigest,
});
export type CapabilityReference = z.infer<typeof capabilityReference>;
// Validate the raw JSON before Zod constructs an object, so prototype-like
// keys cannot be silently discarded and deep/recursive inputs fail boundedly.
const capabilityJsonRaw = z.unknown().refine((value) => {
  let nodes = 0;
  const visited = new WeakSet<object>();
  const valid = (item: unknown, depth: number): boolean => {
    if (++nodes > 4096 || depth > 32) return false;
    if (item === null || typeof item === 'boolean') return true;
    if (typeof item === 'string') return !item.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(item);
    if (typeof item === 'number') return Number.isFinite(item);
    if (typeof item !== 'object' || visited.has(item)) return false;
    visited.add(item);
    if (Array.isArray(item)) return item.every((entry) => valid(entry, depth + 1));
    if (![Object.prototype, null].includes(Object.getPrototypeOf(item))) return false;
    return Object.entries(item).every(
      ([key, entry]) => key !== '__proto__' && valid(key, depth + 1) && valid(entry, depth + 1),
    );
  };
  try {
    return (
      !!value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      valid(value, 0) &&
      Buffer.byteLength(JSON.stringify(value)) <= 8192
    );
  } catch {
    return false;
  }
}, 'invalid_capability_json');
export const capabilityJson = capabilityJsonRaw.pipe(z.record(z.string(), z.json()));
export type CapabilityJson = z.infer<typeof capabilityJson>;
export const capabilitySubmission = z.strictObject({
  capability: capabilityReference,
  resource: capabilityJson,
  args: capabilityJson,
  evidence: evidenceReferences.optional(),
  citations: evidenceCitations.optional(),
});
export const capabilityCommand = capabilitySubmission.extend({
  version: z.literal(1),
  type: z.literal('run.reviewed-capability'),
  requestId,
});
export type CapabilityCommand = z.infer<typeof capabilityCommand>;
export const capabilityRevision = z.strictObject({
  version: z.literal(1),
  type: z.literal('proposal.revise-capability'),
  requestId,
  expectedDigest: capabilityDigest,
  args: capabilityJson,
  citations: evidenceCitations.optional(),
});
export type CapabilityRevision = z.infer<typeof capabilityRevision>;
export type ReviewedRevision = ReviseCommand | CapabilityRevision;
export const capabilityEffect = capabilitySubmission.extend({
  version: z.literal(1),
  type: z.literal('effect.reviewed-capability'),
  operationId: requestId,
  tenantId: tenantIdSchema,
  destinationBindingDigest: capabilityDigest,
  contextDigest: capabilityDigest.optional(),
});
export type CapabilityEffect = z.infer<typeof capabilityEffect>;
export interface CapabilityWorkflowInput {
  version: 2;
  runId: string;
  tenantId: TenantId;
  operationId: string;
  command: CapabilityCommand;
  effect: CapabilityEffect;
  proposalDigest: string;
  expiresAt: number;
}
/** The original run stores resolved content exactly once. Every proposal uses the compact material below. */
export interface CapabilityRunInput extends CapabilityWorkflowInput {
  evidenceContext?: EvidenceContext;
}
export function capabilityProposalInput(input: CapabilityRunInput): CapabilityWorkflowInput {
  const { evidenceContext: _context, ...proposal } = input;
  return proposal;
}
export function capabilityEvidenceBinding(
  input: Pick<CapabilityWorkflowInput, 'runId' | 'tenantId'>,
  command: Pick<CapabilityCommand, 'capability' | 'resource' | 'evidence'>,
): EvidenceBinding {
  return {
    tenantId: input.tenantId,
    runId: input.runId,
    sourceDigest: digest([
      'reviewed-capability-context-v1',
      command.capability,
      command.resource,
      command.evidence ?? [],
    ]),
  };
}
export type ReviewedWorkflowInput = WorkflowInput | CapabilityWorkflowInput;
export const isCapabilityInput = (input: ReviewedWorkflowInput): input is CapabilityWorkflowInput =>
  input.version === 2;
export const capabilityReceipt = z.strictObject({
  kind: z.literal('capability-receipt'),
  operationId: requestId,
  tenantId: tenantIdSchema,
  proposalDigest: capabilityDigest,
  capability: capabilityReference,
  evidence: capabilityJson,
});
export type CapabilityReceipt = z.infer<typeof capabilityReceipt>;
export const reviewedReceipt = z.union([receiptSchema, capabilityReceipt]);
export const reviewedEffectOutcome = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), receipt: reviewedReceipt }),
  z.strictObject({ status: z.literal('unknown_external_result') }),
]);
export type ReviewedEffectOutcome = z.infer<typeof reviewedEffectOutcome>;
export const reviewedReconciliationResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('receipt_found'), receipt: reviewedReceipt }),
  z.strictObject({
    status: z.enum(['receipt_missing', 'lookup_unavailable', 'receipt_invalid', 'lookup_expired']),
  }),
]);
export type ReviewedReconciliationResult = z.infer<typeof reviewedReconciliationResult>;

export function makeCapabilityInput(
  principal: Principal,
  command: CapabilityCommand,
  destinationBindingDigest: string,
  resolveContext?: (binding: EvidenceBinding) => EvidenceContext | undefined,
): CapabilityRunInput {
  const tenantId = tenantIdSchema.parse(principal.tenantId),
    runId = randomUUID(),
    operationId = randomUUID();
  const context = resolveContext?.(capabilityEvidenceBinding({ tenantId, runId }, command));
  if (Boolean(context) !== Boolean(command.evidence)) throw new Error('input_mismatch');
  const effect = capabilityEffect.parse({
    version: 1,
    type: 'effect.reviewed-capability',
    operationId,
    tenantId,
    destinationBindingDigest,
    capability: command.capability,
    resource: command.resource,
    args: command.args,
    ...(context ? { evidence: command.evidence, contextDigest: context.digest } : {}),
    ...(command.citations ? { citations: command.citations } : {}),
  });
  return {
    version: 2,
    runId,
    tenantId,
    operationId,
    command,
    effect,
    proposalDigest: digest(effect),
    expiresAt: Date.now() + 10 * 60_000,
    ...(context ? { evidenceContext: context } : {}),
  };
}
export function validateReviewedInput(input: ReviewedWorkflowInput) {
  if (
    digest(input.effect) !== input.proposalDigest ||
    input.effect.operationId !== input.operationId ||
    input.effect.tenantId !== input.tenantId
  )
    throw new Error('input_mismatch');
  if (isCapabilityInput(input)) {
    const command = capabilityCommand.parse(input.command),
      effect = capabilityEffect.parse(input.effect);
    for (const key of ['capability', 'resource', 'args'] as const)
      if (digest(command[key]) !== digest(effect[key])) throw new Error('input_mismatch');
    if (
      Boolean(command.evidence) !== Boolean(effect.evidence) ||
      Boolean(effect.contextDigest) !== Boolean(effect.evidence) ||
      (command.evidence && digest(command.evidence) !== digest(effect.evidence)) ||
      Boolean(command.citations) !== Boolean(effect.citations) ||
      (command.citations &&
        (!command.evidence || digest(command.citations) !== digest(effect.citations)))
    )
      throw new Error('input_mismatch');
  } else if (
    input.effect.recordId !== input.command.recordId ||
    input.effect.value !== input.command.value ||
    input.effect.safety !== input.command.safety ||
    input.effect.scenario !== input.command.scenario
  )
    throw new Error('input_mismatch');
}
export function validateCapabilityContinuity(
  original: ReviewedWorkflowInput,
  current: CapabilityWorkflowInput,
) {
  if (
    !isCapabilityInput(original) ||
    original.runId !== current.runId ||
    original.tenantId !== current.tenantId ||
    original.expiresAt !== current.expiresAt ||
    original.command.requestId !== current.command.requestId ||
    digest(original.effect.capability) !== digest(current.effect.capability) ||
    original.effect.destinationBindingDigest !== current.effect.destinationBindingDigest ||
    digest(original.effect.resource) !== digest(current.effect.resource) ||
    original.effect.contextDigest !== current.effect.contextDigest ||
    Boolean(original.effect.evidence) !== Boolean(current.effect.evidence) ||
    Boolean(original.effect.citations) !== Boolean(current.effect.citations) ||
    (original.effect.evidence &&
      digest(original.effect.evidence) !== digest(current.effect.evidence))
  )
    throw new Error('input_mismatch');
}
export function boundCapabilityReceipt(
  input: CapabilityWorkflowInput,
  value: unknown,
): CapabilityReceipt {
  const receipt = capabilityReceipt.parse(value);
  if (
    receipt.operationId !== input.operationId ||
    receipt.tenantId !== input.tenantId ||
    receipt.proposalDigest !== input.proposalDigest ||
    digest(receipt.capability) !== digest(input.effect.capability)
  )
    throw new Error('receipt_mismatch');
  return receipt;
}

/** The scheduler sees identities and an immutable deadline, never reviewed material. */
export const capabilityWorkflowReference = z.strictObject({
  runId: requestId,
  proposalDigest: capabilityDigest,
  expiresAt: z.number().int().positive(),
});
export type CapabilityWorkflowReference = z.infer<typeof capabilityWorkflowReference>;
export type CapabilityWorkflowOutcome = { status: 'succeeded' | 'unknown_external_result' };
export function compactCapabilityInput(
  input: CapabilityWorkflowInput,
): CapabilityWorkflowReference {
  return capabilityWorkflowReference.parse({
    runId: input.runId,
    proposalDigest: input.proposalDigest,
    expiresAt: input.expiresAt,
  });
}
