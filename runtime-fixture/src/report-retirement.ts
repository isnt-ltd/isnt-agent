import type { PoolClient } from 'pg';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { digest, tenantIdSchema } from './contracts';
import { retiredReportInput, type RetiredReportInput } from './document-report';
import {
  Store,
  isRetiredReport,
  checkedScopedProductionPolicy,
  readScopedProductionPolicy,
  scopedProductionPolicyName,
  reportRetirementJournalBindingName as bindingName,
  retirementJournalScope,
  scopedReportRetentionMaxMs,
  verifyScopedProductionPolicyBindings,
  type ScopedProductionPolicy,
} from './store';
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().uuid();
const ms = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const actor = z.strictObject({
  kind: z.literal('maintenance-database-owner'),
  databaseLogin: z.string().min(1).max(128),
  tenantId: tenantIdSchema,
});
const terminalEvent = z.strictObject({
  id: z
    .string()
    .max(19)
    .regex(/^[1-9][0-9]*$/),
  key: z.string().min(1).max(100),
  type: z.string().min(1).max(100),
  occurredAt: ms,
});
const recordSchema = z.strictObject({
  tombstone: retiredReportInput,
  actor,
  resultDigest: sha,
  sharedHash: sha,
  epoch: z.number().int().nonnegative(),
  terminal: terminalEvent,
  eventId: z
    .string()
    .max(19)
    .regex(/^[1-9][0-9]*$/),
});
export type RetirementRecord = z.infer<typeof recordSchema>;
const journalSchema = z.strictObject({
  journalId: id,
  scope: sha,
  records: z.array(recordSchema).max(1000),
});
export type RetirementSnapshot = z.infer<typeof journalSchema>;
const anchorSchema = z.strictObject({
  journalId: id,
  scope: sha,
  count: z.number().int().nonnegative().max(1000),
  digest: sha,
});
export type RetirementAnchor = z.infer<typeof anchorSchema>;

/**
 * Trusted, independently durable host journal. readLatest must return the
 * authoritative complete snapshot (including unapplied intents); append must
 * commit an append-only compare-and-swap durably before resolving. Its storage,
 * latest-head authenticity and availability are installation requirements.
 * Restore requires an independent, current authenticated anchor, never one
 * reconstructed from the restored SQL database.
 */
export interface RetirementJournal {
  readLatest(): Promise<unknown>;
  append(expected: RetirementAnchor, intent: RetirementRecord): Promise<void>;
}
/** Host-held, independently authenticated writer freeze. The installation must
 * keep this lease active through restore and runtime cutover; a check here
 * cannot supervise an external deployment or acquire its freeze. */
export interface FrozenRetirementJournal {
  readLatest(): Promise<unknown>;
  assertFrozen(expected: RetirementAnchor): Promise<void>;
}
function checkedSnapshot(raw: unknown) {
  const snapshot = journalSchema.parse(raw);
  const ids = new Set<string>(),
    eventIds = new Set<string>();
  for (const r of snapshot.records) {
    if (
      ids.has(r.tombstone.runId) ||
      r.actor.tenantId !== r.tombstone.tenantId ||
      r.terminal.occurredAt > r.tombstone.retiredAt ||
      eventIds.has(r.eventId) ||
      BigInt(r.eventId) <= BigInt(r.terminal.id) ||
      BigInt(r.eventId) > 9223372036854775807n
    )
      throw new Error('retirement_journal_invalid');
    ids.add(r.tombstone.runId);
    eventIds.add(r.eventId);
  }
  return snapshot;
}
export { checkedSnapshot as checkedRetirementSnapshot };
export function checkedRetirementAnchor(raw: unknown): RetirementAnchor {
  return anchorSchema.parse(raw);
}
export function retirementAnchor(raw: unknown): RetirementAnchor {
  const s = checkedSnapshot(raw);
  return { journalId: s.journalId, scope: s.scope, count: s.records.length, digest: digest(s) };
}
const equal = (left: unknown, right: unknown) => digest(left) === digest(right);
function requireStore(store: Store) {
  if (store.profile !== 'scoped' || store.access) throw new Error('retirement_owner_required');
}
async function requireOwner(c: PoolClient): Promise<string> {
  const result = await c.query<{ login: string; authorized: boolean }>(
    `SELECT current_user AS login, (current_user=session_user AND r.rolsuper
      AND NOT EXISTS(SELECT 1 FROM public.isnt_runtime_roles WHERE login=current_user)
      AND (SELECT count(*) FROM pg_class WHERE oid IN
        ('public.runtime_runs'::regclass,'public.runtime_events'::regclass,'public.runtime_audit'::regclass,
         'public.shared_runs'::regclass,'public.isnt_runtime_bindings'::regclass)
        AND relowner=r.oid)=5
      AND (SELECT profile FROM public.isnt_runtime_scope)='scoped-v1') AS authorized
      FROM pg_roles r WHERE r.rolname=current_user`,
  );
  const row = result.rows[0];
  if (!row?.authorized) throw new Error('retirement_owner_required');
  return row.login;
}
async function deploymentScope(c: PoolClient, journalId: string) {
  const { rows } = await c.query<{ name: string; value: string }>(
    "SELECT name,value FROM public.isnt_runtime_bindings WHERE name IN ('temporal','destination') ORDER BY name",
  );
  return retirementJournalScope(journalId, rows);
}
/** Offline provisioning, before an eligible backup. Does not change role grants. */
export async function bindRetirementJournal(owner: Store, journalId: string) {
  requireStore(owner);
  id.parse(journalId);
  return owner.tx(async (c) => {
    await requireOwner(c);
    const scope = await deploymentScope(c, journalId);
    const value = JSON.stringify({ journalId, scope });
    await c.query(
      'INSERT INTO public.isnt_runtime_bindings(name,value) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [bindingName, value],
    );
    const row = (
      await c.query<{ value: string }>(
        'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
        [bindingName],
      )
    ).rows[0];
    if (row?.value !== value) throw new Error('retirement_journal_binding_mismatch');
    return { journalId, scope };
  });
}
/** Explicit migration-owner operation after all protected policy bindings
 * have been provisioned. The marker cannot replace a conflicting policy. */
export async function bindProductionPolicy(owner: Store, supplied: ScopedProductionPolicy) {
  requireStore(owner);
  const policy = checkedScopedProductionPolicy(supplied);
  await owner.tx(async (c) => {
    await requireOwner(c);
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('isnt-runtime-profile-v1',0))");
    await verifyScopedProductionPolicyBindings(c, policy, false, true);
    await c.query(
      'INSERT INTO public.isnt_runtime_bindings(name,value) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [scopedProductionPolicyName, JSON.stringify(policy)],
    );
    await verifyScopedProductionPolicyBindings(c, policy, true, true);
  });
}
async function authority(c: PoolClient) {
  const login = await requireOwner(c);
  const row = (
    await c.query<{ value: string }>(
      'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
      [bindingName],
    )
  ).rows[0];
  if (!row) throw new Error('retirement_journal_binding_required');
  let binding: { journalId: string; scope: string };
  try {
    binding = z.strictObject({ journalId: id, scope: sha }).parse(JSON.parse(row.value));
  } catch {
    throw new Error('retirement_journal_binding_mismatch');
  }
  const scope = await deploymentScope(c, binding.journalId).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'retirement_deployment_binding_required')
      throw new Error('retirement_journal_binding_mismatch');
    throw error;
  });
  if (binding.scope !== scope) throw new Error('retirement_journal_binding_mismatch');
  const production = (
    await c.query<{ value: string }>(
      'SELECT value FROM public.isnt_runtime_bindings WHERE name=$1',
      [scopedProductionPolicyName],
    )
  ).rows[0];
  const policy = readScopedProductionPolicy(production?.value ?? null);
  if (policy) await verifyScopedProductionPolicyBindings(c, policy, true);
  return { login, ...binding, ...(policy ? { policy } : {}) };
}
type RetirementAuthority = Awaited<ReturnType<typeof authority>>;
function requireExpectedAuthority(current: RetirementAuthority, expected?: RetirementAuthority) {
  if (expected && !equal(current, expected)) throw new Error('retirement_journal_binding_mismatch');
}
async function scopedSnapshot(
  journal: Pick<RetirementJournal, 'readLatest'>,
  binding: { journalId: string; scope: string },
) {
  const s = checkedSnapshot(await journal.readLatest());
  if (s.journalId !== binding.journalId || s.scope !== binding.scope)
    throw new Error('retirement_journal_binding_mismatch');
  return s;
}
type LockedReport = {
  id: string;
  tenant_id: string;
  request_id: string;
  request_hash: string;
  current_digest: string;
  principal: { tenantId: string; actorId: string; role: string };
  status: string;
  execution_kind: string;
  report_epoch: number;
  input: unknown;
  result: unknown;
};
async function lockRun(c: PoolClient, runId: string, tenantId: string) {
  const row = (
    await c.query<LockedReport>(
      'SELECT * FROM public.runtime_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
      [runId, tenantId],
    )
  ).rows[0];
  if (!row || row.execution_kind !== 'document-report')
    throw new Error('retirement_report_not_found');
  return row;
}
async function staticProof(c: PoolClient, row: LockedReport) {
  const meta = (
    await c.query<{ owner: string; workflow: string; command_hash: string }>(
      'SELECT owner,workflow,command_hash FROM public.shared_runs WHERE run_id=$1',
      [row.id],
    )
  ).rows[0];
  if (
    !meta ||
    meta.owner !== row.principal.actorId ||
    meta.workflow !== 'document-report' ||
    row.principal.role !== 'runner' ||
    row.principal.tenantId !== row.tenant_id
  )
    throw new Error('retirement_metadata_mismatch');
  // Reports have no effect or review allocations. Cancelled reports must also
  // have settled cancellation delivery; no pending work is discarded.
  const pending = (
    await c.query(
      `SELECT 1 FROM public.runtime_outbox o WHERE
    (o.id='start/'||$1::text OR o.reference_id IN (SELECT id FROM public.runtime_cancellations WHERE run_id=$1::uuid))
    AND (NOT o.dispatched OR o.delivery_status NOT IN ('applied','rejected','failed'))`,
      [row.id],
    )
  ).rowCount;
  const start = (
    await c.query(
      "SELECT 1 FROM public.runtime_outbox WHERE id='start/'||$1::text AND kind='start' AND reference_id=$1::uuid AND dispatched",
      [row.id],
    )
  ).rowCount;
  const effects = (
    await c.query(
      `SELECT 1 FROM public.runtime_effects WHERE run_id=$1
    UNION ALL SELECT 1 FROM public.runtime_proposals WHERE run_id=$1
    UNION ALL SELECT 1 FROM public.runtime_decisions WHERE run_id=$1
    UNION ALL SELECT 1 FROM public.runtime_revisions WHERE run_id=$1
    UNION ALL SELECT 1 FROM public.runtime_reconciliations WHERE run_id=$1`,
      [row.id],
    )
  ).rowCount;
  if (pending || !start || effects) throw new Error('retirement_unsettled_work');
  const events = (
    await c.query<{ id: string; key: string; type: string; occurredAt: number | null }>(
      `
    SELECT id::text,source_key AS key,type,floor(extract(epoch FROM occurred_at)*1000)::double precision AS "occurredAt"
    FROM public.runtime_events WHERE run_id=$1 AND
    (source_key='terminal' OR (source_key LIKE 'cancel/%' AND type='cancelled'))`,
      [row.id],
    )
  ).rows;
  if (events.length !== 1) throw new Error('retirement_terminal_evidence_required');
  const parsed = terminalEvent.safeParse(events[0]);
  if (!parsed.success) throw new Error('retirement_terminal_evidence_required');
  const terminal = parsed.data;
  if (
    row.status !== terminal.type &&
    !(row.status === 'failed' && terminal.type === 'invocation_uncertain')
  )
    throw new Error('retirement_terminal_evidence_required');
  return { sharedHash: digest(meta), terminal };
}
function checkBinding(row: LockedReport, t: RetiredReportInput, epoch: number) {
  if (
    row.id !== t.runId ||
    row.tenant_id !== t.tenantId ||
    row.request_id !== t.requestId ||
    row.request_hash !== t.requestHash ||
    row.current_digest !== t.sourceDigest ||
    row.principal.actorId !== t.owner ||
    row.status !== t.terminalStatus ||
    row.report_epoch !== epoch
  )
    throw new Error('retirement_binding_mismatch');
}
async function apply(c: PoolClient, record: RetirementRecord) {
  const t = record.tombstone;
  const row = await lockRun(c, t.runId, t.tenantId);
  checkBinding(row, t, record.epoch);
  const proof = await staticProof(c, row);
  if (proof.sharedHash !== record.sharedHash || !equal(proof.terminal, record.terminal))
    throw new Error('retirement_binding_mismatch');
  const retained = (
    await c.query<{ id: string; type: string; at: number }>(
      "SELECT id::text,type,floor(extract(epoch FROM occurred_at)*1000)::double precision AS at FROM public.runtime_events WHERE run_id=$1 AND source_key='retention'",
      [row.id],
    )
  ).rows[0];
  const audit = (
    await c.query<{ principal: unknown; action: string }>(
      "SELECT principal,action FROM public.runtime_audit WHERE run_id=$1 AND source_key='retention'",
      [row.id],
    )
  ).rows[0];
  if ((row.input as { kind?: string }).kind === 'report-content-retired') {
    if (
      !equal(row.input, t) ||
      row.result !== null ||
      retained?.type !== 'report_content_retired' ||
      retained.id !== record.eventId ||
      retained.at !== t.retiredAt ||
      audit?.action !== 'report_content_retired' ||
      !equal(audit.principal, record.actor)
    )
      throw new Error('retirement_binding_mismatch');
    return false;
  }
  if (
    digest(row.input) !== t.inputDigest ||
    digest(row.result) !== record.resultDigest ||
    retained ||
    audit
  )
    throw new Error('retirement_binding_mismatch');
  await c.query('UPDATE public.runtime_runs SET input=$2,result=NULL WHERE id=$1', [row.id, t]);
  await c.query(
    "INSERT INTO public.runtime_events(id,run_id,source_key,type,occurred_at) VALUES($3,$1,'retention','report_content_retired',$2)",
    [row.id, new Date(t.retiredAt), record.eventId],
  );
  await c.query(
    "INSERT INTO public.runtime_audit(run_id,source_key,principal,action) VALUES($1,'retention',$2,'report_content_retired')",
    [row.id, record.actor],
  );
  return true;
}

async function verifyJournalCoverage(c: PoolClient, snapshot: RetirementSnapshot) {
  const rows = (
    await c.query<{ id: string; input: unknown }>(
      "SELECT id,input FROM public.runtime_runs WHERE execution_kind='document-report' AND input->>'kind'='report-content-retired'",
    )
  ).rows;
  if (
    rows.some(
      (row) =>
        !snapshot.records.some(
          (r) => r.tombstone.runId === row.id && equal(r.tombstone, row.input),
        ),
    )
  )
    throw new Error('retirement_journal_missing_intent');
}
/** Host-selected single terminal report, no application runner or API authority. */
type RetirementSelection = { tenantId: string; runId: string; terminalBefore: number };

export async function retireReport(
  owner: Store,
  journal: RetirementJournal,
  selection: RetirementSelection,
) {
  return retireReportForAuthority(owner, journal, selection);
}

async function retireReportForAuthority(
  owner: Store,
  journal: RetirementJournal,
  selection: RetirementSelection,
  expected?: RetirementAuthority,
) {
  requireStore(owner);
  tenantIdSchema.parse(selection.tenantId);
  id.parse(selection.runId);
  ms.parse(selection.terminalBefore);
  const binding = await owner.tx(authority);
  requireExpectedAuthority(binding, expected);
  const initial = await scopedSnapshot(journal, binding);
  await owner.tx(async (c) => {
    requireExpectedAuthority(await authority(c), binding);
    await verifyJournalCoverage(c, initial);
  });
  let record = initial.records.find((r) => r.tombstone.runId === selection.runId);
  if (record) {
    if (record.tombstone.tenantId !== selection.tenantId)
      throw new Error('retirement_binding_mismatch');
  } else {
    // Reuse the live Store's full report/result validation, then compare that
    // exact content and state under the run lock before deriving the intent.
    const live = await owner
      .getReportState(selection.runId, selection.tenantId)
      .catch((error: unknown) => {
        if (error instanceof z.ZodError) throw new Error('report_binding_invalid');
        throw error;
      });
    if (isRetiredReport(live)) throw new Error('retirement_journal_missing_intent');
    if (initial.records.length >= 1000) throw new Error('retirement_journal_capacity');
    record = await owner.tx(async (c) => {
      const current = await authority(c);
      if (!equal(current, binding)) throw new Error('retirement_journal_binding_mismatch');
      const row = await lockRun(c, selection.runId, selection.tenantId);
      if (
        row.status !== live.status ||
        row.request_id !== live.request_id ||
        row.request_hash !== live.request_hash ||
        row.current_digest !== live.current_digest ||
        !equal(row.principal, live.principal) ||
        row.report_epoch !== live.report_epoch ||
        !equal(row.input, live.input) ||
        !equal(row.result, live.result)
      )
        throw new Error('retirement_binding_mismatch');
      const proof = await staticProof(c, row);
      const expectedSharedHash = digest({
        workflow: 'document-report',
        owner: live.principal.actorId,
        command_hash: digest({
          version: 1,
          requestId: live.input.command.requestId,
          workflow: 'document-report',
          input: live.input.command.source,
        }),
      });
      if (proof.sharedHash !== expectedSharedHash) throw new Error('retirement_metadata_mismatch');
      const now = (
        await c.query<{ now: number }>(
          'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS now',
        )
      ).rows[0]!.now;
      if (
        proof.terminal.occurredAt > selection.terminalBefore ||
        selection.terminalBefore > now - (current.policy?.retention.retentionMs ?? 0)
      )
        throw new Error('retirement_not_eligible');
      const tombstone = retiredReportInput.parse({
        version: 1,
        kind: 'report-content-retired',
        runId: row.id,
        tenantId: row.tenant_id,
        requestId: row.request_id,
        requestHash: row.request_hash,
        owner: row.principal.actorId,
        sourceDigest: row.current_digest,
        inputDigest: digest(row.input),
        expiresAt: live.input.expiresAt,
        retiredAt: now,
        terminalStatus: row.status,
        ...(live.input.command.source.module ? { module: live.input.command.source.module } : {}),
      });
      // Reserve the real source sequence ID before journaling. Failed intents
      // can leave harmless gaps; exact restore never invents a historical ID.
      const eventId = (
        await c.query<{ id: string }>("SELECT nextval('public.runtime_events_id_seq')::text AS id")
      ).rows[0]!.id;
      return recordSchema.parse({
        tombstone,
        eventId,
        actor: {
          kind: 'maintenance-database-owner',
          databaseLogin: current.login,
          tenantId: row.tenant_id,
        },
        resultDigest: digest(row.result),
        epoch: row.report_epoch,
        ...proof,
      });
    });
    await journal.append(retirementAnchor(initial), record);
  }
  // The independently durable read-back must confirm the exact intent before
  // any content change; an uncertain append is retried through readLatest.
  const confirmed = await scopedSnapshot(journal, binding);
  if (
    !equal(confirmed.records.slice(0, initial.records.length), initial.records) ||
    record.actor.databaseLogin !== binding.login
  )
    throw new Error('retirement_journal_history_mismatch');
  if (!equal(confirmed.records.find((r) => r.tombstone.runId === selection.runId) ?? null, record))
    throw new Error('retirement_intent_unconfirmed');
  const applied = await owner.tx(async (c) => {
    const current = await authority(c);
    if (!equal(current, binding)) throw new Error('retirement_journal_binding_mismatch');
    return apply(c, record!);
  });
  return { applied, anchor: retirementAnchor(confirmed), tombstone: record.tombstone };
}

const batchLimit = 20;
const batchDuration = z.number().int().positive().max(scopedReportRetentionMaxMs);
const batchPosition = z.strictObject({
  at: ms,
  eventId: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((v) => /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n),
});
const batchCursor = z.strictObject({
  version: z.literal(1),
  tenantId: tenantIdSchema,
  journalId: id,
  scope: sha,
  retentionMs: batchDuration,
  terminalBefore: ms,
  after: batchPosition.nullable(),
});
export type RetirementBatchCursor = z.infer<typeof batchCursor>;
const batchSelection = z.strictObject({
  tenantId: tenantIdSchema,
  retentionMs: batchDuration,
  limit: z.number().int().min(1).max(batchLimit),
  cursor: batchCursor.optional(),
});
type BatchOutcome = { runId: string; outcome: 'retired' | 'already-retired' | 'deferred' };
const rowDefects = new Set([
  'run_not_found',
  'report_binding_invalid',
  'report_state_invalid',
  'report_source_digest_mismatch',
  'report_evidence_mismatch',
  'evidence_binding_invalid',
  'evidence_citation_invalid',
  'module_binding_invalid',
  'module_output_invalid',
  'retirement_report_not_found',
  'retirement_metadata_mismatch',
  'retirement_unsettled_work',
  'retirement_terminal_evidence_required',
  'retirement_binding_mismatch',
  'retirement_not_eligible',
]);

async function batchCandidates(c: PoolClient, cursor: RetirementBatchCursor, limit: number) {
  // This is only discovery. retireReport revalidates all metadata and
  // delivery proof under the row lock, including record content and result.
  return (
    await c.query<{ runId: string; at: number; eventId: string }>(
      `SELECT r.id AS "runId",floor(extract(epoch FROM e.occurred_at)*1000)::double precision AS at,e.id::text AS "eventId"
      FROM public.runtime_runs r JOIN public.runtime_events e ON e.run_id=r.id
      WHERE r.tenant_id=$1 AND r.execution_kind='document-report'
        AND r.status IN ('succeeded','failed','expired','cancelled')
        AND r.input->>'kind' IS DISTINCT FROM 'report-content-retired'
        AND (e.source_key='terminal' OR (e.source_key LIKE 'cancel/%' AND e.type='cancelled'))
        AND (e.type=r.status OR (e.type='invocation_uncertain' AND r.status='failed'))
        AND e.occurred_at IS NOT NULL
        AND (SELECT count(*) FROM public.runtime_events t WHERE t.run_id=r.id
          AND (t.source_key='terminal' OR (t.source_key LIKE 'cancel/%' AND t.type='cancelled')))=1
        AND floor(extract(epoch FROM e.occurred_at)*1000) BETWEEN 1 AND $2
        AND ($3::double precision IS NULL OR
          (floor(extract(epoch FROM e.occurred_at)*1000),e.id)>($3::double precision,$4::bigint))
        AND EXISTS(SELECT 1 FROM public.runtime_outbox o WHERE o.id='start/'||r.id::text
          AND o.kind='start' AND o.reference_id=r.id AND o.dispatched)
        AND NOT EXISTS(SELECT 1 FROM public.runtime_outbox o WHERE
          (o.id='start/'||r.id::text OR o.reference_id IN (SELECT id FROM public.runtime_cancellations WHERE run_id=r.id))
          AND (NOT o.dispatched OR o.delivery_status NOT IN ('applied','rejected','failed')))
        AND NOT EXISTS(SELECT 1 FROM public.runtime_effects WHERE run_id=r.id
          UNION ALL SELECT 1 FROM public.runtime_proposals WHERE run_id=r.id
          UNION ALL SELECT 1 FROM public.runtime_decisions WHERE run_id=r.id
          UNION ALL SELECT 1 FROM public.runtime_revisions WHERE run_id=r.id
          UNION ALL SELECT 1 FROM public.runtime_reconciliations WHERE run_id=r.id)
      ORDER BY at,e.id LIMIT $5`,
      [
        cursor.tenantId,
        cursor.terminalBefore,
        cursor.after?.at ?? null,
        cursor.after?.eventId ?? null,
        limit,
      ],
    )
  ).rows;
}

/**
 * Explicit host maintenance page, no scheduler. The caller owns a trusted
 * cursor and retention policy. Restart without a cursor after completion or
 * an error: a new pass revisits deferred rows and newly settled deliveries.
 */
type RetirementBatchSelection = {
  tenantId: string;
  retentionMs: number;
  limit: number;
  cursor?: RetirementBatchCursor;
};

export async function retireReportBatch(
  owner: Store,
  journal: RetirementJournal,
  selection: RetirementBatchSelection,
) {
  return retireReportBatchForAuthority(owner, journal, selection);
}

async function retireReportBatchForAuthority(
  owner: Store,
  journal: RetirementJournal,
  selection: RetirementBatchSelection,
  expectedAuthority?: RetirementAuthority,
) {
  requireStore(owner);
  const options = batchSelection.safeParse(selection);
  if (!options.success) throw new Error('retirement_batch_selection_invalid');
  const { tenantId, retentionMs, limit, cursor: supplied } = options.data;
  try {
    const binding = await owner.tx(authority);
    requireExpectedAuthority(binding, expectedAuthority);
    if (binding.policy && retentionMs !== binding.policy.retention.retentionMs)
      throw new Error('retirement_batch_policy_mismatch');
    const initial = await scopedSnapshot(journal, binding);
    const { cursor, pending } = await owner.tx(async (c) => {
      const current = await authority(c);
      if (!equal(current, binding)) throw new Error('retirement_journal_binding_mismatch');
      const now = (
        await c.query<{ now: number }>(
          'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS now',
        )
      ).rows[0]!.now;
      const latestCutoff = now - retentionMs;
      if (latestCutoff <= 0) throw new Error('retirement_batch_selection_invalid');
      const cursor: RetirementBatchCursor = supplied ?? {
        version: 1,
        tenantId,
        journalId: binding.journalId,
        scope: binding.scope,
        retentionMs,
        terminalBefore: latestCutoff,
        after: null,
      };
      if (
        cursor.tenantId !== tenantId ||
        cursor.journalId !== binding.journalId ||
        cursor.scope !== binding.scope ||
        cursor.retentionMs !== retentionMs ||
        cursor.terminalBefore > latestCutoff ||
        (cursor.after && cursor.after.at > cursor.terminalBefore)
      )
        throw new Error('retirement_batch_cursor_invalid');
      await verifyJournalCoverage(c, initial);
      // The journal has a hard 1,000-record limit. Verify already applied
      // tenant records in the same transaction; select pending work before
      // allowing any new intent, regardless of the current retention cutoff.
      const pending: RetirementRecord[] = [];
      for (const record of initial.records) {
        if (record.tombstone.tenantId !== tenantId) continue;
        const row = await lockRun(c, record.tombstone.runId, tenantId);
        if ((row.input as { kind?: string }).kind === 'report-content-retired') {
          // apply is exact and returns false on already retired content.
          if (await apply(c, record)) throw new Error('retirement_binding_mismatch');
        } else pending.push(record);
      }
      return { cursor, pending };
    });
    const outcomes: BatchOutcome[] = [];
    let expected = initial;
    // CAS protects concurrent writers after the first read. Also reject a
    // changed head before beginning another attempt: it might contain a new
    // unapplied intent that was not in the initial pending selection.
    const checkedJournal = () => {
      let first = true,
        touched = false;
      return {
        touched: () => touched,
        adapter: {
          async readLatest() {
            try {
              const latest = await scopedSnapshot(journal, binding);
              if (first && !equal(latest, expected))
                throw new Error('retirement_journal_history_mismatch');
              first = false;
              return latest;
            } catch (error) {
              touched = true;
              throw error;
            }
          },
          async append(anchor: RetirementAnchor, record: RetirementRecord) {
            touched = true;
            await journal.append(anchor, record);
          },
        },
      };
    };
    // An intent is already an authoritative durable authorization, even if the
    // host subsequently lengthened the policy. Never create a new journal entry
    // before every pending intent for this tenant is reconciled.
    for (const record of pending.slice(0, limit)) {
      const result = await retireReportForAuthority(
        owner,
        checkedJournal().adapter,
        {
          tenantId,
          runId: record.tombstone.runId,
          terminalBefore: cursor.terminalBefore,
        },
        binding,
      );
      if (!equal(result.anchor, retirementAnchor(expected)))
        throw new Error('retirement_journal_history_mismatch');
      outcomes.push({
        runId: record.tombstone.runId,
        outcome: result.applied ? 'retired' : 'already-retired',
      });
    }
    if (pending.length) {
      // Keep discovery independent of any replayed journal intent.
      return { outcomes, nextCursor: cursor, terminalBefore: cursor.terminalBefore };
    }
    const candidates = await owner.tx(async (c) => {
      if (!equal(await authority(c), binding))
        throw new Error('retirement_journal_binding_mismatch');
      return batchCandidates(c, cursor, limit + 1);
    });
    let after = cursor.after;
    for (const candidate of candidates.slice(0, limit)) {
      const { runId, at, eventId } = candidate;
      const attempt = checkedJournal();
      try {
        const result = await retireReportForAuthority(
          owner,
          attempt.adapter,
          {
            tenantId,
            runId,
            terminalBefore: cursor.terminalBefore,
          },
          binding,
        );
        outcomes.push({ runId, outcome: result.applied ? 'retired' : 'already-retired' });
        const latest = await scopedSnapshot(journal, binding);
        if (
          latest.records.length !== expected.records.length + 1 ||
          !equal(latest.records.slice(0, expected.records.length), expected.records) ||
          !equal(retirementAnchor(latest), result.anchor)
        )
          throw new Error('retirement_journal_history_mismatch');
        expected = latest;
      } catch (error) {
        // Only recognized row defects before any journal mutation can be
        // deferred. Unknown append/commit/SQL failures stop the page.
        if (
          attempt.touched() ||
          !(error instanceof Error) ||
          ('code' in error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) ||
          !rowDefects.has(error.message)
        )
          throw error;
        const latest = await scopedSnapshot(journal, binding);
        if (!equal(latest, expected) || latest.records.some((r) => r.tombstone.runId === runId))
          throw error;
        outcomes.push({ runId, outcome: 'deferred' });
      }
      after = batchPosition.parse({ at, eventId });
    }
    return {
      outcomes,
      nextCursor: candidates.length > limit ? { ...cursor, after } : null,
      terminalBefore: cursor.terminalBefore,
    };
  } catch (error) {
    // Expose fixed failure categories only; never report adapter/DB errors or
    // content. Durable partial work is discovered by the next fresh pass.
    throw new Error(retirementBatchErrorCode(error));
  }
}

const retirementBatchErrorCodes = new Set([
  'retirement_owner_required',
  'retirement_batch_selection_invalid',
  'retirement_batch_cursor_invalid',
  'retirement_batch_policy_mismatch',
  'runtime_production_policy_invalid',
  'runtime_production_policy_binding_mismatch',
  'retirement_journal_capacity',
  'retirement_journal_binding_required',
  'retirement_journal_binding_mismatch',
]);
function retirementBatchErrorCode(error: unknown) {
  return error instanceof Error && retirementBatchErrorCodes.has(error.message)
    ? error.message
    : 'retirement_batch_blocked';
}

const retirementScheduleSelection = z
  .strictObject({
    tenants: z
      .array(z.strictObject({ tenantId: tenantIdSchema, cursor: batchCursor.optional() }))
      .min(1)
      .max(100),
    retentionMs: batchDuration,
    pageLimit: z.number().int().min(1).max(batchLimit),
    rounds: z.number().int().min(1).max(100),
    intervalMs: z.number().int().min(100).max(86400000),
  })
  .refine(
    (value) =>
      new Set(value.tenants.map((tenant) => tenant.tenantId)).size === value.tenants.length,
  );

export type RetirementScheduleSelection = z.input<typeof retirementScheduleSelection>;
export type RetirementScheduleObservation = { tenantId: string; round: number } & (
  | {
      status: 'completed';
      retired: number;
      alreadyRetired: number;
      deferred: number;
      hasNextPage: boolean;
    }
  | { status: 'failed'; completion: 'uncertain'; restartPass: true; code: string }
);
const retirementScheduleLock = "hashtextextended('isnt-report-retirement-schedule-v1',0)";
async function verifyScheduleLease(client: PoolClient, expectedPid: number) {
  const result = await client.query<{ pid: number; held: boolean }>(
    `SELECT pg_backend_pid() AS pid, EXISTS(SELECT 1 FROM pg_locks
      WHERE locktype='advisory' AND granted AND pid=pg_backend_pid()
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND classid=((${retirementScheduleLock}>>32)&4294967295)::oid
      AND objid=(${retirementScheduleLock}&4294967295)::oid
      AND objsubid=1) AS held`,
  );
  const row = result.rows[0];
  if (row?.pid !== expectedPid || row?.held !== true)
    throw new Error('retirement_schedule_lease_lost');
}
const fatalSchedulePageErrors = new Set([
  'retirement_owner_required',
  'retirement_batch_policy_mismatch',
  'runtime_production_policy_invalid',
  'runtime_production_policy_binding_mismatch',
  'retirement_journal_binding_required',
  'retirement_journal_binding_mismatch',
]);

/**
 * Optional host-scheduled, bounded maintenance window. One page per tenant per
 * round; return trusted cursors for the next window. Run only in a dedicated
 * authenticated maintenance process. Never start from API or workflow startup.
 */
export async function runReportRetirementSchedule(
  owner: Store,
  journal: RetirementJournal,
  selection: RetirementScheduleSelection,
  signal: AbortSignal,
  observe: (page: RetirementScheduleObservation) => void | Promise<void>,
) {
  requireStore(owner);
  const parsed = retirementScheduleSelection.safeParse(selection);
  if (!parsed.success || typeof observe !== 'function')
    throw new Error('retirement_schedule_invalid');
  const { tenants, retentionMs, pageLimit, rounds, intervalMs } = parsed.data;
  signal.throwIfAborted();
  const binding = await owner.tx(authority).catch(() => {
    throw new Error('retirement_schedule_authority_invalid');
  });
  if (!binding.policy || binding.policy.retention.retentionMs !== retentionMs)
    throw new Error('retirement_schedule_policy_required');
  signal.throwIfAborted();

  // Fence competing scheduler windows, never the independent journal. A
  // process or connection crash releases this session lock. If a page was in
  // flight, the existing journal CAS and retirement recovery remain authoritative.
  const lease = await owner.pool.connect().catch(() => {
    throw new Error('retirement_schedule_lease_unavailable');
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  let leaseLost = false,
    locked = false,
    completedRounds = 0,
    leaseBackend = 0,
    nextTenantIndex = 0;
  let failure: { error: unknown } | undefined;
  let cleanupFailed = false;
  const onLeaseError = () => {
    leaseLost = true;
    stop();
  };
  lease.on('error', onLeaseError);
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) stop();
    controller.signal.throwIfAborted();
    const result = await lease
      .query<{ pid: number; locked: boolean }>(
        `SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(${retirementScheduleLock}) AS locked`,
      )
      .catch(() => {
        throw new Error('retirement_schedule_lease_unavailable');
      });
    locked = result.rows[0]?.locked === true;
    if (!locked) throw new Error('retirement_schedule_already_running');
    leaseBackend = result.rows[0]!.pid;
    if (!Number.isInteger(leaseBackend) || leaseBackend < 1)
      throw new Error('retirement_schedule_lease_lost');
    for (let round = 1; round <= rounds && !controller.signal.aborted; round++) {
      let pagesObserved = 0;
      for (const tenant of tenants) {
        if (controller.signal.aborted) break;
        // Verify the original server session and granted lock before every
        // page, not just the client socket's liveness.
        try {
          await verifyScheduleLease(lease, leaseBackend);
        } catch {
          onLeaseError();
          break;
        }
        if (controller.signal.aborted) break;

        let result: Awaited<ReturnType<typeof retireReportBatch>>;
        try {
          result = await retireReportBatchForAuthority(
            owner,
            journal,
            {
              tenantId: tenant.tenantId,
              retentionMs,
              limit: pageLimit,
              ...(tenant.cursor ? { cursor: tenant.cursor } : {}),
            },
            binding,
          );
        } catch (error) {
          // A page may have committed an independent intent. Restart its pass
          // from fresh discovery rather than advancing an unconfirmed cursor.
          delete tenant.cursor;
          const code = retirementBatchErrorCode(error);
          await observe({
            tenantId: tenant.tenantId,
            round,
            status: 'failed',
            completion: 'uncertain',
            restartPass: true,
            code,
          });
          pagesObserved++;
          nextTenantIndex = (nextTenantIndex + 1) % tenants.length;
          if (fatalSchedulePageErrors.has(code))
            throw new Error('retirement_schedule_authority_lost');
          continue;
        }
        if (result.nextCursor) tenant.cursor = result.nextCursor;
        else delete tenant.cursor;
        await observe({
          tenantId: tenant.tenantId,
          round,
          status: 'completed',
          retired: result.outcomes.filter((entry) => entry.outcome === 'retired').length,
          alreadyRetired: result.outcomes.filter((entry) => entry.outcome === 'already-retired')
            .length,
          deferred: result.outcomes.filter((entry) => entry.outcome === 'deferred').length,
          hasNextPage: Boolean(result.nextCursor),
        });
        pagesObserved++;
        nextTenantIndex = (nextTenantIndex + 1) % tenants.length;
      }
      if (pagesObserved === tenants.length) completedRounds = round;
      if (controller.signal.aborted) break;
      if (round < rounds) {
        await pause(intervalMs, undefined, { signal: controller.signal }).catch((error) => {
          if (!controller.signal.aborted || error?.name !== 'AbortError') throw error;
        });
      }
    }
    if (leaseLost) throw new Error('retirement_schedule_lease_lost');
  } catch (error) {
    failure = { error };
  } finally {
    signal.removeEventListener('abort', stop);
    // Discard this dedicated client even after an acknowledged unlock so
    // uncertain lease state can never leak into another pooled operation.
    try {
      if (locked && !leaseLost) {
        await verifyScheduleLease(lease, leaseBackend);
        const unlocked = await lease.query<{ unlocked: boolean }>(
          `SELECT pg_advisory_unlock(${retirementScheduleLock}) AS unlocked`,
        );
        cleanupFailed = unlocked.rows[0]?.unlocked !== true;
      }
    } catch {
      cleanupFailed = true;
    } finally {
      try {
        lease.release(true);
      } catch {
        cleanupFailed = true;
      }
      lease.removeListener('error', onLeaseError);
    }
  }
  if (cleanupFailed && failure)
    throw new AggregateError(
      [failure.error, new Error('retirement_schedule_lease_cleanup_failed')],
      'retirement_schedule_failed_and_cleanup_unconfirmed',
    );
  if (failure) throw failure.error;
  if (cleanupFailed || leaseLost) throw new Error('retirement_schedule_lease_lost');
  return {
    completedRounds,
    stopped: controller.signal.aborted,
    tenants: [...tenants.slice(nextTenantIndex), ...tenants.slice(0, nextTenantIndex)],
  };
}

/**
 * Offline restore primitive. Host must keep ingress, dispatcher and workers
 * stopped while reconciling, and hold an authenticated journal writer freeze
 * from acquisition of expectedHead through activation of the restored runtime.
 * This function checks the lease and other DB logins; it cannot supervise an
 * external deployment or itself ensure service startup obeys the host gate.
 * Missing/active/mismatched rows fail the entire restore.
 */
export async function reconcileRetirementJournal(
  owner: Store,
  journal: FrozenRetirementJournal,
  expectedHead: RetirementAnchor,
) {
  requireStore(owner);
  anchorSchema.parse(expectedHead);
  await journal.assertFrozen(expectedHead);
  const binding = await owner.tx(authority);
  const snapshot = await scopedSnapshot(journal, binding);
  if (!equal(retirementAnchor(snapshot), expectedHead))
    throw new Error('retirement_journal_head_mismatch');
  const restored = await owner.tx(async (c) => {
    await journal.assertFrozen(expectedHead);
    const current = await authority(c);
    if (!equal(current, binding)) throw new Error('retirement_journal_binding_mismatch');
    const active = await c.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND usename<>current_user",
    );
    if (active.rowCount) throw new Error('retirement_restore_requires_offline_runtime');
    let applied = 0;
    for (const r of snapshot.records) if (await apply(c, r)) applied++;
    // A restore that already carries retirement rows must not silently accept
    // an incomplete journal even if its supplied anchor matches a stale prefix.
    await verifyJournalCoverage(c, snapshot);
    // In this offline restore only, advance the sequence past all imported
    // source IDs. Never rewind it, or synthesize an ID from an old backup.
    const largest = snapshot.records.reduce(
      (max, r) => (BigInt(r.eventId) > max ? BigInt(r.eventId) : max),
      0n,
    );
    const { last_value: last, is_called: called } = (
      await c.query<{ last_value: string; is_called: boolean }>(
        'SELECT last_value::text,is_called FROM public.runtime_events_id_seq',
      )
    ).rows[0]!;
    if (largest > BigInt(last) || (largest > 0n && largest === BigInt(last) && !called))
      await c.query("SELECT setval('public.runtime_events_id_seq',$1::bigint,true)", [
        largest.toString(),
      ]);

    await journal.assertFrozen(expectedHead);
    return { applied, anchor: expectedHead, restoredBy: current.login };
  });
  await journal.assertFrozen(expectedHead);
  if (!equal(retirementAnchor(await scopedSnapshot(journal, binding)), expectedHead))
    throw new Error('retirement_journal_head_changed');
  return restored;
}
