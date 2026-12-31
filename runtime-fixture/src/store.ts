import {
  reviewedDestinationBinding,
  type ReviewedCapabilityRegistry,
} from './reviewed-capabilities';
import { checkEvidenceCitations, checkEvidenceContext, type EvidenceContext } from './evidence';
import {
  checkModuleResult,
  moduleBinding,
  plannedModelUnitsSchema,
  type ModuleResult,
} from './report-modules';
import { randomUUID, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';
import type { DatabaseAccess } from './database-boundary';
import { z } from 'zod';
import {
  BoundaryError,
  boundReceipt,
  isCapabilityInput,
  makeCapabilityInput,
  capabilityProposalInput,
  capabilityEvidenceBinding,
  type CapabilityRunInput,
  capabilityCommand,
  validateReviewedInput,
  validateCapabilityContinuity,
  capabilityWorkflowReference,
  type CapabilityWorkflowReference,
  type CapabilityCommand,
  type CapabilityWorkflowInput,
  digest,
  makeInput,
  reviewedEffectOutcome,
  reviewedReconciliationResult,
  requireRole,
  type CancelCommand,
  type EffectOutcome,
  type ReviewedEffectOutcome,
  type Principal,
  type ReconcileCommand,
  type ReviewedReconciliationResult,
  type ReviewCommand,
  type ReviewedRevision,
  type RunCommand,
  type RunState,
  type WorkflowInput,
  type ReviewedWorkflowInput,
} from './contracts';
import {
  makeReportInput,
  reportCommand,
  reportInput,
  retiredReportInput,
  type RetiredReportInput,
  validateReport,
  type ReportCommand,
  type ReportInput,
  type ReportResult,
} from './document-report';

interface RunRow {
  id: string;
  tenant_id: Principal['tenantId'];
  execution_kind: 'reviewed-effect';
  input: WorkflowInput | CapabilityRunInput;
  request_id: string;
  request_hash: string;
  current_digest: string;
  status: RunState;
  principal: Principal;
  result: ReviewedEffectOutcome | null;
}
interface ReportRow {
  id: string;
  tenant_id: Principal['tenantId'];
  execution_kind: 'document-report';
  request_id: string;
  request_hash: string;
  input: ReportInput;
  current_digest: string;
  status: 'admitted' | 'processing' | 'succeeded' | 'expired' | 'cancelled' | 'failed';
  principal: Principal;
  result: ReportResult | ModuleResult | null;
  report_epoch: number;
}
type RetiredReportRow = Omit<ReportRow, 'input' | 'status' | 'result'> & {
  input: RetiredReportInput;
  status: RetiredReportInput['terminalStatus'];
  result: null;
};
export function isRetiredReport(row: ExecutionRow): row is RetiredReportRow {
  return row.execution_kind === 'document-report' && row.input.kind === 'report-content-retired';
}
type ExecutionRow = RunRow | ReportRow | RetiredReportRow;
interface EffectRow {
  status: 'pending' | 'dispatching' | 'succeeded' | 'unknown_external_result' | 'superseded';
  epoch: number;
  result: ReviewedEffectOutcome | null;
}
export type OutboxKind = 'start' | 'review' | 'revise' | 'operator-action' | 'reconcile' | 'cancel';
export interface OutboxItem {
  id: string;
  kind: OutboxKind;
  reference_id: string;
  attempts: number;
}
export interface ApprovedRecoveryItem {
  id: string;
  tenant_id: Principal['tenantId'];
  current_digest: string;
  attempt: number;
}
export type ClosedWorkflowStatus =
  'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TERMINATED' | 'TIMED_OUT';
export type RecoveryReason =
  'workflow_running' | 'workflow_unconfirmed' | 'workflow_not_found' | 'workflow_binding_mismatch';
export type DeliveryOutcome = { status: 'applied' | 'rejected'; reason?: string };
export type StoreProfile = 'fixture' | 'scoped';
interface ReconciliationRow {
  id: string;
  run_id: string;
  tenant_id: Principal['tenantId'];
  command: ReconcileCommand;
  principal: Principal;
  result: ReviewedReconciliationResult | null;
  expires_at: Date;
}
interface CancellationRow {
  id: string;
  run_id: string;
  tenant_id: Principal['tenantId'];
  command: CancelCommand;
  principal: Principal;
  expires_at: Date;
}
export const scopedRunLimits = Object.freeze({ outstanding: 64, hourly: 120 });
const admissionLimitsName = 'admission-limits-v1';
// Existing qualified defaults are the ceiling. Provisioning may tighten either
// bound; larger deployments require a separately qualified policy revision.
const scopedAdmissionLimits = z.strictObject({
  outstanding: z.number().int().min(1).max(scopedRunLimits.outstanding),
  hourly: z.number().int().min(1).max(scopedRunLimits.hourly),
});
export type ScopedAdmissionLimits = Readonly<z.infer<typeof scopedAdmissionLimits>>;
function readAdmissionLimits(raw: string | null): ScopedAdmissionLimits {
  if (raw === null) return scopedRunLimits;
  try {
    const limits = scopedAdmissionLimits.parse(JSON.parse(raw));
    if (JSON.stringify(limits) !== raw) throw new Error('noncanonical_admission_limits');
    return limits;
  } catch {
    throw new Error('runtime_admission_limits_invalid');
  }
}

// Manual receipt checks are a separate resource lane. The default follows the
// existing per-tenant hourly run ceiling, and applies only to new commands.
export const scopedReconciliationLimits = Object.freeze({ hourly: scopedRunLimits.hourly });
const reconciliationLimitsName = 'reconciliation-limits-v1';
const reconciliationLimits = z.strictObject({
  hourly: z.number().int().min(1).max(scopedReconciliationLimits.hourly),
});
export type ScopedReconciliationLimits = Readonly<z.infer<typeof reconciliationLimits>>;
function readReconciliationLimits(raw: string | null): ScopedReconciliationLimits {
  if (raw === null) return scopedReconciliationLimits;
  try {
    const limits = reconciliationLimits.parse(JSON.parse(raw));
    if (JSON.stringify(limits) !== raw) throw new Error('noncanonical_reconciliation_limits');
    return limits;
  } catch {
    throw new Error('runtime_reconciliation_limits_invalid');
  }
}

const modelReservationBudgetName = 'model-reservation-budget-v1';
const modelReservationBudget = z.strictObject({ hourlyUnits: plannedModelUnitsSchema });
export type ModelReservationBudget = Readonly<z.infer<typeof modelReservationBudget>>;
function readModelReservationBudget(raw: string | null): ModelReservationBudget | undefined {
  if (raw === null) return undefined;
  try {
    const budget = modelReservationBudget.parse(JSON.parse(raw));
    if (JSON.stringify(budget) !== raw) throw new Error('noncanonical_model_budget');
    return budget;
  } catch {
    throw new Error('runtime_model_budget_invalid');
  }
}
/** Explicit owner-bound installation policy. Existing deployments without
 * a marker retain their qualified fixture/maintenance behavior. */
export const scopedProductionPolicyName = 'production-policy-v1';
export const reportRetirementJournalBindingName = 'report-retirement-journal-v1';
export const scopedReportRetentionMaxMs = 3650 * 24 * 60 * 60 * 1000;
const productionPolicySchema = z.strictObject({
  version: z.literal(1),
  admission: scopedAdmissionLimits,
  reconciliation: reconciliationLimits,
  model: modelReservationBudget,
  retention: z.strictObject({
    journalId: z.string().uuid().length(36),
    scope: z
      .string()
      .length(64)
      .regex(/^[a-f0-9]{64}$/),
    retentionMs: z.number().int().positive().max(scopedReportRetentionMaxMs),
  }),
});
export interface ScopedProductionPolicy {
  readonly version: 1;
  readonly admission: ScopedAdmissionLimits;
  readonly reconciliation: ScopedReconciliationLimits;
  readonly model: ModelReservationBudget;
  readonly retention: Readonly<{ journalId: string; scope: string; retentionMs: number }>;
}
function plainPolicyRecord(value: unknown): value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    return false;
  return Reflect.ownKeys(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && descriptor?.enumerable && 'value' in descriptor;
  });
}
export function checkedScopedProductionPolicy(value: unknown): ScopedProductionPolicy {
  try {
    if (
      !plainPolicyRecord(value) ||
      !['admission', 'reconciliation', 'model', 'retention'].every((key) =>
        plainPolicyRecord(value[key]),
      )
    )
      throw new Error();
    const parsed = productionPolicySchema.parse(value);
    return Object.freeze({
      version: parsed.version,
      admission: Object.freeze(parsed.admission),
      reconciliation: Object.freeze(parsed.reconciliation),
      model: Object.freeze(parsed.model),
      retention: Object.freeze(parsed.retention),
    });
  } catch {
    throw new Error('runtime_production_policy_invalid');
  }
}
export function readScopedProductionPolicy(raw: string | null): ScopedProductionPolicy | undefined {
  if (raw === null) return undefined;
  try {
    const policy = checkedScopedProductionPolicy(JSON.parse(raw));
    if (JSON.stringify(policy) !== raw) throw new Error();
    return policy;
  } catch {
    throw new Error('runtime_production_policy_invalid');
  }
}
export function retirementJournalScope(
  journalId: string,
  rows: readonly { name: string; value: string }[],
) {
  if (rows.length !== 2 || rows[0]?.name !== 'destination' || rows[1]?.name !== 'temporal')
    throw new Error('retirement_deployment_binding_required');
  return digest([reportRetirementJournalBindingName, journalId, rows]);
}
/** Verify every explicit prebinding, never substitute the legacy defaults.
 * With requireMarker, the complete policy and its subbindings are read in
 * the same SQL snapshot. This helper is also used by owner provisioning. */
export async function verifyScopedProductionPolicyBindings(
  db: DatabaseReader,
  policy: ScopedProductionPolicy,
  requireMarker = false,
  lockPrebindings = false,
) {
  const { rows } = await db.query<{ name: string; value: string }>(
    'SELECT name,value FROM public.isnt_runtime_bindings WHERE name=ANY($1) ORDER BY name' +
      (lockPrebindings ? ' FOR SHARE' : ''),
    [
      [
        admissionLimitsName,
        reconciliationLimitsName,
        modelReservationBudgetName,
        reportRetirementJournalBindingName,
        scopedProductionPolicyName,
        'destination',
        'temporal',
      ],
    ],
  );
  const values = new Map(rows.map((row) => [row.name, row.value]));
  const { journalId, scope } = policy.retention;
  const deployment = rows.filter((row) => row.name === 'destination' || row.name === 'temporal');
  if (
    values.get(admissionLimitsName) !== JSON.stringify(policy.admission) ||
    values.get(reconciliationLimitsName) !== JSON.stringify(policy.reconciliation) ||
    values.get(modelReservationBudgetName) !== JSON.stringify(policy.model) ||
    values.get(reportRetirementJournalBindingName) !== JSON.stringify({ journalId, scope }) ||
    deployment.length !== 2 ||
    retirementJournalScope(journalId, deployment) !== scope ||
    (requireMarker && values.get(scopedProductionPolicyName) !== JSON.stringify(policy))
  )
    throw new Error('runtime_production_policy_binding_mismatch');
  await checkModelReservationColumn(db);
}
async function checkModelReservationColumn(db: DatabaseReader) {
  const found = await db.query(`SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid='public.runtime_events'::regclass AND NOT a.attisdropped AND
      ((a.attname='planned_model_units' AND a.atttypid='pg_catalog.int8'::regtype AND NOT a.attnotnull AND NOT a.atthasdef)
      OR (a.attname='occurred_at' AND a.atttypid='pg_catalog.timestamptz'::regtype))`);
  if (found.rowCount !== 2) throw new Error('runtime_model_budget_schema_required');
}

/** Explicit trusted-host transport; credentials remain in the separate URL. */
export interface ScopedPostgresTransport {
  host: string;
  port: number;
  database: string;
  ca?: string | Uint8Array;
}
const invalidDatabaseNameCharacter = /[^a-zA-Z0-9_-]/;

export function checkedScopedPostgresTransport(
  transport: ScopedPostgresTransport,
): Readonly<Omit<ScopedPostgresTransport, 'ca'> & { ca?: string }> {
  try {
    if (
      !transport ||
      typeof transport !== 'object' ||
      Array.isArray(transport) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(transport))
    )
      throw new Error();
    const keys = Reflect.ownKeys(transport);
    const fields = Object.getOwnPropertyDescriptors(transport);
    if (
      keys.some(
        (key) =>
          typeof key !== 'string' ||
          !['host', 'port', 'database', 'ca'].includes(key) ||
          !fields[key]?.enumerable ||
          !('value' in fields[key]!),
      ) ||
      !['host', 'port', 'database'].every((key) => Object.hasOwn(fields, key)) ||
      (Object.hasOwn(fields, 'ca') && fields.ca?.value === undefined)
    )
      throw new Error();
    const host = fields.host?.value,
      port = fields.port?.value,
      database = fields.database?.value;
    if (
      typeof host !== 'string' ||
      host.length > 253 ||
      /[^a-z0-9.-]/.test(host) ||
      isIP(host) ||
      !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^[a-z]/.test(host.split('.').at(-1)!) ||
      typeof port !== 'number' ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof database !== 'string' ||
      !database.length ||
      database.length > 63 ||
      invalidDatabaseNameCharacter.test(database)
    )
      throw new Error();
    const inputCa = fields.ca?.value;
    if (inputCa === undefined) return Object.freeze({ host, port, database });
    if (
      typeof inputCa !== 'string' &&
      (!(inputCa instanceof Uint8Array) || !ArrayBuffer.isView(inputCa))
    )
      throw new Error();
    const size =
      typeof inputCa === 'string'
        ? Buffer.byteLength(inputCa, 'utf8')
        : Reflect.get(Uint8Array.prototype, 'byteLength', inputCa);
    if (!size || size > 128 * 1024) throw new Error();
    const bytes = new Uint8Array(size);
    if (typeof inputCa === 'string') bytes.set(Buffer.from(inputCa, 'utf8'));
    else {
      bytes.set(inputCa);
      if (Reflect.get(Uint8Array.prototype, 'byteLength', inputCa) !== size) throw new Error();
    }
    const pem = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const pattern =
      /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
    const certificates = pem.match(pattern) ?? [];
    if (!certificates.length || certificates.length > 32 || pem.replace(pattern, '').trim())
      throw new Error();
    const ca = certificates
      .map((value) => {
        const certificate = new X509Certificate(value);
        if (!certificate.ca) throw new Error();
        return certificate.toString();
      })
      .join('');
    return Object.freeze({ host, port, database, ca });
  } catch {
    throw new Error('scoped_postgres_transport_invalid');
  }
}

function databaseOptions(
  url: string,
  profile: StoreProfile,
  transport?: ScopedPostgresTransport,
): PoolConfig {
  if (transport !== undefined && profile !== 'scoped')
    throw new Error('scoped_postgres_transport_invalid');
  const target = transport === undefined ? undefined : checkedScopedPostgresTransport(transport);
  try {
    const parsed = new URL(url);
    const user = decodeURIComponent(parsed.username),
      password = decodeURIComponent(parsed.password),
      port = Number(parsed.port);
    const scoped = profile === 'scoped';
    const options = parsed.searchParams.get('options');
    const fixtureSchemaOptions =
      !scoped &&
      parsed.searchParams.size === 1 &&
      options &&
      /^-csearch_path=[a-zA-Z_][a-zA-Z0-9_]*$/.test(options);
    if (
      !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      (target
        ? parsed.hostname !== target.host ||
          port !== target.port ||
          parsed.pathname !== '/' + target.database
        : scoped
          ? !['127.0.0.1', '[::1]'].includes(parsed.hostname)
          : !parsed.hostname) ||
      !parsed.port ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !user ||
      !password ||
      /[\u0000-\u001f\u007f]/.test(user + password) ||
      !/^\/[a-zA-Z0-9_-]+$/.test(parsed.pathname) ||
      (parsed.search && !fixtureSchemaOptions) ||
      parsed.hash ||
      process.env.PGREPLICATION ||
      process.env.PGBINARY
    )
      throw new Error();
    return {
      host: parsed.hostname === '[::1]' ? '::1' : parsed.hostname,
      port,
      user,
      password,
      database: parsed.pathname.slice(1),
      ssl: target
        ? { rejectUnauthorized: true, ...(target.ca === undefined ? {} : { ca: target.ca }) }
        : false,
      client_encoding: 'UTF8',
      options: fixtureSchemaOptions ? options : '-csearch_path=public',
      application_name: scoped ? 'isnt-scoped-runtime' : 'isnt-fixture-runtime',
    };
  } catch {
    throw new Error(
      profile === 'scoped' ? 'scoped_database_url_required' : 'runtime_database_url_required',
    );
  }
}
export function scopedDatabaseOptions(
  url: string,
  transport?: ScopedPostgresTransport,
): PoolConfig {
  return databaseOptions(url, 'scoped', transport);
}

const roleDenialKey = (operationId: string) => 'effect/role-revoked/' + operationId;
const roleDenialType = 'effect_role_revoked';

type DatabaseReader = {
  query<T extends QueryResultRow = any>(
    sql: string,
    params?: unknown[],
  ): Promise<import('pg').QueryResult<T>>;
};
export class Store {
  readonly db: DatabaseReader;
  readonly pool: Pool;
  private readonly connectedClients = new Set<PoolClient>();
  private closing?: Promise<void>;
  private capabilityRegistry?: ReviewedCapabilityRegistry;
  registerReviewedCapabilities(registry: ReviewedCapabilityRegistry) {
    if (
      this.profile !== 'scoped' ||
      (this.capabilityRegistry && this.capabilityRegistry !== registry)
    )
      throw new Error('reviewed_registry_invalid');
    this.capabilityRegistry = registry;
  }
  private registry() {
    if (!this.capabilityRegistry) throw new BoundaryError(403, 'reviewed_capability_denied');
    return this.capabilityRegistry;
  }
  private async capabilityBinding(
    c: DatabaseReader,
    input: CapabilityWorkflowInput,
    authorize: boolean,
    context: EvidenceContext | undefined,
  ) {
    const descriptor = this.registry().validate(input.tenantId, input.effect, authorize);
    this.registry().validateCitationContext(input.effect, context);
    const destination = (
      await c.query("SELECT value FROM public.isnt_runtime_bindings WHERE name='destination'")
    ).rows[0]?.value;
    if (
      typeof destination !== 'string' ||
      reviewedDestinationBinding(destination) !== input.effect.destinationBindingDigest ||
      descriptor.manifest.destinationBindingDigest !== input.effect.destinationBindingDigest
    )
      throw new Error('reviewed_destination_mismatch');
  }
  async verifyCapability(input: CapabilityWorkflowInput, authorize: boolean) {
    const run = await this.getReviewed(input.runId, input.tenantId);
    this.validateProposalForRun(run, input, true);
    await this.capabilityBinding(this.db, input, authorize, this.checkedCapabilityRun(run));
  }
  validateReviewedReceipt(input: ReviewedWorkflowInput, value: unknown) {
    return isCapabilityInput(input)
      ? this.registry().receipt(input, value)
      : boundReceipt(input, value);
  }

  constructor(
    url: string,
    readonly profile: StoreProfile = 'fixture',
    readonly access?: DatabaseAccess,
    transport?: ScopedPostgresTransport,
  ) {
    if (access && profile !== 'scoped') throw new Error('scoped_profile_required');
    const connection = databaseOptions(url, profile, transport);
    this.pool = new Pool({
      ...connection,
      max: 6,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
    });
    // Idle clients can lose their server connection between requests. The
    // pool removes them, and reports the loss here, separately from query errors.
    // Never include driver error/client objects, which may contain credentials.
    this.pool.on('error', () =>
      console.error(JSON.stringify({ event: 'database_idle_client_error' })),
    );
    this.pool.on('connect', (client) => this.connectedClients.add(client));
    this.pool.on('remove', (client) => this.connectedClients.delete(client));
    this.db =
      access?.kind === 'tenant'
        ? {
            query: <T extends QueryResultRow>(sql: string, params?: unknown[]) =>
              this.tx((c) => c.query<T>(sql, params)),
          }
        : this.pool;
  }
  async assertNoProductionPolicy() {
    const table = (
      await this.db.query<{ relation: string | null }>(
        "SELECT to_regclass('public.isnt_runtime_bindings') AS relation",
      )
    ).rows[0]?.relation;
    if (table) {
      const marker = await this.db.query(
        'SELECT 1 FROM public.isnt_runtime_bindings WHERE name=$1',
        [scopedProductionPolicyName],
      );
      if (marker.rowCount) throw new Error('runtime_production_policy_required');
    }
  }
  async checkReady(
    expected?: { address: string; namespace: string },
    deployment?: { policy?: ScopedProductionPolicy },
  ) {
    const policy =
      deployment?.policy === undefined
        ? undefined
        : checkedScopedProductionPolicy(deployment.policy);
    if (policy && this.profile !== 'scoped')
      throw new Error('runtime_production_policy_requires_scoped');
    await this.db.query('SELECT 1');
    if (this.profile !== 'scoped') {
      if (deployment !== undefined) await this.assertNoProductionPolicy();
      return;
    }
    const scope = await this.db.query<{
      profile: string;
      schema: string;
      limits: string | null;
      model_budget: string | null;
      reconciliation_limits: string | null;
      production_policy: string | null;
    }>(
      `SELECT profile,current_schema() AS schema,
      (SELECT value FROM public.isnt_runtime_bindings WHERE name=$1) AS limits,
      (SELECT value FROM public.isnt_runtime_bindings WHERE name=$2) AS model_budget,
      (SELECT value FROM public.isnt_runtime_bindings WHERE name=$3) AS reconciliation_limits,
      (SELECT value FROM public.isnt_runtime_bindings WHERE name=$4) AS production_policy
      FROM public.isnt_runtime_scope`,
      [
        admissionLimitsName,
        modelReservationBudgetName,
        reconciliationLimitsName,
        scopedProductionPolicyName,
      ],
    );
    const marker = scope.rows[0];
    if (
      scope.rowCount !== 1 ||
      !marker ||
      marker.profile !== 'scoped-v1' ||
      marker.schema !== 'public'
    )
      throw new Error('runtime_database_profile_mismatch');
    if (deployment !== undefined) {
      if (!policy && (marker.production_policy ?? null) !== null)
        throw new Error('runtime_production_policy_required');
      if (policy) {
        const stored = readScopedProductionPolicy(marker.production_policy ?? null);
        if (!stored || JSON.stringify(stored) !== JSON.stringify(policy))
          throw new Error('runtime_production_policy_binding_mismatch');
        await verifyScopedProductionPolicyBindings(this.db, policy, true);
      }
    }
    readAdmissionLimits(marker.limits);
    readReconciliationLimits(marker.reconciliation_limits);
    if (readModelReservationBudget(marker.model_budget)) await checkModelReservationColumn(this.db);
    if (expected) {
      const binding = await this.db.query(
        "SELECT value FROM public.isnt_runtime_bindings WHERE name='temporal'",
      );
      if (binding.rows[0]?.value !== JSON.stringify([expected.address, expected.namespace]))
        throw new Error('runtime_executor_binding_mismatch');
    }
  }
  async init() {
    await this.tx(async (c) => {
      // Serialize first use across both entry points before creating any runtime tables.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended('isnt-runtime-profile-v1',0))");
      const marker = (await c.query("SELECT to_regclass('public.isnt_runtime_scope') AS name"))
        .rows[0].name;
      if (marker) {
        if (this.profile !== 'scoped') throw new Error('runtime_database_profile_mismatch');
        const binding = await c.query('SELECT profile FROM public.isnt_runtime_scope');
        if (binding.rowCount !== 1 || binding.rows[0].profile !== 'scoped-v1')
          throw new Error('runtime_database_profile_mismatch');
      } else if (this.profile === 'scoped') {
        const occupied =
          await c.query(`SELECT 1 FROM pg_class r JOIN pg_namespace n ON n.oid=r.relnamespace
          WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' LIMIT 1`);
        if (occupied.rowCount) throw new Error('runtime_database_profile_mismatch');
        await c.query(
          "CREATE TABLE public.isnt_runtime_scope(profile text PRIMARY KEY CHECK(profile='scoped-v1'))",
        );
        await c.query("INSERT INTO public.isnt_runtime_scope VALUES('scoped-v1')");
      }
      if (this.profile === 'scoped')
        await c.query(
          'CREATE TABLE IF NOT EXISTS public.isnt_runtime_bindings(name text PRIMARY KEY, value text NOT NULL)',
        );
      if (this.profile === 'scoped')
        await c.query(`
        CREATE TABLE IF NOT EXISTS public.runtime_role_revocations(
          tenant_id text NOT NULL, actor_id text NOT NULL, role text NOT NULL,
          revoked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY(tenant_id,actor_id,role))`);
      await c.query(`
    CREATE TABLE IF NOT EXISTS runtime_runs(id uuid PRIMARY KEY,tenant_id text NOT NULL,request_id uuid NOT NULL,input jsonb NOT NULL,request_hash text NOT NULL,principal jsonb NOT NULL,status text NOT NULL,result jsonb,UNIQUE(tenant_id,request_id));
    CREATE TABLE IF NOT EXISTS runtime_effects(operation_id uuid PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),tenant_id text NOT NULL,status text NOT NULL DEFAULT 'pending',epoch integer NOT NULL DEFAULT 0,result jsonb);
    CREATE TABLE IF NOT EXISTS runtime_decisions(id uuid PRIMARY KEY,run_id uuid NOT NULL UNIQUE REFERENCES runtime_runs(id),tenant_id text NOT NULL,request_id uuid NOT NULL,command jsonb NOT NULL,principal jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS runtime_outbox(id text PRIMARY KEY,kind text NOT NULL,reference_id uuid NOT NULL,dispatched boolean NOT NULL DEFAULT false);
    ALTER TABLE runtime_outbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
    ALTER TABLE runtime_outbox ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp();
    ALTER TABLE runtime_outbox ADD COLUMN IF NOT EXISTS delivery_status text NOT NULL DEFAULT 'pending';
    ALTER TABLE runtime_outbox ADD COLUMN IF NOT EXISTS delivery_reason text;
    ALTER TABLE runtime_outbox ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
    ALTER TABLE runtime_outbox ADD COLUMN IF NOT EXISTS start_attempted boolean;
    UPDATE runtime_outbox SET start_attempted=(kind='start' AND (attempts>0 OR dispatched)) WHERE start_attempted IS NULL;
    ALTER TABLE runtime_outbox ALTER COLUMN start_attempted SET DEFAULT false;
    ALTER TABLE runtime_outbox ALTER COLUMN start_attempted SET NOT NULL;
    CREATE INDEX IF NOT EXISTS runtime_outbox_due ON runtime_outbox(next_attempt_at,id) WHERE NOT dispatched;
    CREATE TABLE IF NOT EXISTS runtime_events(id bigserial PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),source_key text NOT NULL,type text NOT NULL,UNIQUE(run_id,source_key));
    ALTER TABLE runtime_events ADD COLUMN IF NOT EXISTS occurred_at timestamptz;
    ALTER TABLE runtime_events ALTER COLUMN occurred_at SET DEFAULT clock_timestamp();
    CREATE TABLE IF NOT EXISTS runtime_audit(id bigserial PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),source_key text NOT NULL,principal jsonb NOT NULL,action text NOT NULL,UNIQUE(run_id,source_key));
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS current_digest text;
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS execution_kind text NOT NULL DEFAULT 'reviewed-effect';
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS report_epoch integer NOT NULL DEFAULT 0;
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS admitted_at timestamptz;
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS recovery_attempt integer NOT NULL DEFAULT 0;
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS recovery_due timestamptz NOT NULL DEFAULT clock_timestamp();
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS recovery_state text NOT NULL DEFAULT 'pending';
    ALTER TABLE runtime_runs ADD COLUMN IF NOT EXISTS recovery_reason text;
    CREATE INDEX IF NOT EXISTS runtime_approved_recovery_due ON runtime_runs(recovery_due,id) WHERE status='approved';
    UPDATE runtime_runs SET admitted_at=CASE WHEN input->>'expiresAt' ~ '^[0-9]{1,13}$'
      THEN LEAST(clock_timestamp(),to_timestamp((input->>'expiresAt')::double precision/1000)-interval '10 minutes')
      ELSE clock_timestamp() END WHERE admitted_at IS NULL;
    ALTER TABLE runtime_runs ALTER COLUMN admitted_at SET DEFAULT clock_timestamp();
    ALTER TABLE runtime_runs ALTER COLUMN admitted_at SET NOT NULL;
    CREATE INDEX IF NOT EXISTS runtime_runs_tenant_admitted ON runtime_runs(tenant_id,admitted_at);
    UPDATE runtime_runs SET current_digest=input->>'proposalDigest' WHERE current_digest IS NULL AND execution_kind='reviewed-effect';
    CREATE TABLE IF NOT EXISTS runtime_proposals(run_id uuid NOT NULL REFERENCES runtime_runs(id),digest text NOT NULL,revision integer NOT NULL,input jsonb NOT NULL,PRIMARY KEY(run_id,digest));
    INSERT INTO runtime_proposals SELECT id,input->>'proposalDigest',1,input-'evidenceContext' FROM runtime_runs WHERE execution_kind='reviewed-effect' ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS runtime_revisions(id uuid PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),tenant_id text NOT NULL,request_id uuid NOT NULL,command jsonb NOT NULL,principal jsonb NOT NULL,input jsonb NOT NULL,UNIQUE(run_id,request_id));
    UPDATE runtime_outbox o SET delivery_status='rejected',delivery_reason='expired'
      FROM runtime_decisions d JOIN runtime_events e ON e.run_id=d.run_id AND e.source_key='decision/'||d.id::text
      WHERE o.kind='review' AND o.reference_id=d.id AND o.dispatched AND o.delivery_status='pending' AND e.type='expired';
    UPDATE runtime_outbox SET delivery_status='applied' WHERE dispatched AND delivery_status='pending' AND kind<>'operator-action';
  `);
      if (this.profile === 'scoped') {
        await c.query(
          `ALTER TABLE public.runtime_events ADD COLUMN IF NOT EXISTS planned_model_units bigint CHECK (planned_model_units IS NULL OR (source_key='module/model' AND type='module_model_reserved' AND planned_model_units BETWEEN 1 AND 9007199254740991))`,
        );
        await c.query(`CREATE TABLE IF NOT EXISTS runtime_reconciliations(
        id uuid PRIMARY KEY,run_id uuid NOT NULL REFERENCES runtime_runs(id),tenant_id text NOT NULL,
        request_id uuid NOT NULL,command jsonb NOT NULL,principal jsonb NOT NULL,result jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '2 minutes',UNIQUE(run_id,request_id));
        CREATE INDEX IF NOT EXISTS runtime_reconciliations_run ON runtime_reconciliations(run_id,created_at,id);
        CREATE INDEX IF NOT EXISTS runtime_reconciliations_tenant_created ON runtime_reconciliations(tenant_id,created_at);
        CREATE TABLE IF NOT EXISTS runtime_cancellations(id uuid PRIMARY KEY,run_id uuid NOT NULL UNIQUE REFERENCES runtime_runs(id),tenant_id text NOT NULL,
          command jsonb NOT NULL,principal jsonb NOT NULL,expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '2 minutes');`);
      }
    });
  }
  // The host can withdraw an existing role. This interface cannot issue grants.
  // Shared claim locks and the exclusive revocation lock order concurrent commits.
  private roleKey(p: Principal) {
    return JSON.stringify(['scoped-role', p.tenantId, p.actorId, p.role]);
  }
  async revokeRole(p: Principal) {
    if (this.profile !== 'scoped') throw new Error('scoped_profile_required');
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [this.roleKey(p)]);
      const result = await c.query(
        `INSERT INTO public.runtime_role_revocations(tenant_id,actor_id,role)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [p.tenantId, p.actorId, p.role],
      );
      return result.rowCount === 1;
    });
  }
  async requireActiveRole(p: Principal, c?: PoolClient) {
    if (this.profile !== 'scoped') return;
    if (c)
      await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))', [
        this.roleKey(p),
      ]);
    const revoked = await (c ?? this.db).query(
      `SELECT 1 FROM public.runtime_role_revocations
      WHERE tenant_id=$1 AND actor_id=$2 AND role=$3`,
      [p.tenantId, p.actorId, p.role],
    );
    if (revoked.rowCount) throw new BoundaryError(403, 'role_revoked');
  }
  async bindExecutor(address: string, namespace: string, destination?: string) {
    if (this.profile !== 'scoped') return;
    await this.tx(async (c) => {
      const bindings = [['temporal', JSON.stringify([address, namespace])]];
      if (destination) bindings.push(['destination', destination]);
      for (const [name, value] of bindings) {
        await c.query(
          'INSERT INTO public.isnt_runtime_bindings VALUES($1,$2) ON CONFLICT DO NOTHING',
          [name, value],
        );
        const existing = await c.query(
          'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
          [name],
        );
        if (existing.rows[0]?.value !== value) throw new Error('runtime_executor_binding_mismatch');
      }
    });
  }
  /** Run as the trusted migration owner before opening admission traffic. */
  async bindAdmissionLimits(limits: ScopedAdmissionLimits) {
    if (this.profile !== 'scoped' || this.access)
      throw new Error('runtime_admission_limits_owner_required');
    const checked = scopedAdmissionLimits.safeParse(limits);
    if (!checked.success) throw new Error('runtime_admission_limits_invalid');
    const value = JSON.stringify(checked.data);
    await this.tx(async (c) => {
      await c.query(
        'INSERT INTO public.isnt_runtime_bindings VALUES($1,$2) ON CONFLICT DO NOTHING',
        [admissionLimitsName, value],
      );
      const existing = await c.query<{ value: string }>(
        'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
        [admissionLimitsName],
      );
      if (existing.rows[0]?.value !== value)
        throw new Error('runtime_admission_limits_binding_mismatch');
    });
  }
  /** Provision as the trusted migration owner before opening command admission. */
  async bindReconciliationLimits(limits: ScopedReconciliationLimits) {
    if (this.profile !== 'scoped' || this.access)
      throw new Error('runtime_reconciliation_limits_owner_required');
    const checked = reconciliationLimits.safeParse(limits);
    if (!checked.success) throw new Error('runtime_reconciliation_limits_invalid');
    const value = JSON.stringify(checked.data);
    await this.tx(async (c) => {
      await c.query(
        'INSERT INTO public.isnt_runtime_bindings VALUES($1,$2) ON CONFLICT DO NOTHING',
        [reconciliationLimitsName, value],
      );
      const existing = await c.query<{ value: string }>(
        'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
        [reconciliationLimitsName],
      );
      if (existing.rows[0]?.value !== value)
        throw new Error('runtime_reconciliation_limits_binding_mismatch');
    });
  }
  /** Provision only after the migration owner upgraded all model reservation writers. */
  async bindModelReservationBudget(budget: ModelReservationBudget) {
    if (this.profile !== 'scoped' || this.access)
      throw new Error('runtime_model_budget_owner_required');
    const checked = modelReservationBudget.safeParse(budget);
    if (!checked.success) throw new Error('runtime_model_budget_invalid');
    const value = JSON.stringify(checked.data);
    await this.tx(async (c) => {
      await checkModelReservationColumn(c);
      await c.query(
        'INSERT INTO public.isnt_runtime_bindings VALUES($1,$2) ON CONFLICT DO NOTHING',
        [modelReservationBudgetName, value],
      );
      const existing = await c.query<{ value: string }>(
        'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
        [modelReservationBudgetName],
      );
      if (existing.rows[0]?.value !== value)
        throw new Error('runtime_model_budget_binding_mismatch');
    });
  }
  async tx<T>(fn: (c: PoolClient) => Promise<T>, lockTimeoutMs?: number): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      if (this.access?.kind === 'tenant')
        await c.query("SELECT set_config('isnt.tenant',$1,true)", [this.access.tenantId]);
      if (lockTimeoutMs !== undefined)
        await c.query("SELECT set_config('lock_timeout',$1,true)", [`${lockTimeoutMs}ms`]);
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  async admit(
    principal: Principal,
    command: RunCommand,
    setup?: (c: PoolClient, input: WorkflowInput) => Promise<void>,
    checkAccess?: () => void,
    checkNewAdmission?: () => void,
  ) {
    return this.admitExecution(
      principal,
      command,
      'reviewed-effect',
      () => makeInput(principal, command),
      async (c, input) => {
        await c.query('INSERT INTO runtime_proposals VALUES($1,$2,1,$3)', [
          input.runId,
          input.proposalDigest,
          input,
        ]);
        await c.query(
          'INSERT INTO runtime_effects(operation_id,run_id,tenant_id) VALUES($1,$2,$3)',
          [input.operationId, input.runId, input.tenantId],
        );
        await setup?.(c, input);
      },
      checkAccess,
      checkNewAdmission,
    );
  }
  async admitCapability(
    principal: Principal,
    command: CapabilityCommand,
    setup: (c: PoolClient, input: CapabilityWorkflowInput) => Promise<void>,
    checkAccess?: () => void,
  ) {
    if (this.profile !== 'scoped') throw new BoundaryError(403, 'workflow_denied');
    command = capabilityCommand.parse(command);
    const descriptor = this.registry().validate(principal.tenantId, command, !command.evidence);
    return this.admitExecution(
      principal,
      command,
      'reviewed-effect',
      () =>
        makeCapabilityInput(
          principal,
          command,
          descriptor.manifest.destinationBindingDigest,
          command.evidence
            ? (binding) => this.registry().resolveContext(command, binding)
            : undefined,
        ),
      async (c, storedInput) => {
        const input = capabilityProposalInput(storedInput);
        await this.capabilityBinding(c, input, true, storedInput.evidenceContext);
        checkAccess?.();
        await c.query('INSERT INTO runtime_proposals VALUES($1,$2,1,$3)', [
          input.runId,
          input.proposalDigest,
          input,
        ]);
        await c.query(
          'INSERT INTO runtime_effects(operation_id,run_id,tenant_id) VALUES($1,$2,$3)',
          [input.operationId, input.runId, input.tenantId],
        );
        await setup(c, input);
        checkAccess?.();
      },
      checkAccess,
    );
  }
  async admitReport(
    principal: Principal,
    command: ReportCommand,
    setup: (c: PoolClient, input: ReportInput) => Promise<void>,
    checkAccess?: () => void,
    resolveContext?: (input: ReportInput) => EvidenceContext | undefined,
    checkNewAdmission?: () => void,
  ) {
    if (this.profile !== 'scoped') throw new BoundaryError(403, 'workflow_denied');
    command = reportCommand.parse(command);
    return this.admitExecution(
      principal,
      command,
      'document-report',
      () => {
        const input = makeReportInput(principal, command);
        const context = resolveContext?.(input);
        const checked = reportInput.parse({
          ...input,
          ...(context ? { evidenceContext: context } : {}),
        });
        checkEvidenceContext(checked, command.source.evidence, checked.evidenceContext);
        checkAccess?.();
        return checked;
      },
      setup,
      checkAccess,
      checkNewAdmission,
    );
  }
  private async admitExecution<T extends ReviewedWorkflowInput>(
    principal: Principal,
    command: RunCommand | CapabilityCommand,
    kind: 'reviewed-effect',
    make: () => T,
    setup: (c: PoolClient, input: T) => Promise<void>,
    checkAccess?: () => void,
    checkNewAdmission?: () => void,
  ): Promise<{ input: T; created: boolean }>;
  private async admitExecution(
    principal: Principal,
    command: ReportCommand,
    kind: 'document-report',
    make: () => ReportInput,
    setup: (c: PoolClient, input: ReportInput) => Promise<void>,
    checkAccess?: () => void,
    checkNewAdmission?: () => void,
  ): Promise<{ input: ReportInput | RetiredReportInput; created: boolean }>;
  private async admitExecution<T extends ReviewedWorkflowInput | ReportInput>(
    principal: Principal,
    command: RunCommand | ReportCommand | CapabilityCommand,
    kind: ExecutionRow['execution_kind'],
    make: () => T,
    setup: (c: PoolClient, input: T) => Promise<void>,
    checkAccess?: () => void,
    checkNewAdmission?: () => void,
  ) {
    requireRole(principal, 'runner');
    return this.tx(async (c) => {
      // Transaction-level lock only for admission; never held over a network call.
      if (this.profile === 'scoped')
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'scoped-admission/' + principal.tenantId,
        ]);
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        principal.tenantId + command.requestId,
      ]);
      const old = (
        await c.query<ExecutionRow & { request_hash: string }>(
          'SELECT * FROM runtime_runs WHERE tenant_id=$1 AND request_id=$2',
          [principal.tenantId, command.requestId],
        )
      ).rows[0];
      await this.requireActiveRole(principal, c);
      checkAccess?.();
      if (old) {
        if (
          old.execution_kind !== kind ||
          old.request_hash !== digest(command) ||
          (this.profile === 'scoped' && old.principal.actorId !== principal.actorId)
        ) {
          throw new BoundaryError(409, 'request_conflict');
        }
        if (old.execution_kind === 'document-report') {
          const report = this.checkedReportState(old);
          if (isRetiredReport(report)) return { input: report.input, created: false };
        } else this.checkedCapabilityRun(old);
        return { input: old.input as T, created: false };
      }
      // Authorized exact retries above keep their original receipt across policy changes.
      checkNewAdmission?.();
      if (this.profile === 'scoped') {
        const {
          rows: [counts],
        } = await c.query<{ outstanding: number; hourly: number; limits: string | null }>(
          `SELECT (SELECT value FROM public.isnt_runtime_bindings WHERE name=$2) AS limits,
          count(*) FILTER (WHERE status='approved' OR (status IN ('admitted','awaiting_review','processing') AND (input->>'expiresAt')::bigint>extract(epoch FROM clock_timestamp())*1000))::int AS outstanding,
          count(*) FILTER (WHERE admitted_at>clock_timestamp()-interval '1 hour')::int AS hourly FROM runtime_runs WHERE tenant_id=$1`,
          [principal.tenantId, admissionLimitsName],
        );
        const limits = readAdmissionLimits(counts!.limits);
        if (counts!.outstanding >= limits.outstanding || counts!.hourly >= limits.hourly)
          throw new BoundaryError(429, 'run_admission_limit');
        checkAccess?.();
      }
      const input = make();
      const inputDigest = 'proposalDigest' in input ? input.proposalDigest : input.sourceDigest;
      await c.query(
        'INSERT INTO runtime_runs(id,tenant_id,request_id,input,request_hash,principal,status,current_digest,execution_kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [
          input.runId,
          input.tenantId,
          command.requestId,
          input,
          digest(command),
          principal,
          'admitted',
          inputDigest,
          kind,
        ],
      );
      await setup(c, input);
      await c.query(
        'INSERT INTO runtime_outbox(id,kind,reference_id,dispatched) VALUES($1,$2,$3,false)',
        ['start/' + input.runId, 'start', input.runId],
      );
      await this.event(c, input.runId, 'admission', 'admitted');
      await this.audit(c, input.runId, 'admission', principal, 'admit');
      if (command.type === 'run.reviewed-capability' || command.type === 'run.document-report')
        checkAccess?.();
      return { input, created: true };
    });
  }
  private async event(c: PoolClient, id: string, key: string, type: string) {
    await c.query(
      'INSERT INTO runtime_events(run_id,source_key,type) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [id, key, type],
    );
  }
  private async audit(c: PoolClient, id: string, key: string, p: Principal, action: string) {
    await c.query(
      'INSERT INTO runtime_audit(run_id,source_key,principal,action) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [id, key, p, action],
    );
  }
  async get(
    id: string,
    tenant?: string,
  ): Promise<RunRow & { input: WorkflowInput; result: EffectOutcome | null }> {
    const row = await this.getReviewed(id, tenant);
    if (isCapabilityInput(row.input)) throw new BoundaryError(404, 'run_not_found');
    return row as RunRow & { input: WorkflowInput; result: EffectOutcome | null };
  }
  async getReviewed(id: string, tenant?: string): Promise<RunRow> {
    const row = await this.getExecution(id, tenant);
    if (row.execution_kind !== 'reviewed-effect') throw new BoundaryError(404, 'run_not_found');
    this.checkedCapabilityRun(row);
    return row;
  }
  async getExecution(id: string, tenant?: string): Promise<ExecutionRow> {
    const row = (
      await this.db.query<ExecutionRow>(
        'SELECT * FROM runtime_runs WHERE id=$1' + (tenant ? ' AND tenant_id=$2' : ''),
        tenant ? [id, tenant] : [id],
      )
    ).rows[0];
    if (!row) throw new BoundaryError(404, 'run_not_found');
    return row;
  }
  private checkedReportState(row: ExecutionRow): ReportRow | RetiredReportRow {
    if (!isRetiredReport(row)) return this.checkedReport(row);
    const input = retiredReportInput.parse(row.input);
    if (
      this.profile !== 'scoped' ||
      row.id !== input.runId ||
      row.tenant_id !== input.tenantId ||
      row.request_id !== input.requestId ||
      row.request_hash !== input.requestHash ||
      row.current_digest !== input.sourceDigest ||
      row.principal.role !== 'runner' ||
      row.principal.tenantId !== row.tenant_id ||
      row.principal.actorId !== input.owner ||
      row.status !== input.terminalStatus ||
      row.result !== null ||
      !Number.isInteger(row.report_epoch) ||
      row.report_epoch < 0
    )
      throw new Error('report_retirement_binding_invalid');
    return { ...row, input };
  }
  private checkedReport(row: ExecutionRow): ReportRow {
    if (this.profile !== 'scoped' || row.execution_kind !== 'document-report')
      throw new Error('report_definition_mismatch');
    if (isRetiredReport(row)) throw new BoundaryError(410, 'report_content_retired');
    const parsed = reportInput.safeParse(row.input);
    if (!parsed.success) throw new Error('report_binding_invalid');
    const input = parsed.data;
    checkEvidenceContext(input, input.command.source.evidence, input.evidenceContext);
    if (
      input.runId !== row.id ||
      input.tenantId !== row.tenant_id ||
      input.command.requestId !== row.request_id ||
      digest(input.command) !== row.request_hash ||
      input.sourceDigest !== row.current_digest ||
      digest(input.command.source) !== input.sourceDigest ||
      row.principal.role !== 'runner' ||
      row.principal.tenantId !== row.tenant_id
    )
      throw new Error('report_binding_invalid');
    if (
      !['admitted', 'processing', 'succeeded', 'expired', 'cancelled', 'failed'].includes(
        row.status,
      ) ||
      !Number.isInteger(row.report_epoch) ||
      row.report_epoch < 0 ||
      ['succeeded', 'failed'].includes(row.status) !== (row.result !== null)
    )
      throw new Error('report_state_invalid');
    if (row.result) {
      const checked = input.command.source.module
        ? checkModuleResult(input, row.result)
        : validateReport(input, row.result);
      if ((row.status === 'failed') !== (checked.status === 'module_refused'))
        throw new Error('report_state_invalid');
    }
    return { ...row, input };
  }
  async getReportState(id: string, tenant?: string) {
    return this.checkedReportState(await this.getExecution(id, tenant));
  }
  async getReport(id: string, tenant?: string) {
    const row = await this.getReportState(id, tenant);
    if (isRetiredReport(row)) throw new BoundaryError(410, 'report_content_retired');
    return row;
  }
  async canCancel(row: ExecutionRow, p: Principal, db: DatabaseReader = this.db) {
    if (
      this.profile !== 'scoped' ||
      p.role !== 'runner' ||
      isRetiredReport(row) ||
      p.actorId !== row.principal.actorId ||
      p.tenantId !== row.tenant_id ||
      Date.now() >= row.input.expiresAt
    )
      return false;
    if (row.execution_kind === 'document-report')
      return ['admitted', 'processing'].includes(row.status);
    if (!['admitted', 'awaiting_review'].includes(row.status)) return false;
    return !(await db.query('SELECT 1 FROM runtime_decisions WHERE run_id=$1', [row.id])).rowCount;
  }
  async cancel(id: string, p: Principal, command: CancelCommand, checkAccess?: () => void) {
    requireRole(p, 'runner');
    if (this.profile !== 'scoped') throw new BoundaryError(403, 'workflow_denied');
    return this.tx(async (c) => {
      const row = (
        await c.query<ExecutionRow>(
          'SELECT * FROM runtime_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [id, p.tenantId],
        )
      ).rows[0];
      await this.requireActiveRole(p, c);
      checkAccess?.();
      if (!row || row.principal.actorId !== p.actorId)
        throw new BoundaryError(404, 'run_not_found');
      if (isRetiredReport(row)) this.checkedReportState(row);
      const old = (
        await c.query<CancellationRow>('SELECT * FROM runtime_cancellations WHERE run_id=$1', [id])
      ).rows[0];
      checkAccess?.();
      if (old) {
        if (old.principal.actorId !== p.actorId || digest(old.command) !== digest(command))
          throw new BoundaryError(409, 'cancellation_conflict');
        return { id: old.id, created: false };
      }
      if (row.current_digest !== command.expectedDigest || !(await this.canCancel(row, p, c)))
        throw new BoundaryError(409, 'cancellation_not_current');
      if (
        row.execution_kind === 'reviewed-effect' &&
        (
          await c.query(
            "SELECT 1 FROM runtime_effects WHERE run_id=$1 AND status NOT IN ('pending','superseded')",
            [id],
          )
        ).rowCount
      )
        throw new BoundaryError(409, 'effect_already_started');
      checkAccess?.();
      const cancelId = randomUUID();
      await c.query(
        'INSERT INTO runtime_cancellations(id,run_id,tenant_id,command,principal) VALUES($1,$2,$3,$4,$5)',
        [cancelId, id, p.tenantId, command, p],
      );
      await c.query("UPDATE runtime_runs SET status='cancelled' WHERE id=$1", [id]);
      await c.query("INSERT INTO runtime_outbox(id,kind,reference_id) VALUES($1,'cancel',$2)", [
        'cancel/' + cancelId,
        cancelId,
      ]);
      await this.event(c, id, 'cancel/' + cancelId, 'cancelled');
      await this.audit(c, id, 'cancel/' + cancelId, p, 'cancel');
      return { id: cancelId, created: true };
    });
  }
  async cancellation(id: string) {
    const row = (
      await this.db.query<CancellationRow>('SELECT * FROM runtime_cancellations WHERE id=$1', [id])
    ).rows[0];
    if (!row) throw new BoundaryError(404, 'cancellation_not_found');
    return row;
  }
  async sweepExpired() {
    if (this.profile !== 'scoped') return;
    await this.tx(async (c) => {
      const { rows } = await c.query<ExecutionRow>(
        `SELECT * FROM runtime_runs WHERE status IN ('admitted','awaiting_review','processing')
        AND (input->>'expiresAt')::bigint<=$1 ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED`,
        [Date.now()],
      );
      for (const row of rows) {
        if (row.execution_kind === 'document-report') {
          await this.expireReport(c, this.checkedReport(row));
          continue;
        }
        await c.query("UPDATE runtime_runs SET status='expired' WHERE id=$1", [row.id]);
        await this.event(c, row.id, 'outbox/expiry', 'expired');
      }
    }, 250);
  }
  async claimApprovedRecovery(limit = 2): Promise<ApprovedRecoveryItem[]> {
    if (this.profile !== 'scoped') return [];
    return (
      await this.tx(
        (c) =>
          c.query<ApprovedRecoveryItem>(
            `WITH due AS (
      SELECT id FROM runtime_runs WHERE status='approved' AND execution_kind='reviewed-effect' AND recovery_due<=clock_timestamp()
      ORDER BY recovery_due,id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE runtime_runs r SET recovery_attempt=r.recovery_attempt+1,recovery_due=clock_timestamp()+interval '15 seconds',recovery_state='checking',recovery_reason=NULL
      FROM due WHERE r.id=due.id RETURNING r.id,r.tenant_id,r.current_digest,r.recovery_attempt AS attempt`,
            [limit],
          ),
        250,
      )
    ).rows;
  }
  async retryApprovedRecovery(item: ApprovedRecoveryItem, reason: RecoveryReason) {
    const delay = Math.min(30000, 2000 * 2 ** Math.min(item.attempt - 1, 4));
    await this.tx(
      (c) =>
        c.query(
          `UPDATE runtime_runs SET recovery_due=clock_timestamp()+$4*interval '1 millisecond',recovery_state=$5,recovery_reason=$6
      WHERE id=$1 AND current_digest=$2 AND recovery_attempt=$3 AND status='approved'`,
          [
            item.id,
            item.current_digest,
            item.attempt,
            delay,
            reason === 'workflow_running' ? 'running' : 'unconfirmed',
            reason,
          ],
        ),
      250,
    );
  }
  private async assertApproved(c: PoolClient, run: RunRow, input: ReviewedWorkflowInput) {
    const approved = await c.query<{ principal: Principal }>(
      `SELECT d.principal FROM runtime_decisions d JOIN runtime_events e ON e.run_id=d.run_id AND e.source_key='decision/'||d.id::text AND e.type='approved'
      WHERE d.run_id=$1 AND d.tenant_id=$2 AND d.command->>'proposalDigest'=$3 AND d.command->>'decision'='approve'
      AND d.principal->>'role'='reviewer' AND d.principal->>'tenantId'=$2 AND d.principal->>'actorId'<>$4`,
      [input.runId, input.tenantId, input.proposalDigest, run.principal.actorId],
    );
    if (!approved.rowCount) throw new Error('effect_not_authorized');
    return approved.rows[0]!.principal;
  }
  async recoverClosedApproval(item: ApprovedRecoveryItem, workflowStatus: ClosedWorkflowStatus) {
    if (
      this.profile !== 'scoped' ||
      !['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT'].includes(workflowStatus)
    )
      throw new Error('invalid_closed_workflow_evidence');
    return this.tx(async (c) => {
      const run = (
        await c.query<RunRow & { recovery_attempt: number }>(
          'SELECT * FROM runtime_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [item.id, item.tenant_id],
        )
      ).rows[0];
      if (
        !run ||
        run.status !== 'approved' ||
        run.current_digest !== item.current_digest ||
        run.recovery_attempt !== item.attempt
      )
        return false;
      const proposal = (
        await c.query<{ input: ReviewedWorkflowInput }>(
          'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [run.id, run.current_digest],
        )
      ).rows[0];
      if (!proposal) throw new Error('input_mismatch');
      const input = proposal.input;
      const { row: effect } = await this.effectBinding(c, input);
      await this.assertApproved(c, run, input);
      let status: RunState,
        result: ReviewedEffectOutcome | null = null;
      if (effect.result) {
        result = this.effectResult(input, effect.result);
        if (result.status !== effect.status) throw new Error('effect_state_conflict');
        status = result.status;
      } else if (effect.status === 'dispatching' && effect.epoch > 0) {
        result = { status: 'unknown_external_result' };
        status = result.status;
        await c.query('UPDATE runtime_effects SET status=$2,result=$3 WHERE operation_id=$1', [
          input.operationId,
          status,
          result,
        ]);
        await this.event(c, run.id, 'effect/result', status);
        await this.audit(c, run.id, 'effect/result', run.principal, status);
      } else if (effect.status === 'pending' && effect.epoch === 0) {
        status = Date.now() >= input.expiresAt ? 'expired' : 'failed';
      } else throw new Error('effect_state_conflict');
      await c.query(
        "UPDATE runtime_runs SET status=$2,result=$3,recovery_state='reconciled',recovery_reason=$4 WHERE id=$1",
        [run.id, status, result, workflowStatus],
      );
      await this.event(c, run.id, 'workflow/recovery', 'closed_workflow_reconciled');
      await this.audit(
        c,
        run.id,
        'workflow/recovery',
        run.principal,
        'workflow_closed_' + workflowStatus.toLowerCase(),
      );
      await this.event(c, run.id, 'terminal', status);
      return true;
    }, 250);
  }
  async recoveryStatus(id: string) {
    const row = (
      await this.db.query<{
        recovery_attempt: number;
        recovery_state: string;
        recovery_reason: string | null;
      }>('SELECT recovery_attempt,recovery_state,recovery_reason FROM runtime_runs WHERE id=$1', [
        id,
      ])
    ).rows[0];
    return (
      row && {
        attempts: row.recovery_attempt,
        status: row.recovery_state,
        ...(row.recovery_reason ? { reason: row.recovery_reason } : {}),
      }
    );
  }
  async markStartAttempt(item: OutboxItem) {
    if (item.kind !== 'start') throw new Error('invalid_start_attempt');
    return this.tx(async (c) => {
      const row = (
        await c.query<ExecutionRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [
          item.reference_id,
        ])
      ).rows[0];
      if (
        !row ||
        [
          'cancelled',
          'expired',
          'rejected',
          'failed',
          'succeeded',
          'unknown_external_result',
        ].includes(row.status)
      )
        return false;
      const marked = await c.query(
        'UPDATE runtime_outbox SET start_attempted=true WHERE id=$1 AND attempts=$2 AND NOT dispatched RETURNING id',
        [item.id, item.attempts],
      );
      return marked.rowCount === 1;
    }, 250);
  }
  private async reportLocked(c: PoolClient, id: string, sourceDigest: string) {
    const row = (
      await c.query<ExecutionRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [id])
    ).rows[0];
    if (!row) throw new Error('report_missing');
    const report = this.checkedReportState(row);
    if (report.current_digest !== sourceDigest) throw new Error('report_binding_invalid');
    return report;
  }
  private async hasModuleReservation(c: PoolClient, row: ReportRow) {
    if (row.status !== 'processing' || !row.input.command.source.module) return false;
    const prior = await c.query(
      `SELECT 1 FROM runtime_events
      WHERE run_id=$1 AND source_key IN ('module/model','module/read') LIMIT 1`,
      [row.id],
    );
    return Boolean(prior.rowCount);
  }
  private async expireReport(c: PoolClient, row: ReportRow) {
    // A deadline is not evidence that a reserved provider call never occurred.
    // Preserve possible external work even if the expiry sweep wins the run lock.
    if (await this.hasModuleReservation(c, row)) {
      await this.closeUncertainModule(c, row);
      return 'failed' as const;
    }
    await c.query("UPDATE runtime_runs SET status='expired' WHERE id=$1", [row.id]);
    await this.event(c, row.id, 'terminal', 'expired');
    await this.audit(c, row.id, 'terminal', row.principal, 'expired');
    return 'expired' as const;
  }
  private async closeUncertainModule(c: PoolClient, row: ReportRow) {
    const result: ModuleResult = {
      ...moduleBinding(row.input),
      status: 'module_refused',
      reason: 'invocation_uncertain',
    };
    await c.query("UPDATE runtime_runs SET status='failed',result=$2 WHERE id=$1", [
      row.id,
      result,
    ]);
    await this.event(c, row.id, 'terminal', result.reason);
    await this.audit(c, row.id, 'terminal', row.principal, result.reason);
  }
  async claimReport(id: string, sourceDigest: string) {
    return this.tx(async (c) => {
      const row = await this.reportLocked(c, id, sourceDigest);
      if (
        isRetiredReport(row) ||
        ['succeeded', 'expired', 'cancelled', 'failed'].includes(row.status)
      )
        return { terminal: true as const };
      // Reservation and claim serialize on the same run lock. Once any host
      // call may have escaped, never let another attempt choose a new branch.
      if (await this.hasModuleReservation(c, row)) {
        await this.closeUncertainModule(c, row);
        return { terminal: true as const };
      }
      if (Date.now() >= row.input.expiresAt) {
        await this.expireReport(c, row);
        return { terminal: true as const };
      }
      await this.requireActiveRole(row.principal, c);
      if (Date.now() >= row.input.expiresAt) {
        await this.expireReport(c, row);
        return { terminal: true as const };
      }
      const epoch = row.report_epoch + 1;
      await c.query("UPDATE runtime_runs SET status='processing',report_epoch=$2 WHERE id=$1", [
        id,
        epoch,
      ]);
      await this.event(c, id, 'report/start', 'report_started');
      return { terminal: false as const, input: row.input, epoch };
    });
  }
  // Commit a one-shot capability reservation before leaving PostgreSQL. A
  // retry observes the durable marker even if the first response was lost.
  async reserveReportCapability(
    input: ReportInput,
    epoch: number,
    kind: 'read' | 'model',
    plannedModelUnits?: number,
  ) {
    return this.tx(async (c) => {
      const row = await this.reportLocked(c, input.runId, input.sourceDigest);
      if (
        isRetiredReport(row) ||
        !row.input.command.source.module ||
        row.status !== 'processing' ||
        row.report_epoch !== epoch ||
        digest(row.input) !== digest(input)
      )
        throw new Error('stale_module_attempt');
      await this.requireActiveRole(row.principal, c);
      if (Date.now() >= row.input.expiresAt) throw new Error('module_expired');
      const key = 'module/' + kind;
      if (
        plannedModelUnits !== undefined &&
        (kind !== 'model' || !plannedModelUnitsSchema.safeParse(plannedModelUnits).success)
      )
        throw new BoundaryError(403, 'model_budget_required');
      if (kind === 'model') {
        // A second executor can claim another run for the same tenant. The
        // transaction-scoped tenant lock makes the rolling sum and insert one
        // atomic allocation without altering the run/role lock ordering.
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          JSON.stringify(['scoped-model-reservation-budget', row.tenant_id]),
        ]);
        const prior = await c.query(
          'SELECT 1 FROM runtime_events WHERE run_id=$1 AND source_key=$2',
          [row.id, key],
        );
        if (prior.rowCount) return false;
        const stored = (
          await c.query<{ value: string }>(
            'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
            [modelReservationBudgetName],
          )
        ).rows[0];
        let budget: ModelReservationBudget | undefined;
        try {
          budget = readModelReservationBudget(stored?.value ?? null);
        } catch {
          throw new BoundaryError(403, 'model_budget_unavailable');
        }
        if (Boolean(budget) !== (plannedModelUnits !== undefined))
          throw new BoundaryError(403, 'model_budget_required');
        if (budget && plannedModelUnits !== undefined) {
          try {
            await checkModelReservationColumn(c);
          } catch {
            throw new BoundaryError(403, 'model_budget_unavailable');
          }
          const {
            rows: [spent],
          } = await c.query<{ units: string; unknown: string }>(
            `SELECT COALESCE(sum(e.planned_model_units),0)::text AS units,
            count(*) FILTER(WHERE e.occurred_at IS NULL OR e.type<>'module_model_reserved' OR e.planned_model_units IS NULL OR e.planned_model_units NOT BETWEEN 1 AND 9007199254740991)::text AS unknown
            FROM public.runtime_events e JOIN public.runtime_runs r ON r.id=e.run_id
            WHERE r.tenant_id=$1 AND e.source_key='module/model'
              AND (e.occurred_at IS NULL OR e.occurred_at>statement_timestamp()-interval '1 hour')`,
            [row.tenant_id],
          );
          if (!spent || spent.unknown !== '0')
            throw new BoundaryError(403, 'model_budget_unavailable');
          if (BigInt(spent.units) + BigInt(plannedModelUnits) > BigInt(budget.hourlyUnits))
            throw new BoundaryError(429, 'model_budget_exhausted');
        }
      }
      // The role lock still fences withdrawals. Check the immutable deadline
      // again after any budget lock wait and before making a reservation.
      if (Date.now() >= row.input.expiresAt) throw new Error('module_expired');
      const event = 'module_' + kind + '_reserved';
      const inserted =
        plannedModelUnits === undefined
          ? await c.query(
              `INSERT INTO runtime_events(run_id,source_key,type) VALUES($1,$2,$3)
              ON CONFLICT DO NOTHING RETURNING id`,
              [row.id, key, event],
            )
          : await c.query(
              `INSERT INTO runtime_events(run_id,source_key,type,planned_model_units,occurred_at) VALUES($1,$2,$3,$4,clock_timestamp())
              ON CONFLICT DO NOTHING RETURNING id`,
              [row.id, key, event, plannedModelUnits],
            );
      if (!inserted.rowCount) return false;
      await this.audit(c, row.id, key, row.principal, 'module_' + kind + '_reserved');
      return true;
    });
  }
  async finishReport(input: ReportInput, epoch: number, result: ReportResult | ModuleResult) {
    return this.tx(async (c) => {
      const row = await this.reportLocked(c, input.runId, input.sourceDigest);
      if (isRetiredReport(row)) {
        if (row.input.inputDigest !== digest(input) || row.report_epoch !== epoch || epoch < 1)
          throw new Error('stale_report_completion');
        return;
      }
      if (digest(row.input) !== digest(input) || row.report_epoch !== epoch || epoch < 1)
        throw new Error('stale_report_completion');
      if (['succeeded', 'expired', 'cancelled', 'failed'].includes(row.status)) return;
      if (
        row.input.command.source.module &&
        result.status === 'module_refused' &&
        result.reason === 'invocation_uncertain'
      ) {
        checkModuleResult(row.input, result);
        await this.closeUncertainModule(c, row);
        return;
      }
      if (Date.now() >= input.expiresAt) {
        await this.expireReport(c, row);
        return;
      }
      const checked = row.input.command.source.module
        ? checkModuleResult(row.input, result)
        : validateReport(row.input, result);
      const status = checked.status === 'module_refused' ? 'failed' : 'succeeded';
      await c.query('UPDATE runtime_runs SET status=$3,result=$2 WHERE id=$1', [
        row.id,
        checked,
        status,
      ]);
      await this.event(c, row.id, 'terminal', status);
      await this.audit(
        c,
        row.id,
        'terminal',
        row.principal,
        status === 'failed' ? 'report_refused' : 'report_completed',
      );
    });
  }
  async snapshot(id: string, p: Principal) {
    const row = await this.getReviewed(id, p.tenantId);
    const proposal = (
      await this.db.query<{ input: ReviewedWorkflowInput; revision: number }>(
        'SELECT input,revision FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
        [id, row.current_digest],
      )
    ).rows[0]!;
    const events = (
      await this.db.query<{ id: string; type: string; source_key: string }>(
        'SELECT id,type,source_key FROM runtime_events WHERE run_id=$1 ORDER BY id',
        [id],
      )
    ).rows;
    const effect = (
      await this.db.query(
        'SELECT operation_id,status,epoch,result FROM runtime_effects WHERE run_id=$1 AND operation_id=$2',
        [id, proposal.input.operationId],
      )
    ).rows[0];
    // A later withdrawal cannot explain a historical failure. Require the
    // current operation's denial while its first claim is still untouched.
    const roleRevoked =
      this.profile === 'scoped' &&
      row.status === 'failed' &&
      row.result === null &&
      effect?.status === 'pending' &&
      effect.epoch === 0 &&
      effect.result === null &&
      events.some(
        (e) =>
          e.type === roleDenialType && e.source_key === roleDenialKey(proposal.input.operationId),
      );
    return {
      id: row.id,
      tenantId: row.tenant_id,
      status: row.status,
      proposalDigest: proposal.input.proposalDigest,
      proposalRevision: proposal.revision,
      operationId: proposal.input.operationId,
      result: row.result,
      events: events.map(({ id, type }) => ({ id, type })),
      effect,
      ...(roleRevoked ? { roleRevoked: true as const } : {}),
    };
  }
  async decide(id: string, p: Principal, command: ReviewCommand, checkAccess?: () => void) {
    requireRole(p, 'reviewer');
    return this.tx(async (c) => {
      const row = (
        await c.query<RunRow>(
          'SELECT * FROM runtime_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [id, p.tenantId],
        )
      ).rows[0];
      await this.requireActiveRole(p, c);
      checkAccess?.();
      if (!row) throw new BoundaryError(404, 'run_not_found');
      if (row.execution_kind !== 'reviewed-effect') throw new BoundaryError(403, 'workflow_denied');
      this.checkedCapabilityRun(row);
      if (this.profile === 'scoped' && row.principal.actorId === p.actorId)
        throw new BoundaryError(403, 'self_review_denied');
      const old = (
        await c.query<{ id: string; command: ReviewCommand; principal: Principal }>(
          'SELECT * FROM runtime_decisions WHERE run_id=$1',
          [id],
        )
      ).rows[0];
      checkAccess?.();
      if (old) {
        if (
          digest(old.command) !== digest(command) ||
          (this.profile === 'scoped' && old.principal.actorId !== p.actorId)
        ) {
          throw new BoundaryError(409, 'review_conflict');
        }
        return { id: old.id, created: false };
      }
      if (
        row.status !== 'awaiting_review' ||
        Date.now() >= row.input.expiresAt ||
        command.proposalDigest !== row.current_digest
      )
        throw new BoundaryError(409, 'review_not_current');
      if (
        (
          await c.query(
            "SELECT 1 FROM runtime_outbox o JOIN runtime_revisions r ON o.reference_id=r.id WHERE r.run_id=$1 AND o.kind='revise' AND NOT o.dispatched",
            [id],
          )
        ).rowCount
      )
        throw new BoundaryError(409, 'revision_pending');
      if (isCapabilityInput(row.input) && command.decision === 'approve') {
        const proposal = (
          await c.query<{ input: ReviewedWorkflowInput }>(
            'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
            [id, row.current_digest],
          )
        ).rows[0];
        if (!proposal || !isCapabilityInput(proposal.input))
          throw new Error('proposal_binding_invalid');
        this.validateProposalForRun(row, proposal.input, true);
        await this.capabilityBinding(c, proposal.input, true, this.checkedCapabilityRun(row));
      }
      checkAccess?.();
      if (Date.now() >= row.input.expiresAt) throw new BoundaryError(409, 'review_not_current');
      const decisionId = randomUUID();
      await c.query('INSERT INTO runtime_decisions VALUES($1,$2,$3,$4,$5,$6)', [
        decisionId,
        id,
        p.tenantId,
        command.requestId,
        command,
        p,
      ]);
      await this.audit(c, id, 'decision/' + decisionId, p, command.decision);
      await c.query(
        'INSERT INTO runtime_outbox(id,kind,reference_id,dispatched) VALUES($1,$2,$3,false)',
        ['review/' + decisionId, 'review', decisionId],
      );
      if (isCapabilityInput(row.input)) {
        if (Date.now() >= row.input.expiresAt) throw new BoundaryError(409, 'review_not_current');
        checkAccess?.();
      }
      return { id: decisionId, created: true };
    });
  }
  async revise(id: string, p: Principal, command: ReviewedRevision, checkAccess?: () => void) {
    requireRole(p, 'runner');
    return this.tx(async (c) => {
      const run = (
        await c.query<RunRow>(
          'SELECT * FROM runtime_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [id, p.tenantId],
        )
      ).rows[0];
      await this.requireActiveRole(p, c);
      checkAccess?.();
      if (!run) throw new BoundaryError(404, 'run_not_found');
      if (run.execution_kind !== 'reviewed-effect') throw new BoundaryError(403, 'workflow_denied');
      this.checkedCapabilityRun(run);
      if (this.profile === 'scoped' && run.principal.actorId !== p.actorId)
        throw new BoundaryError(404, 'run_not_found');
      const old = (
        await c.query<{ id: string; command: ReviewedRevision; input: ReviewedWorkflowInput }>(
          'SELECT * FROM runtime_revisions WHERE run_id=$1 AND request_id=$2',
          [id, command.requestId],
        )
      ).rows[0];
      checkAccess?.();
      if (old) {
        if (digest(old.command) !== digest(command))
          throw new BoundaryError(409, 'revision_conflict');
        if (isCapabilityInput(old.input)) {
          if (
            command.type !== 'proposal.revise-capability' ||
            digest(command.args) !== digest(old.input.command.args) ||
            digest(command.citations ?? null) !== digest(old.input.command.citations ?? null)
          )
            throw new Error('revision_not_current');
          await this.boundProposal(c, run, old.input, false);
          this.capabilityRegistry?.validateCitationContext(
            old.input.effect,
            this.checkedCapabilityRun(run),
          );
        }
        return { id: old.id, input: old.input, created: false };
      }
      if (
        run.status !== 'awaiting_review' ||
        run.current_digest !== command.expectedDigest ||
        Date.now() >= run.input.expiresAt
      )
        throw new BoundaryError(409, 'proposal_not_current');
      if ((await c.query('SELECT 1 FROM runtime_decisions WHERE run_id=$1', [id])).rowCount)
        throw new BoundaryError(409, 'decision_already_accepted');
      if (
        (
          await c.query(
            'SELECT 1 FROM runtime_outbox o JOIN runtime_revisions r ON o.reference_id=r.id WHERE r.run_id=$1 AND NOT o.dispatched',
            [id],
          )
        ).rowCount
      )
        throw new BoundaryError(409, 'revision_pending');
      const proposal = (
        await c.query<{ input: ReviewedWorkflowInput; revision: number }>(
          'SELECT * FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [id, run.current_digest],
        )
      ).rows[0]!;
      this.validateProposalForRun(run, proposal.input, true);
      if (isCapabilityInput(proposal.input) !== (command.type === 'proposal.revise-capability'))
        throw new BoundaryError(403, 'command_not_supported');
      const oldEffect = (
        await c.query<EffectRow>('SELECT * FROM runtime_effects WHERE operation_id=$1 FOR UPDATE', [
          proposal.input.operationId,
        ])
      ).rows[0]!;
      if (oldEffect.status !== 'pending' || oldEffect.epoch !== 0)
        throw new BoundaryError(409, 'effect_already_started');
      checkAccess?.();
      const operationId = randomUUID(),
        revisionId = randomUUID();
      let input: ReviewedWorkflowInput;
      if (isCapabilityInput(proposal.input) && command.type === 'proposal.revise-capability') {
        if (
          digest(proposal.input.command.args) === digest(command.args) &&
          digest(proposal.input.command.citations ?? null) === digest(command.citations ?? null)
        )
          throw new BoundaryError(409, 'proposal_unchanged');
        const { citations: _oldCitations, ...effectMaterial } = proposal.input.effect;
        const { citations: _oldCommandCitations, ...commandMaterial } = proposal.input.command;
        const citations = command.citations ? { citations: command.citations } : {};
        const effect = { ...effectMaterial, operationId, args: command.args, ...citations };
        input = {
          ...proposal.input,
          operationId,
          effect,
          command: { ...commandMaterial, args: command.args, ...citations },
          proposalDigest: digest(effect),
        };
        await this.capabilityBinding(c, input, true, this.checkedCapabilityRun(run));
        this.validateProposalForRun(run, input, false);
      } else if (!isCapabilityInput(proposal.input) && command.type === 'proposal.revise') {
        if (proposal.input.command.value === command.nextValue)
          throw new BoundaryError(409, 'proposal_unchanged');
        const effect = { ...proposal.input.effect, operationId, value: command.nextValue };
        input = {
          ...proposal.input,
          operationId,
          effect,
          command: { ...proposal.input.command, value: command.nextValue },
          proposalDigest: digest(effect),
        };
      } else throw new BoundaryError(403, 'command_not_supported');
      if (Date.now() >= run.input.expiresAt) throw new BoundaryError(409, 'proposal_not_current');
      checkAccess?.();
      await c.query('INSERT INTO runtime_proposals VALUES($1,$2,$3,$4)', [
        id,
        input.proposalDigest,
        proposal.revision + 1,
        input,
      ]);
      await c.query('INSERT INTO runtime_revisions VALUES($1,$2,$3,$4,$5,$6,$7)', [
        revisionId,
        id,
        p.tenantId,
        command.requestId,
        command,
        p,
        input,
      ]);
      await c.query('UPDATE runtime_runs SET current_digest=$2 WHERE id=$1', [
        id,
        input.proposalDigest,
      ]);
      await c.query("UPDATE runtime_effects SET status='superseded' WHERE operation_id=$1", [
        proposal.input.operationId,
      ]);
      await c.query('INSERT INTO runtime_effects(operation_id,run_id,tenant_id) VALUES($1,$2,$3)', [
        operationId,
        id,
        p.tenantId,
      ]);
      await c.query(
        'INSERT INTO runtime_outbox(id,kind,reference_id,dispatched) VALUES($1,$2,$3,false)',
        ['revise/' + revisionId, 'revise', revisionId],
      );
      await this.event(c, id, 'revise/' + revisionId, 'proposal_revised');
      await this.audit(c, id, 'revise/' + revisionId, p, 'revise');
      if (isCapabilityInput(input)) {
        if (Date.now() >= input.expiresAt) throw new BoundaryError(409, 'proposal_not_current');
        checkAccess?.();
      }
      return { id: revisionId, input, created: true };
    });
  }
  async revision(id: string, db: DatabaseReader = this.db) {
    const row = (
      await db.query<{
        id: string;
        run_id: string;
        tenant_id: string;
        command: ReviewedRevision;
        principal: Principal;
        input: ReviewedWorkflowInput;
      }>('SELECT * FROM runtime_revisions WHERE id=$1', [id])
    ).rows[0];
    if (!row) throw new BoundaryError(404, 'revision_not_found');
    return row;
  }
  async requestReconciliation(
    id: string,
    p: Principal,
    command: ReconcileCommand,
    checkAccess?: () => void,
  ) {
    requireRole(p, 'reviewer');
    if (this.profile !== 'scoped') throw new BoundaryError(403, 'workflow_denied');
    return this.tx(async (c) => {
      const run = (
        await c.query<RunRow>(
          'SELECT * FROM runtime_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [id, p.tenantId],
        )
      ).rows[0];
      await this.requireActiveRole(p, c);
      checkAccess?.();
      if (!run) throw new BoundaryError(404, 'run_not_found');
      if (run.principal.actorId === p.actorId) throw new BoundaryError(403, 'self_review_denied');
      const old = (
        await c.query<ReconciliationRow>(
          'SELECT * FROM runtime_reconciliations WHERE run_id=$1 AND request_id=$2',
          [id, command.requestId],
        )
      ).rows[0];
      checkAccess?.();
      if (old) {
        if (old.principal.actorId !== p.actorId || digest(old.command) !== digest(command))
          throw new BoundaryError(409, 'reconciliation_conflict');
        return { id: old.id, created: false };
      }
      if (run.current_digest !== command.proposalDigest || run.status !== 'unknown_external_result')
        throw new BoundaryError(409, 'reconciliation_not_current');
      const proposal = (
        await c.query<{ input: ReviewedWorkflowInput }>(
          'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [id, run.current_digest],
        )
      ).rows[0];
      if (!proposal || proposal.input.operationId !== command.operationId)
        throw new BoundaryError(409, 'reconciliation_not_current');
      await this.unknownBinding(c, proposal.input);
      const expired = (
        await c.query<ReconciliationRow>(
          'SELECT * FROM runtime_reconciliations WHERE run_id=$1 AND result IS NULL AND expires_at<=clock_timestamp()',
          [id],
        )
      ).rows;
      for (const attempt of expired)
        await this.recordReconciliation(c, attempt, { status: 'lookup_expired' });
      const unfinished = await c.query(
        "SELECT 1 FROM runtime_reconciliations WHERE run_id=$1 AND (result IS NULL OR result->>'status'='receipt_found')",
        [id],
      );
      if (unfinished.rowCount) throw new BoundaryError(409, 'reconciliation_pending_or_resolved');
      // Run/role locks always precede this separate tenant command lock.
      // Across distinct runs and independent API pools, the count and insert
      // form one rolling admission reservation. Existing commands and
      // automatic receipt-only recovery never enter this lane.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        JSON.stringify(['scoped-reconciliation-admission', p.tenantId]),
      ]);
      checkAccess?.();
      const {
        rows: [counts],
      } = await c.query<{ hourly: string; limits: string | null }>(
        `SELECT (SELECT value FROM public.isnt_runtime_bindings WHERE name=$2) AS limits,
          count(*)::text AS hourly FROM public.runtime_reconciliations
          WHERE tenant_id=$1 AND created_at>statement_timestamp()-interval '1 hour'`,
        [p.tenantId, reconciliationLimitsName],
      );
      const limits = readReconciliationLimits(counts!.limits);
      if (BigInt(counts!.hourly) >= BigInt(limits.hourly))
        throw new BoundaryError(429, 'reconciliation_admission_limit');
      checkAccess?.();
      const reconciliationId = randomUUID();
      await c.query(
        'INSERT INTO runtime_reconciliations(id,run_id,tenant_id,request_id,command,principal) VALUES($1,$2,$3,$4,$5,$6)',
        [reconciliationId, id, p.tenantId, command.requestId, command, p],
      );
      await c.query("INSERT INTO runtime_outbox(id,kind,reference_id) VALUES($1,'reconcile',$2)", [
        'reconcile/' + reconciliationId,
        reconciliationId,
      ]);
      await this.event(c, id, 'reconciliation/' + reconciliationId, 'reconciliation_requested');
      await this.audit(c, id, 'reconciliation/' + reconciliationId, p, 'reconcile_receipt');
      return { id: reconciliationId, created: true };
    });
  }
  async reconciliation(id: string, db: DatabaseReader = this.db): Promise<ReconciliationRow> {
    const row = (
      await db.query<ReconciliationRow>('SELECT * FROM runtime_reconciliations WHERE id=$1', [id])
    ).rows[0];
    if (!row) throw new BoundaryError(404, 'reconciliation_not_found');
    return row;
  }
  private async unknownBinding(c: PoolClient, input: ReviewedWorkflowInput) {
    const { run, row } = await this.effectBinding(c, input);
    if (
      run.status !== 'unknown_external_result' ||
      run.result?.status !== 'unknown_external_result' ||
      row.status !== 'unknown_external_result' ||
      row.result?.status !== 'unknown_external_result' ||
      row.epoch < 1
    )
      throw new Error('reconciliation_not_unknown');
    return run;
  }
  private async reconciliationBinding(c: PoolClient, id: string) {
    const cmd = await this.reconciliation(id, c);
    const proposal = (
      await c.query<{ input: ReviewedWorkflowInput }>(
        'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
        [cmd.run_id, cmd.command.proposalDigest],
      )
    ).rows[0];
    if (
      !proposal ||
      proposal.input.operationId !== cmd.command.operationId ||
      proposal.input.tenantId !== cmd.tenant_id ||
      cmd.principal.role !== 'reviewer' ||
      cmd.principal.tenantId !== cmd.tenant_id
    )
      throw new Error('reconciliation_binding_invalid');
    const run = await this.unknownBinding(c, proposal.input);
    if (run.principal.actorId === cmd.principal.actorId)
      throw new Error('reconciliation_binding_invalid');
    // Obtain the command again under the run lock. Completion is serialized by that lock.
    return { cmd: await this.reconciliation(id, c), input: proposal.input };
  }
  private checkedReconciliation(input: ReviewedWorkflowInput, value: unknown) {
    const checked = reviewedReconciliationResult.parse(value);
    if (checked.status === 'receipt_found') this.validateReviewedReceipt(input, checked.receipt);
    return checked;
  }
  async readReconciliationResult(id: string, runId: string, tenantId: string) {
    if (this.profile !== 'scoped') throw new Error('reconciliation_profile_invalid');
    return this.tx(async (c) => {
      const initial = await this.reconciliation(id, c);
      if (initial.run_id !== runId || initial.tenant_id !== tenantId)
        throw new BoundaryError(404, 'command_not_found');
      const { cmd, input } = await this.reconciliationBinding(c, id);
      return cmd.result ? this.checkedReconciliation(input, cmd.result) : null;
    });
  }
  async reconciliationInput(id: string, lockTimeoutMs?: number) {
    if (this.profile !== 'scoped') throw new Error('reconciliation_profile_invalid');
    return this.tx(async (c) => {
      const binding = await this.reconciliationBinding(c, id);
      if (binding.cmd.result)
        binding.cmd.result = this.checkedReconciliation(binding.input, binding.cmd.result);
      if (!binding.cmd.result && binding.cmd.expires_at.getTime() <= Date.now()) {
        binding.cmd.result = await this.recordReconciliation(c, binding.cmd, {
          status: 'lookup_expired',
        });
      }
      return binding;
    }, lockTimeoutMs);
  }
  private async recordReconciliation(
    c: PoolClient,
    cmd: ReconciliationRow,
    result: ReviewedReconciliationResult,
  ) {
    await c.query('UPDATE runtime_reconciliations SET result=$2 WHERE id=$1', [cmd.id, result]);
    await this.event(
      c,
      cmd.run_id,
      'reconciliation-result/' + cmd.id,
      result.status === 'receipt_found' ? 'receipt_reconciled' : result.status,
    );
    await this.audit(
      c,
      cmd.run_id,
      'reconciliation-result/' + cmd.id,
      cmd.principal,
      result.status,
    );
    return result;
  }
  async finishReconciliation(
    id: string,
    result: ReviewedReconciliationResult,
  ): Promise<ReviewedReconciliationResult> {
    if (this.profile !== 'scoped') throw new Error('reconciliation_profile_invalid');
    return this.tx(async (c) => {
      const { cmd, input } = await this.reconciliationBinding(c, id);
      if (cmd.result) return this.checkedReconciliation(input, cmd.result);
      const checked = this.checkedReconciliation(input, result);
      return this.recordReconciliation(
        c,
        cmd,
        cmd.expires_at.getTime() <= Date.now() ? { status: 'lookup_expired' } : checked,
      );
    });
  }
  async applyRevision(current: WorkflowInput, id: string): Promise<WorkflowInput>;
  async applyRevision(current: ReviewedWorkflowInput, id: string): Promise<ReviewedWorkflowInput>;
  async applyRevision(current: ReviewedWorkflowInput, id: string) {
    return this.tx(async (c) => {
      const run = (
        await c.query<RunRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [current.runId])
      ).rows[0];
      const revision = await this.revision(id, c);
      if (
        !run ||
        revision.run_id !== current.runId ||
        revision.tenant_id !== current.tenantId ||
        revision.principal.role !== 'runner' ||
        revision.principal.tenantId !== current.tenantId ||
        (this.profile === 'scoped' && revision.principal.actorId !== run.principal.actorId) ||
        isCapabilityInput(revision.input) !== isCapabilityInput(current) ||
        revision.command.expectedDigest !== current.proposalDigest
      )
        throw new Error('revision_not_current');
      await this.boundProposal(c, run, current, false);
      await this.boundProposal(c, run, revision.input, false);
      if (current.operationId === revision.input.operationId)
        throw new Error('revision_not_current');
      if (isCapabilityInput(revision.input)) {
        this.capabilityRegistry?.validateCitationContext(
          revision.input.effect,
          this.checkedCapabilityRun(run),
        );
        if (
          revision.command.type !== 'proposal.revise-capability' ||
          digest(revision.command.args) !== digest(revision.input.command.args) ||
          digest(revision.command.citations ?? null) !==
            digest(revision.input.command.citations ?? null)
        )
          throw new Error('revision_not_current');
      } else if (
        revision.command.type !== 'proposal.revise' ||
        revision.command.nextValue !== revision.input.command.value
      )
        throw new Error('revision_not_current');
      const previous = await c.query(
        "SELECT 1 FROM runtime_events WHERE run_id=$1 AND source_key=$2 AND type='revision_applied'",
        [current.runId, 'revision-applied/' + id],
      );
      if (previous.rowCount) return revision.input;
      if (run.status !== 'awaiting_review' || run.current_digest !== revision.input.proposalDigest)
        throw new Error('revision_not_current');
      if (Date.now() >= run.input.expiresAt) throw new Error('revision_expired');
      await this.event(c, current.runId, 'revision-applied/' + id, 'revision_applied');
      return revision.input;
    });
  }
  async pending() {
    return (
      await this.db.query<{ id: string; kind: OutboxKind; reference_id: string }>(
        'SELECT * FROM runtime_outbox WHERE NOT dispatched ORDER BY id LIMIT 20',
      )
    ).rows;
  }
  async dispatched(id: string) {
    await this.db.query(
      "UPDATE runtime_outbox SET dispatched=true,delivery_status='applied',delivery_reason=NULL WHERE id=$1 AND NOT dispatched",
      [id],
    );
  }
  async claimOutbox(limit = 4, lane?: 'start' | 'command'): Promise<OutboxItem[]> {
    // The attempt number is a fencing token. A crashed process releases its lease
    // automatically; an old response cannot overwrite a newer attempt's result.
    // Scoped starts may retry the same immutable Temporal workflow ID with
    // duplicate rejection. Their shorter lease leaves time for recovery polling
    // within the 15-second dispatcher restart target. Other deliveries retain
    // the existing lease and retry policy.
    return (
      await this.tx(
        (c) =>
          c.query<OutboxItem>(
            `WITH due AS (
      SELECT id FROM runtime_outbox WHERE NOT dispatched AND next_attempt_at<=clock_timestamp()
      AND ($2::text IS NULL OR ($2='start' AND kind='start') OR ($2='command' AND kind<>'start'))
      ORDER BY next_attempt_at,id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE runtime_outbox o SET attempts=o.attempts+1,last_attempt_at=clock_timestamp(),
      next_attempt_at=clock_timestamp()+CASE
        WHEN $3::boolean AND o.kind='start' THEN interval '8 seconds'
        ELSE interval '30 seconds' END
      FROM due WHERE o.id=due.id RETURNING o.id,o.kind,o.reference_id,o.attempts`,
            [limit, lane ?? null, this.profile === 'scoped'],
          ),
        250,
      )
    ).rows;
  }
  async finishOutbox(item: OutboxItem, outcome: DeliveryOutcome, c?: PoolClient) {
    const write = (db: PoolClient) =>
      db.query(
        `UPDATE runtime_outbox SET dispatched=true,delivery_status=$3,delivery_reason=$4
      WHERE id=$1 AND attempts=$2 AND NOT dispatched`,
        [item.id, item.attempts, outcome.status, outcome.reason ?? null],
      );
    if (c) await write(c);
    else await this.tx(write, 250);
  }
  async retryOutbox(item: OutboxItem, reason: string) {
    const delay = Math.min(30000, 250 * 2 ** Math.min(item.attempts, 7));
    await this.tx(
      (c) =>
        c.query(
          `UPDATE runtime_outbox SET delivery_status='retrying',delivery_reason=$3,
      next_attempt_at=clock_timestamp()+$4*interval '1 millisecond'
      WHERE id=$1 AND attempts=$2 AND NOT dispatched`,
          [item.id, item.attempts, reason, delay],
        ),
      250,
    );
  }
  async outboxEvidence(item: OutboxItem): Promise<DeliveryOutcome | undefined> {
    if (item.kind === 'operator-action') return;
    if (item.kind === 'reconcile') {
      const { cmd } = await this.reconciliationInput(item.reference_id, 250);
      if (cmd.result)
        return cmd.result.status === 'lookup_expired'
          ? { status: 'rejected', reason: 'expired' }
          : { status: 'applied' };
      return;
    }
    if (item.kind === 'cancel') {
      const command = await this.cancellation(item.reference_id);
      if (Date.now() >= command.expires_at.getTime())
        return { status: 'rejected', reason: 'cancel_delivery_unconfirmed' };
      return;
    }
    return this.tx(async (c) => {
      const ref =
        item.kind === 'review'
          ? await this.decision(item.reference_id, c)
          : item.kind === 'revise'
            ? await this.revision(item.reference_id, c)
            : undefined;
      const runId = ref?.run_id ?? item.reference_id;
      const row = (
        await c.query<ExecutionRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [runId])
      ).rows[0];
      if (!row) return { status: 'rejected', reason: 'run_missing' };
      if (row.execution_kind === 'document-report') {
        if (item.kind !== 'start') return { status: 'rejected', reason: 'workflow_denied' };
        const report = this.checkedReportState(row);
        if (report.status === 'succeeded' || report.status === 'failed')
          return { status: 'applied' };
        if (report.status === 'cancelled') return { status: 'rejected', reason: 'cancelled' };
        if (report.status === 'expired') return { status: 'rejected', reason: 'expired' };
        if (isRetiredReport(report)) throw new Error('report_retirement_binding_invalid');
        if (Date.now() >= report.input.expiresAt) {
          const terminal = await this.expireReport(c, report);
          return terminal === 'failed'
            ? { status: 'applied' }
            : { status: 'rejected', reason: 'expired' };
        }
        return;
      }
      let applied = false;
      if (item.kind === 'review' || item.kind === 'revise') {
        const key =
          item.kind === 'review'
            ? 'decision/' + item.reference_id
            : 'revision-applied/' + item.reference_id;
        const event = (
          await c.query<{ type: string }>(
            'SELECT type FROM runtime_events WHERE run_id=$1 AND source_key=$2',
            [runId, key],
          )
        ).rows[0];
        if (event?.type === 'expired') return { status: 'rejected', reason: 'expired' };
        applied = Boolean(event);
      } else if (row.status !== 'admitted') {
        const prepared = await c.query(
          "SELECT 1 FROM runtime_events WHERE run_id=$1 AND source_key='prepared'",
          [runId],
        );
        if (row.status === 'cancelled' && !prepared.rowCount)
          return { status: 'rejected', reason: 'cancelled' };
        return row.status === 'expired' && !prepared.rowCount
          ? { status: 'rejected', reason: 'expired' }
          : { status: 'applied' };
      }
      const terminal = [
        'succeeded',
        'unknown_external_result',
        'rejected',
        'expired',
        'cancelled',
        'failed',
      ].includes(row.status);
      if (terminal)
        return applied
          ? { status: 'applied' }
          : { status: 'rejected', reason: row.status === 'expired' ? 'expired' : 'run_terminal' };
      // Scoped decisions and revisions share the same immutable expiry. Expiry
      // and their activities lock this row, so an in-flight approval wins only
      // if it already committed; prepare or late review cannot revive expiry.
      if (
        (this.profile === 'scoped' || item.kind !== 'start') &&
        Date.now() >= row.input.expiresAt &&
        ['admitted', 'awaiting_review'].includes(row.status)
      ) {
        await c.query("UPDATE runtime_runs SET status='expired' WHERE id=$1", [runId]);
        await this.event(c, runId, 'outbox/expiry', 'expired');
        return applied ? { status: 'applied' } : { status: 'rejected', reason: 'expired' };
      }
      if (applied && Date.now() >= row.input.expiresAt) return { status: 'applied' };
    }, 250);
  }
  async decision(id: string, db: DatabaseReader = this.db) {
    const row = (
      await db.query<{
        id: string;
        run_id: string;
        tenant_id: string;
        command: ReviewCommand;
        principal: Principal;
      }>('SELECT * FROM runtime_decisions WHERE id=$1', [id])
    ).rows[0];
    if (!row) throw new BoundaryError(404, 'decision_not_found');
    return row;
  }
  async transition(id: string, status: RunState, key: string, result?: ReviewedEffectOutcome) {
    await this.tx(async (c) => {
      const row = (await c.query<RunRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [id]))
        .rows[0];
      if (!row) throw new Error('missing_run');
      if (row.execution_kind !== 'reviewed-effect') throw new Error('run_definition_mismatch');
      if (
        [
          'succeeded',
          'unknown_external_result',
          'rejected',
          'expired',
          'cancelled',
          'failed',
        ].includes(row.status)
      )
        return;
      if (this.profile === 'scoped') {
        if (status === 'awaiting_review') {
          if (!['admitted', 'awaiting_review'].includes(row.status) || result)
            throw new Error('invalid_prepare_state');
        } else if (status === 'expired') {
          if (row.status === 'approved' || Date.now() < row.input.expiresAt || result)
            throw new Error('invalid_review_expiry');
        } else if (
          status === 'succeeded' ||
          status === 'unknown_external_result' ||
          status === 'failed'
        ) {
          const proposal = (
            await c.query<{ input: ReviewedWorkflowInput }>(
              'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
              [id, row.current_digest],
            )
          ).rows[0]!;
          const { row: effect } = await this.effectBinding(c, proposal.input);
          if (effect.result) {
            const persisted = this.effectResult(proposal.input, effect.result);
            if (
              status !== 'failed' &&
              (status !== persisted.status || !result || digest(result) !== digest(persisted))
            ) {
              throw new Error('terminal_effect_mismatch');
            }
            status = persisted.status;
            result = persisted;
          } else if (status !== 'failed' || result) {
            throw new Error('terminal_effect_missing');
          } else if (effect.status === 'dispatching') {
            // The scheduler exhausted attempts before completion reached the ledger.
            result = { status: 'unknown_external_result' };
            status = result.status;
            await c.query('UPDATE runtime_effects SET status=$2,result=$3 WHERE operation_id=$1', [
              proposal.input.operationId,
              status,
              result,
            ]);
            await this.event(c, id, 'effect/result', status);
            await this.audit(c, id, 'effect/result', row.principal, status);
          } else if (
            row.status === 'approved' &&
            effect.status === 'pending' &&
            effect.epoch === 0 &&
            Date.now() >= proposal.input.expiresAt
          ) {
            await this.assertApproved(c, row, proposal.input);
            status = 'expired';
            await this.event(c, id, 'approval/expired-before-effect', 'approved_effect_expired');
          }
        } else throw new Error('invalid_scoped_transition');
      }
      await c.query('UPDATE runtime_runs SET status=$2,result=$3 WHERE id=$1', [
        id,
        status,
        result ?? null,
      ]);
      await this.event(c, id, key, status);
    });
  }
  async applyDecision(
    input: ReviewedWorkflowInput,
    decisionId: string,
  ): Promise<'approve' | 'reject' | 'expired'> {
    return this.tx(async (c) => {
      const row = (
        await c.query<RunRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [input.runId])
      ).rows[0];
      const decision = await this.decision(decisionId, c);
      if (
        !row ||
        row.current_digest !== input.proposalDigest ||
        decision.run_id !== input.runId ||
        decision.tenant_id !== input.tenantId ||
        decision.principal.role !== 'reviewer' ||
        decision.principal.tenantId !== input.tenantId ||
        (this.profile === 'scoped' && decision.principal.actorId === row.principal.actorId) ||
        decision.command.proposalDigest !== input.proposalDigest
      )
        throw new Error('invalid_persisted_decision');
      await this.boundProposal(c, row, input, true);
      if (this.profile === 'scoped') {
        // Activity acknowledgment can be lost after COMMIT. Replay the recorded
        // decision even if the review deadline passed in the meantime.
        const previous = await c.query<{ type: string }>(
          'SELECT type FROM runtime_events WHERE run_id=$1 AND source_key=$2',
          [row.id, 'decision/' + decisionId],
        );
        if (previous.rowCount) {
          const state = previous.rows[0]!.type;
          if (state === 'approved' && decision.command.decision === 'approve') return 'approve';
          if (state === 'rejected' && decision.command.decision === 'reject') return 'reject';
          if (state === 'expired') return 'expired';
          throw new Error('decision_state_conflict');
        }
      }
      const outcome = Date.now() >= input.expiresAt ? 'expired' : decision.command.decision;
      const status =
        outcome === 'approve' ? 'approved' : outcome === 'reject' ? 'rejected' : 'expired';
      if (!['awaiting_review', status].includes(row.status))
        throw new Error('decision_state_conflict');
      await c.query(
        "UPDATE runtime_runs SET status=$2,recovery_due=CASE WHEN $2='approved' THEN clock_timestamp()+interval '2 seconds' ELSE recovery_due END WHERE id=$1",
        [input.runId, status],
      );
      await this.event(c, input.runId, 'decision/' + decisionId, status);
      return outcome;
    });
  }
  async resolveReviewDeadline(
    input: WorkflowInput,
  ): Promise<{ decision: 'approve' | 'reject' | 'expired' | 'cancelled'; input: WorkflowInput }>;
  async resolveReviewDeadline(input: ReviewedWorkflowInput): Promise<{
    decision: 'approve' | 'reject' | 'expired' | 'cancelled';
    input: ReviewedWorkflowInput;
  }>;
  async resolveReviewDeadline(input: ReviewedWorkflowInput): Promise<{
    decision: 'approve' | 'reject' | 'expired' | 'cancelled';
    input: ReviewedWorkflowInput;
  }> {
    if (this.profile !== 'scoped') throw new Error('deadline_resolution_profile_invalid');
    return this.tx(async (c) => {
      const run = (
        await c.query<RunRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [input.runId])
      ).rows[0];
      const supplied = (
        await c.query<{ input: ReviewedWorkflowInput }>(
          'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [input.runId, input.proposalDigest],
        )
      ).rows[0];
      if (
        !run ||
        run.execution_kind !== 'reviewed-effect' ||
        run.tenant_id !== input.tenantId ||
        !supplied ||
        digest(supplied.input) !== digest(input)
      )
        throw new Error('input_mismatch');
      const current = (
        await c.query<{ input: ReviewedWorkflowInput }>(
          'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [run.id, run.current_digest],
        )
      ).rows[0];
      if (!current) throw new Error('input_mismatch');
      const resolved = current.input;
      const { row: effect } = await this.effectBinding(c, resolved);
      if (run.status === 'cancelled') return { decision: 'cancelled', input: resolved };
      if (run.status === 'rejected') return { decision: 'reject', input: resolved };
      if (run.status === 'expired') return { decision: 'expired', input: resolved };
      if (['approved', 'succeeded', 'unknown_external_result'].includes(run.status)) {
        await this.assertApproved(c, run, resolved);
        if (
          run.status !== 'approved' ||
          Date.now() < resolved.expiresAt ||
          effect.result ||
          effect.status === 'dispatching'
        )
          return { decision: 'approve', input: resolved };
        if (effect.status !== 'pending' || effect.epoch !== 0)
          throw new Error('effect_state_conflict');
        // Approval remains in the decision ledger; the immutable deadline
        // still forbids a first write after the reviewed operation expires.
        await this.event(c, run.id, 'approval/expired-before-effect', 'approved_effect_expired');
      } else if (
        !['admitted', 'awaiting_review'].includes(run.status) ||
        Date.now() < resolved.expiresAt
      )
        throw new Error('review_resolution_not_current');
      await c.query("UPDATE runtime_runs SET status='expired' WHERE id=$1", [run.id]);
      await this.event(c, run.id, 'terminal', 'expired');
      return { decision: 'expired', input: resolved };
    });
  }
  async claimEffect(
    input: WorkflowInput,
  ): Promise<
    Omit<EffectRow, 'result'> & { result: EffectOutcome | null; prior: EffectRow['status'] }
  >;
  async claimEffect(
    input: ReviewedWorkflowInput,
    beforeFirstClaim?: () => void,
  ): Promise<EffectRow & { prior: EffectRow['status']; evidenceContext?: EvidenceContext }>;
  async claimEffect(input: ReviewedWorkflowInput, beforeFirstClaim?: () => void) {
    const claim = await this.tx(async (c) => {
      const { run, row } = await this.effectBinding(c, input);
      if (row.result) {
        const result = this.effectResult(input, row.result);
        if (row.status !== result.status) throw new Error('effect_state_conflict');
        return { ...row, result, prior: row.status };
      }
      const expired = Date.now() >= input.expiresAt;
      // An earlier attempt may have committed just before the deadline. After expiry
      // a scoped retry may look up that receipt, but cannot issue another write.
      const reconcileOnly = this.profile === 'scoped' && expired && row.status === 'dispatching';
      if (run.status !== 'approved' || (expired && !reconcileOnly))
        throw new Error('effect_not_authorized');
      if (this.profile === 'scoped') {
        const reviewer = await this.assertApproved(c, run, input);
        // A prior claim may already have committed remotely. Preserve the
        // receipt-only retry even if either person's role has since changed.
        if (row.status === 'pending') {
          try {
            await this.requireActiveRole(run.principal, c);
            await this.requireActiveRole(reviewer, c);
          } catch (error) {
            if (
              !(error instanceof BoundaryError) ||
              error.status !== 403 ||
              error.code !== 'role_revoked' ||
              row.epoch !== 0 ||
              row.result !== null
            )
              throw error;
            // Keep the operation pending. Commit this idempotent denial before
            // propagating the original error to the existing activity retry path.
            const key = roleDenialKey(input.operationId);
            await this.event(c, input.runId, key, roleDenialType);
            await this.audit(c, input.runId, key, run.principal, roleDenialType);
            return error;
          }
          if (isCapabilityInput(input)) {
            await this.capabilityBinding(c, input, true, this.checkedCapabilityRun(run));
            beforeFirstClaim?.();
          }
          if (Date.now() >= input.expiresAt) throw new Error('effect_not_authorized');
        }
      }
      const epoch = row.epoch + 1;
      await c.query(
        "UPDATE runtime_effects SET status='dispatching',epoch=$2 WHERE operation_id=$1",
        [input.operationId, epoch],
      );
      await this.event(c, input.runId, 'effect/start', 'effect_started');
      await this.audit(c, input.runId, 'effect/start', run.principal, 'effect_start');
      const context =
        row.status === 'pending' && isCapabilityInput(input)
          ? this.checkedCapabilityRun(run)
          : undefined;
      return { ...row, epoch, prior: row.status, ...(context ? { evidenceContext: context } : {}) };
    });
    if (claim instanceof BoundaryError) throw claim;
    return claim;
  }
  private checkedCapabilityRun(run: RunRow) {
    if (!isCapabilityInput(run.input)) return undefined;
    const input: CapabilityRunInput = run.input;
    validateReviewedInput(input);
    if (
      input.runId !== run.id ||
      input.tenantId !== run.tenant_id ||
      input.command.requestId !== run.request_id ||
      digest(input.command) !== run.request_hash
    )
      throw new Error('input_mismatch');
    const context = checkEvidenceContext(
      capabilityEvidenceBinding(input, input.command),
      input.command.evidence,
      input.evidenceContext,
    );
    if (context?.digest !== input.effect.contextDigest) throw new Error('evidence_binding_invalid');
    this.checkCapabilityCitations(input, context);
    return context;
  }
  private checkCapabilityCitations(
    input: CapabilityWorkflowInput,
    context: EvidenceContext | undefined,
  ) {
    const citations = input.effect.citations;
    if (citations)
      checkEvidenceCitations(
        context,
        input.effect.args,
        [...new Set(citations.map((citation) => citation.field))],
        citations,
      );
  }
  private validateProposalForRun(
    run: RunRow,
    input: ReviewedWorkflowInput,
    requireCurrent: boolean,
  ) {
    if (
      run.execution_kind !== 'reviewed-effect' ||
      run.id !== input.runId ||
      run.tenant_id !== input.tenantId ||
      run.input.expiresAt !== input.expiresAt ||
      isCapabilityInput(run.input) !== isCapabilityInput(input) ||
      (requireCurrent && run.current_digest !== input.proposalDigest)
    )
      throw new Error('input_mismatch');
    validateReviewedInput(input);
    if (isCapabilityInput(input)) {
      if (this.profile !== 'scoped' || Object.hasOwn(input, 'evidenceContext'))
        throw new Error('input_mismatch');
      const context = this.checkedCapabilityRun(run);
      validateCapabilityContinuity(run.input, input);
      this.checkCapabilityCitations(input, context);
    }
  }
  private async boundProposal(
    c: DatabaseReader,
    run: RunRow,
    input: ReviewedWorkflowInput,
    requireCurrent: boolean,
  ) {
    this.validateProposalForRun(run, input, requireCurrent);
    const stored = (
      await c.query<{ input: ReviewedWorkflowInput }>(
        'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
        [run.id, input.proposalDigest],
      )
    ).rows[0];
    if (!stored || digest(stored.input) !== digest(input)) throw new Error('input_mismatch');
    return stored.input;
  }
  /** Resolve a compact scheduler reference to a persisted proposal before any capability activity. */
  async capabilityProposal(
    raw: CapabilityWorkflowReference,
    requireCurrent: boolean,
  ): Promise<CapabilityWorkflowInput> {
    const ref = capabilityWorkflowReference.parse(raw);
    const run = await this.getReviewed(ref.runId);
    const proposal = (
      await this.db.query<{ input: ReviewedWorkflowInput }>(
        'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
        [ref.runId, ref.proposalDigest],
      )
    ).rows[0];
    if (
      !proposal ||
      !isCapabilityInput(proposal.input) ||
      proposal.input.proposalDigest !== ref.proposalDigest ||
      proposal.input.expiresAt !== ref.expiresAt
    )
      throw new Error('input_mismatch');
    this.validateProposalForRun(run, proposal.input, requireCurrent);
    return proposal.input;
  }
  async capabilityOutcome(ref: CapabilityWorkflowReference) {
    const input = await this.capabilityProposal(ref, true);
    const effect = (
      await this.db.query<{ result: ReviewedEffectOutcome | null; status: string }>(
        'SELECT result,status FROM runtime_effects WHERE operation_id=$1 AND run_id=$2 AND tenant_id=$3',
        [input.operationId, input.runId, input.tenantId],
      )
    ).rows[0];
    if (!effect?.result) throw new Error('terminal_effect_missing');
    const result = this.effectResult(input, effect.result);
    if (result.status !== effect.status) throw new Error('effect_state_conflict');
    return { input, result };
  }
  // Both paths lock run -> effect, then use the same persisted proposal/scope binding.
  private async effectBinding(c: PoolClient, input: ReviewedWorkflowInput) {
    const run = (
      await c.query<RunRow>('SELECT * FROM runtime_runs WHERE id=$1 FOR UPDATE', [input.runId])
    ).rows[0];
    if (!run) throw new Error('input_mismatch');
    await this.boundProposal(c, run, input, true);
    const row = (
      await c.query<EffectRow>(
        'SELECT * FROM runtime_effects WHERE operation_id=$1 AND run_id=$2 AND tenant_id=$3 FOR UPDATE',
        [input.operationId, input.runId, input.tenantId],
      )
    ).rows[0];
    if (!row) throw new Error('input_mismatch');
    return { run, row };
  }
  private effectResult(input: ReviewedWorkflowInput, value: unknown): ReviewedEffectOutcome {
    const parsed = reviewedEffectOutcome.safeParse(value);
    if (!parsed.success) throw new Error('invalid_effect_result');
    return parsed.data.status === 'succeeded'
      ? { status: 'succeeded', receipt: this.validateReviewedReceipt(input, parsed.data.receipt) }
      : parsed.data;
  }
  async finishEffect(
    input: WorkflowInput,
    epoch: number,
    result: EffectOutcome,
    reconciled?: boolean,
  ): Promise<EffectOutcome>;
  async finishEffect(
    input: ReviewedWorkflowInput,
    epoch: number,
    result: ReviewedEffectOutcome,
    reconciled?: boolean,
  ): Promise<ReviewedEffectOutcome>;
  async finishEffect(
    input: ReviewedWorkflowInput,
    epoch: number,
    result: ReviewedEffectOutcome,
    reconciled = false,
  ): Promise<ReviewedEffectOutcome> {
    return this.tx(async (c) => {
      const { run, row } = await this.effectBinding(c, input);
      if (!Number.isInteger(epoch) || epoch < 1 || row.epoch !== epoch)
        throw new Error('stale_effect_completion');
      const checked = this.effectResult(input, result);
      if (row.result) {
        const persisted = this.effectResult(input, row.result);
        if (row.status !== persisted.status) throw new Error('effect_state_conflict');
        if (digest(persisted) !== digest(checked)) throw new Error('effect_result_conflict');
        return persisted;
      }
      if (row.status !== 'dispatching') throw new Error('effect_not_dispatching');
      if (run.status !== 'approved') throw new Error('effect_not_authorized');
      const changed = await c.query<{ result: ReviewedEffectOutcome }>(
        "UPDATE runtime_effects SET status=$5,result=$6 WHERE operation_id=$1 AND run_id=$2 AND tenant_id=$3 AND epoch=$4 AND status='dispatching' AND result IS NULL RETURNING result",
        [input.operationId, input.runId, input.tenantId, epoch, checked.status, checked],
      );
      if (changed.rowCount !== 1) throw new Error('stale_effect_completion');
      await this.event(
        c,
        input.runId,
        'effect/result',
        reconciled ? 'effect_reconciled' : checked.status,
      );
      await this.audit(c, input.runId, 'effect/result', run.principal, checked.status);
      return changed.rows[0]!.result;
    });
  }
  close(): Promise<void> {
    this.closing ??= this.closePool();
    return this.closing;
  }
  private async closePool() {
    // pg-pool can resolve end() when idle clients have been logically removed,
    // before their client.end callbacks emit `remove`. Wait for those public
    // notifications too, so stopping an owned database after close is ordered.
    let ended = false;
    let onRemove: (() => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const drained = () => {
          if (ended && this.connectedClients.size === 0) resolve();
        };
        onRemove = drained;
        this.pool.on('remove', drained);
        // A stalled checkout or missing driver notification is an unconfirmed
        // shutdown, never a successful close. Allow two normal driver timeouts.
        timeout = setTimeout(() => reject(new Error('runtime_database_close_unconfirmed')), 10_000);
        void this.pool.end().then(() => {
          ended = true;
          drained();
        }, reject);
      });
    } finally {
      if (onRemove) this.pool.off('remove', onRemove);
      if (timeout) clearTimeout(timeout);
    }
  }
}
