import { z } from 'zod';
import { BoundaryError, capabilitySubmission } from './contracts';
import { reportSource } from './document-report';
import type { StoreProfile } from './store';

const submission = { version: z.literal(1), requestId: z.string().uuid() };
const updateSubmission = z.strictObject({
  ...submission,
  workflow: z.literal('synthetic-update'),
  input: z.strictObject({
    value: z.string().min(1).max(80),
    scenario: z.enum(['normal', 'commit_then_hold']),
  }),
});
const reviewSubmission = z.strictObject({
  ...submission,
  workflow: z.literal('document-review'),
  input: z.strictObject({ fixture: z.enum(['ready', 'needs_evidence']) }),
});
const capabilitySubmit = z.strictObject({
  ...submission,
  workflow: z.literal('reviewed-capability'),
  input: capabilitySubmission,
});
const reportSubmission = z.strictObject({
  ...submission,
  workflow: z.literal('document-report'),
  input: reportSource,
});

/** Trusted built-in definitions, whose names and capabilities are selected by the host. */
export const definitions = Object.freeze({
  'synthetic-update': Object.freeze({
    workflow: 'synthetic-update',
    id: 'synthetic-update@1',
    version: 1,
    profiles: Object.freeze(['fixture', 'scoped'] as const),
    executionKind: 'reviewed-effect',
    schedulerWorkflow: 'reviewedUpdate',
    policy: Object.freeze({
      effect: 'reviewed-write',
      review: 'revision-bound',
      requiresProposal: true,
      scopedCommands: Object.freeze([
        'review.decide',
        'proposal.revise',
        'effect.reconcile',
        'run.cancel',
      ] as const),
    }),
    submission: updateSubmission,
  }),
  'document-review': Object.freeze({
    workflow: 'document-review',
    id: 'document-review@1',
    version: 1,
    profiles: Object.freeze(['fixture'] as const),
    executionKind: 'reviewed-effect',
    schedulerWorkflow: 'operatorCase',
    policy: Object.freeze({
      effect: 'reviewed-write',
      review: 'operator',
      requiresProposal: true,
      scopedCommands: Object.freeze([] as const),
    }),
    submission: reviewSubmission,
  }),
  'reviewed-capability': Object.freeze({
    workflow: 'reviewed-capability',
    id: 'reviewed-capability@1',
    version: 1,
    profiles: Object.freeze(['scoped'] as const),
    executionKind: 'reviewed-effect',
    schedulerWorkflow: 'reviewedCapability',
    policy: Object.freeze({
      effect: 'reviewed-write',
      review: 'revision-bound',
      requiresProposal: true,
      scopedCommands: Object.freeze([
        'review.decide',
        'proposal.revise-capability',
        'effect.reconcile',
        'run.cancel',
      ] as const),
    }),
    submission: capabilitySubmit,
  }),
  'document-report': Object.freeze({
    workflow: 'document-report',
    id: 'document-report@1',
    version: 1,
    profiles: Object.freeze(['scoped'] as const),
    executionKind: 'document-report',
    schedulerWorkflow: 'documentReport',
    policy: Object.freeze({
      effect: 'read-only',
      review: 'none',
      requiresProposal: false,
      scopedCommands: Object.freeze(['run.cancel'] as const),
    }),
    submission: reportSubmission,
  }),
} as const);
export const submitCommand = z.discriminatedUnion('workflow', [
  definitions['synthetic-update'].submission,
  definitions['document-review'].submission,
  definitions['document-report'].submission,
  definitions['reviewed-capability'].submission,
]);
export type SubmitCommand = z.infer<typeof submitCommand>;
export type WorkflowDefinition = (typeof definitions)[keyof typeof definitions];
export type ExecutionKind = WorkflowDefinition['executionKind'];

export function definitionFor(
  profile: StoreProfile,
  workflow: unknown,
): WorkflowDefinition | undefined {
  if (typeof workflow !== 'string' || !Object.hasOwn(definitions, workflow)) return;
  const definition = definitions[workflow as keyof typeof definitions];
  return definition.profiles.some((allowed) => allowed === profile) ? definition : undefined;
}

export function definitionForSubmission(
  profile: StoreProfile,
  command: SubmitCommand,
): WorkflowDefinition {
  const definition = definitionFor(profile, command.workflow);
  if (!definition || definition.version !== command.version)
    throw new BoundaryError(403, 'workflow_denied');
  return definition;
}

export function definitionsFor(profile: StoreProfile): WorkflowDefinition[] {
  return Object.values(definitions).filter((definition) =>
    definition.profiles.some((allowed) => allowed === profile),
  );
}

/** The native operator ledger differentiates the two reviewed-effect workflows. */
export function definitionForExecution(
  profile: StoreProfile,
  executionKind: ExecutionKind,
  hasOperatorItem: boolean,
  capability = false,
): WorkflowDefinition {
  const definition = definitionsFor(profile).find(
    (candidate) =>
      candidate.executionKind === executionKind &&
      (candidate.policy.review === 'operator') === hasOperatorItem &&
      (candidate.workflow === 'reviewed-capability') === capability,
  );
  if (!definition) throw new BoundaryError(403, 'workflow_denied');
  return definition;
}

export function permitsScopedCommand(definition: WorkflowDefinition, command: string): boolean {
  return (
    definition.profiles.some((profile) => profile === 'scoped') &&
    definition.policy.scopedCommands.some((allowed) => allowed === command)
  );
}
