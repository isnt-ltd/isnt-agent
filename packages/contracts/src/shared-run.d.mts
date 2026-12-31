/** Host-validated scope key of 1–64 lowercase ASCII characters. Use alphanumeric endpoints and internal hyphens or underscores. */
export type TenantId = string;
export type RunEntry = 'chat' | 'headless';
export type SyntheticSubmit = {
  version: 1;
  requestId: string;
  workflow: 'synthetic-update';
  input: { value: string; scenario: 'normal' | 'commit_then_hold' };
};
export type DocumentSubmit = {
  version: 1;
  requestId: string;
  workflow: 'document-review';
  input: { fixture: 'ready' | 'needs_evidence' };
};
export interface ReportModuleReference {
  id: string;
  digest: string;
}
export interface EvidenceRef {
  version: 1;
  sourceId: string;
  revision: number;
  mediaType: 'text/plain' | 'application/json';
  sha256: string;
}
export interface EvidenceCitation {
  field: string;
  reference: EvidenceRef;
  startByte: number;
  endByte: number;
  sha256: string;
}
export interface ModuleReport {
  status: 'module_completed';
  module: ReportModuleReference;
  sourceDigest: string;
  operationKey: string;
  outputDigest: string;
  evidence?: EvidenceRef[] | undefined;
  contextDigest?: string | undefined;
  citations?: EvidenceCitation[] | undefined;
  citationsDigest?: string | undefined;
  output: Record<string, unknown>;
}
export type ReportSubmit = {
  version: 1;
  requestId: string;
  workflow: 'document-report';
  input: {
    sourceId: string;
    text: string;
    module?: ReportModuleReference;
    evidence?: EvidenceRef[];
  };
};
/** Host schemas validate each bounded JSON object before use. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}
export interface CapabilityReference {
  id: string;
  digest: string;
}
export type ReviewedCapabilitySubmit = {
  version: 1;
  requestId: string;
  workflow: 'reviewed-capability';
  input: {
    capability: CapabilityReference;
    resource: JsonObject;
    args: JsonObject;
    evidence?: EvidenceRef[];
    citations?: EvidenceCitation[];
  };
};
export type CapabilityRevisionCommand = {
  version: 1;
  requestId: string;
  type: 'proposal.revise-capability';
  expectedDigest: string;
  args: JsonObject;
  citations?: EvidenceCitation[];
};
export interface SyntheticReceipt {
  kind?: never;
  operationId: string;
  tenantId: TenantId;
  recordId: 'record-001';
  value: string;
  receiptId: number;
}
export interface CapabilityReceipt {
  kind: 'capability-receipt';
  operationId: string;
  tenantId: TenantId;
  proposalDigest: string;
  capability: CapabilityReference;
  evidence: JsonObject;
}
export type EffectReceipt = SyntheticReceipt | CapabilityReceipt;
export type ReviewDecision = {
  version: 1;
  requestId: string;
  type: 'review.decide';
  proposalDigest: string;
  decision: 'approve' | 'reject';
};
export type RevisionCommand = {
  version: 1;
  requestId: string;
  type: 'proposal.revise';
  expectedDigest: string;
  nextValue: string;
};
export type ReconcileCommand = {
  version: 1;
  requestId: string;
  type: 'effect.reconcile';
  proposalDigest: string;
  operationId: string;
};
export type CancelCommand = {
  version: 1;
  type: 'run.cancel';
  requestId: string;
  expectedDigest: string;
};
export type ReconciliationResult =
  | {
      status: 'receipt_found';
      receipt: EffectReceipt;
    }
  | { status: 'receipt_missing' | 'lookup_unavailable' | 'receipt_invalid' | 'lookup_expired' };
export interface OperatorExpected {
  inputRevision: number;
  inputDigest: string;
  proposalRevision: number;
  digest: string;
  operationId: string;
  state: string;
}
export type OperatorCommand = {
  version: 1;
  requestId: string;
  action: 'approve' | 'reject' | 'revise_document' | 'supply_evidence' | 'reconcile';
  expected: OperatorExpected;
  observedForMs?: number;
};
export interface RunReceipt {
  version: 1;
  id: string;
  definition: string;
  operationId: string;
  links: { self: string; events: string; commands: string };
}
export type ReportReceipt = Omit<RunReceipt, 'operationId'> & { module?: ReportModuleReference };
export type DocumentReportResult = {
  version: 1;
  sourceId: string;
  sourceDigest: string;
} & (
  | { status: 'needs_evidence'; sourceEvidence: null }
  | { status: 'record_unavailable'; sourceEvidence: ReportSourceEvidence }
  | {
      status: 'matched' | 'difference';
      sourceEvidence: ReportSourceEvidence;
      recordEvidence: { recordId: 'record-001'; value: string; digest: string };
    }
);
export interface ReportSourceEvidence {
  recordId: 'record-001';
  recordLine: 'Record: record-001';
  observedLine: string;
  observedValue: string;
}
export interface CommandReceipt {
  version: 1;
  commandId: string;
  links: { self: string };
}
export interface CommandResult {
  version: 1;
  commandId: string;
  result: { status: 'applied' | 'rejected'; reason?: string } | null;
  delivery?: {
    status: 'pending' | 'retrying' | 'applied' | 'rejected';
    attempts: number;
    reason?: string;
  };
  reconciliation?: ReconciliationResult;
}
export interface ScopedReview {
  tenantId: TenantId;
  kind: 'review';
  proposalDigest: string;
  proposalRevision: number;
  operationId: string;
  recordId: 'record-001';
  value: string;
  safety: 'idempotent' | 'non_repeatable';
  scenario: 'normal' | 'commit_then_hold';
}
export interface ScopedCapabilityReview {
  kind: 'capability-review';
  tenantId: TenantId;
  proposalDigest: string;
  proposalRevision: number;
  operationId: string;
  capability: CapabilityReference;
  destinationBindingDigest: string;
  resource: JsonObject;
  args: JsonObject;
  evidence?: EvidenceRef[];
  citations?: EvidenceCitation[];
  contextDigest?: string;
}
export interface RunSnapshot {
  version: 1;
  id: string;
  definition: string;
  status: string;
  terminal: boolean;
  operationId: string;
  outcome?: { kind: string; [key: string]: unknown };
  review?:
    | { kind: 'review'; proposalDigest: string }
    | ScopedReview
    | { kind: 'operator'; expected: OperatorExpected };
  operatorState?: string;
  expiresAt: number;
}
export type ScopedRunSnapshot = Omit<
  RunSnapshot,
  'review' | 'operatorState' | 'operationId' | 'outcome'
> & {
  operationId?: string;
  canCancel?: boolean;
  contentRetired?: true;
  cancelDigest?: string;
  recovery?: { attempts: number; status: string; reason?: string };
  review?: ScopedReview | ScopedCapabilityReview;
  module?: ReportModuleReference;
  outcome?:
    | { kind: 'module-report'; report: ModuleReport }
    | { kind: 'document-report'; report: DocumentReportResult }
    | {
        kind: 'effect-receipt';
        receipt: EffectReceipt;
      }
    | { kind: 'unknown' }
    | { kind: 'refusal'; reason: string };
  reconciliation?: {
    proposalDigest: string;
    operationId: string;
    attempt?: { commandId: string; result: ReconciliationResult | null; expiresAt: number };
  };
};
export interface ScopedRunSummary {
  contentRetired?: true;
  module?: ReportModuleReference;
  id: string;
  definition: string;
  status: string;
  operationId?: string;
  expiresAt: number;
}
export interface ScopedRunPage {
  version: 1;
  runs: ScopedRunSummary[];
  nextCursor?: string;
}
export interface EventsOptions {
  after?: number;
  signal?: AbortSignal;
}
export interface ScopedRunEventData {
  runId: string;
  type: string;
  subject?: 'effect' | 'run';
  traceId?: string;
  occurredAt?: string;
}
export interface FixtureRunClient {
  submit(command: SyntheticSubmit | DocumentSubmit): Promise<RunReceipt>;
  get(id: string): Promise<RunSnapshot>;
  command(
    id: string,
    command: ReviewDecision | OperatorCommand,
    actor?: string,
  ): Promise<CommandReceipt>;
  commandResult(id: string, commandId: string, actor?: string): Promise<CommandResult>;
  events(id: string, options?: EventsOptions): Promise<Response>;
}
export interface ScopedRunClient {
  session(): Promise<{
    version: 1;
    principal: { tenantId: TenantId; actorId: string; role: 'runner' | 'reviewer' };
    expiresAt: number;
    deliveryRuntime: 'temporal' | 'controlled';
  }>;
  list(options?: { after?: string }): Promise<ScopedRunPage>;
  submit(command: SyntheticSubmit): Promise<RunReceipt>;
  submit(command: ReportSubmit): Promise<ReportReceipt>;
  submit(command: ReviewedCapabilitySubmit): Promise<RunReceipt>;
  get(id: string): Promise<ScopedRunSnapshot>;
  command(
    id: string,
    command:
      | ReviewDecision
      | RevisionCommand
      | CapabilityRevisionCommand
      | ReconcileCommand
      | CancelCommand,
  ): Promise<CommandReceipt>;
  commandResult(id: string, commandId: string): Promise<CommandResult>;
  events(id: string, options?: EventsOptions): Promise<Response>;
}
interface TransportOptions {
  entry?: RunEntry;
  fetch?: typeof globalThis.fetch;
}
export interface FixtureClientOptions extends TransportOptions {
  identity?: string;
  bearerToken?: never;
  trustedHttpsOrigin?: never;
}
export interface ScopedClientOptions extends TransportOptions {
  bearerToken: string;
  identity?: never;
  /** Exact canonical HTTPS origin chosen by trusted application configuration. */
  trustedHttpsOrigin?: string;
}
export function runClient(base: string, options: ScopedClientOptions): ScopedRunClient;
export function runClient(base?: string, options?: FixtureClientOptions): FixtureRunClient;
