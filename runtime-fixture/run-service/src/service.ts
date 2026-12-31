import type { ReviewedCapabilityRegistry } from '../../src/reviewed-capabilities';
import { checkModuleResult, type ReportRegistry } from '../../src/report-modules';
import { z } from 'zod';
import type {
  CommandReceipt,
  CommandResult,
  ReportReceipt,
  RunReceipt,
  RunSnapshot,
  ScopedRunPage,
  ScopedRunSnapshot,
} from '../client.mjs';
import {
  BoundaryError,
  digest,
  boundReceipt,
  requireRole,
  reviewCommand,
  reviseCommand,
  capabilityRevision,
  isCapabilityInput,
  validateReviewedInput,
  validateCapabilityContinuity,
  reconcileCommand,
  cancelCommand,
  reviewedEffectOutcome,
  type Principal,
  type ReviewedWorkflowInput,
  type ReviewedReconciliationResult,
} from '../../src/contracts';
import { fixtures, operatorCommand, type OperatorView } from '../../src/operator-contracts';
import { OperatorStore } from '../../src/operator-store';
import { Store, isRetiredReport } from '../../src/store';
import { validateReport } from '../../src/document-report';
import {
  definitionFor,
  definitionForExecution,
  definitionForSubmission,
  definitionsFor,
  permitsScopedCommand,
  submitCommand,
  type SubmitCommand,
  type WorkflowDefinition,
} from '../../src/definitions';
export { submitCommand, type SubmitCommand } from '../../src/definitions';
type Metadata = {
  workflow: SubmitCommand['workflow'];
  owner: string;
  command_hash: string;
  has_operator_item?: boolean;
};
export type BuiltinAdmission = 'synthetic-update' | 'document-report';
export class RunService {
  readonly operator: OperatorStore;
  constructor(
    readonly store: Store,
    readonly modules?: ReportRegistry,
    readonly capabilities?: ReviewedCapabilityRegistry,
    private readonly builtins?: readonly BuiltinAdmission[],
  ) {
    this.operator = new OperatorStore(store);
    if (capabilities) store.registerReviewedCapabilities(capabilities);
  }
  private requireBuiltin(name: BuiltinAdmission | 'document-review') {
    if (this.builtins && (name === 'document-review' || !this.builtins.includes(name)))
      throw new BoundaryError(403, 'workflow_denied');
  }
  async init() {
    await this.store.init();
    if (this.store.profile !== 'scoped') await this.operator.init();
    await this.store.db.query(
      'CREATE TABLE IF NOT EXISTS shared_runs(run_id uuid PRIMARY KEY REFERENCES runtime_runs(id),workflow text NOT NULL,owner text NOT NULL,command_hash text NOT NULL)',
    );
  }
  async meta(id: string, p: Principal) {
    const row = await this.store.getExecution(id, p.tenantId);
    const scoped = this.store.profile === 'scoped';
    const operatorBinding = scoped
      ? ''
      : ',EXISTS(SELECT 1 FROM operator_items WHERE run_id=shared_runs.run_id) AS has_operator_item';
    const m = (
      await this.store.db.query<Metadata>(
        'SELECT workflow,owner,command_hash' +
          operatorBinding +
          ' FROM shared_runs WHERE run_id=$1',
        [id],
      )
    ).rows[0];
    if (!m) throw new BoundaryError(404, scoped ? 'run_not_found' : 'shared_run_not_found');
    const definition = definitionFor(this.store.profile, m.workflow);
    if (
      !definition ||
      (row.execution_kind === 'reviewed-effect' &&
        (definition.workflow === 'reviewed-capability') !== isCapabilityInput(row.input)) ||
      definition.executionKind !== row.execution_kind ||
      m.owner !== row.principal.actorId ||
      (scoped && p.role === 'runner' && m.owner !== p.actorId) ||
      (!scoped &&
        (typeof m.has_operator_item !== 'boolean' ||
          definitionForExecution(this.store.profile, row.execution_kind, m.has_operator_item) !==
            definition))
    )
      throw new BoundaryError(404, 'run_not_found');
    return { ...m, definition };
  }
  /** Keep shared admission metadata consistent with the native execution route. */
  async verifyDispatchDefinition(id: string, definition: WorkflowDefinition, owner: string) {
    const row = (
      await this.store.db.query<Pick<Metadata, 'workflow' | 'owner'>>(
        'SELECT workflow,owner FROM shared_runs WHERE run_id=$1',
        [id],
      )
    ).rows[0];
    if (!row || row.workflow !== definition.workflow || row.owner !== owner)
      throw new BoundaryError(403, 'workflow_denied');
  }
  async list(p: Principal, after?: string): Promise<ScopedRunPage> {
    if (this.store.profile !== 'scoped') throw new BoundaryError(404, 'not_found');
    const policy = definitionsFor('scoped').map((definition) => ({
      workflow: definition.workflow,
      definition: definition.id,
      execution_kind: definition.executionKind,
      requires_proposal: definition.policy.requiresProposal,
    }));
    const { rows } = await this.store.db.query<ScopedRunPage['runs'][number]>(
      `SELECT r.id,
      d.definition,
      COALESCE(r.input->'command'->'source'->'module',r.input->'module') AS module,
      CASE WHEN r.execution_kind='document-report' AND r.input->>'kind'='report-content-retired' THEN true END AS "contentRetired",
      CASE r.status WHEN 'admitted' THEN 'queued' WHEN 'approved' THEN 'running' WHEN 'processing' THEN 'running'
        WHEN 'unknown_external_result' THEN 'unknown' WHEN 'rejected' THEN 'refused'
        WHEN 'expired' THEN 'refused' ELSE r.status END AS status,
      p.input->>'operationId' AS "operationId",(r.input->>'expiresAt')::double precision AS "expiresAt"
      FROM runtime_runs r JOIN shared_runs s ON s.run_id=r.id
      JOIN jsonb_to_recordset($5::jsonb) AS d(workflow text,definition text,execution_kind text,requires_proposal boolean)
        ON d.workflow=s.workflow AND d.execution_kind=r.execution_kind
      LEFT JOIN runtime_proposals p ON p.run_id=r.id AND p.digest=r.current_digest
      WHERE r.tenant_id=$1 AND (NOT d.requires_proposal OR p.digest IS NOT NULL)
        AND (r.execution_kind<>'reviewed-effect' OR (d.workflow='reviewed-capability')=(r.input->>'version'='2'))
        AND (($2='runner' AND s.owner=$3) OR ($2='reviewer' AND s.owner<>$3))
        AND ($4::uuid IS NULL OR r.id>$4::uuid)
      ORDER BY r.id LIMIT 26`,
      [p.tenantId, p.role, p.actorId, after ?? null, JSON.stringify(policy)],
    );
    const runs = await Promise.all(
      rows.slice(0, 25).map(async ({ operationId, module, contentRetired, ...row }) => {
        if (contentRetired && !isRetiredReport(await this.store.getReportState(row.id, p.tenantId)))
          throw new Error('report_retirement_binding_invalid');
        return {
          ...row,
          ...(module ? { module } : {}),
          ...(contentRetired ? { contentRetired } : {}),
          ...(operationId ? { operationId } : {}),
        };
      }),
    );
    return { version: 1, runs, ...(rows.length > 25 ? { nextCursor: runs[24]!.id } : {}) };
  }
  async submit(
    p: Principal,
    command: Exclude<SubmitCommand, { workflow: 'document-report' }>,
    checkAccess?: () => void,
  ): Promise<{ created: boolean; receipt: RunReceipt }>;
  async submit(
    p: Principal,
    command: Extract<SubmitCommand, { workflow: 'document-report' }>,
    checkAccess?: () => void,
  ): Promise<{ created: boolean; receipt: ReportReceipt }>;
  async submit(
    p: Principal,
    command: SubmitCommand,
    checkAccess?: () => void,
  ): Promise<{ created: boolean; receipt: RunReceipt | ReportReceipt }>;
  async submit(
    p: Principal,
    command: SubmitCommand,
    checkAccess?: () => void,
  ): Promise<{ created: boolean; receipt: RunReceipt | ReportReceipt }> {
    requireRole(p, 'runner');
    command = submitCommand.parse(command);
    const definition = definitionForSubmission(this.store.profile, command);
    if (command.workflow === 'document-report') {
      const result = await this.store.admitReport(
        p,
        {
          version: 1,
          type: 'run.document-report',
          requestId: command.requestId,
          source: command.input,
        },
        async (c, input) => {
          await c.query('INSERT INTO shared_runs VALUES($1,$2,$3,$4)', [
            input.runId,
            command.workflow,
            p.actorId,
            digest(command),
          ]);
        },
        checkAccess,
        command.input.module
          ? (input) => {
              if (!this.modules) throw new BoundaryError(403, 'report_module_denied');
              return this.modules.resolveContext(input);
            }
          : undefined,
        command.input.module ? undefined : () => this.requireBuiltin('document-report'),
      );
      if (!result.created && result.input.kind === 'document-report' && command.input.module) {
        if (!this.modules) throw new BoundaryError(403, 'report_module_denied');
        this.modules.resolve(p.tenantId, command.input.module, command.input);
      }
      const meta = await this.meta(result.input.runId, p);
      if (
        meta.owner !== p.actorId ||
        meta.command_hash !== digest(command) ||
        meta.workflow !== command.workflow
      )
        throw new BoundaryError(409, 'request_conflict');
      const id = result.input.runId;
      return {
        created: result.created,
        receipt: {
          version: 1,
          id,
          definition: definition.id,
          ...(command.input.module ? { module: command.input.module } : {}),
          links: {
            self: '/v1/runs/' + id,
            events: '/v1/runs/' + id + '/events',
            commands: '/v1/runs/' + id + '/commands',
          },
        },
      };
    }
    if (command.workflow === 'reviewed-capability') {
      if (!this.capabilities) throw new BoundaryError(403, 'reviewed_capability_denied');
      const result = await this.store.admitCapability(
        p,
        {
          version: 1,
          type: 'run.reviewed-capability',
          requestId: command.requestId,
          ...command.input,
        },
        async (c, input) => {
          await c.query('INSERT INTO shared_runs VALUES($1,$2,$3,$4)', [
            input.runId,
            command.workflow,
            p.actorId,
            digest(command),
          ]);
        },
        checkAccess,
      );
      const meta = await this.meta(result.input.runId, p);
      if (
        meta.owner !== p.actorId ||
        meta.command_hash !== digest(command) ||
        meta.workflow !== command.workflow
      )
        throw new BoundaryError(409, 'request_conflict');
      const id = result.input.runId;
      return {
        created: result.created,
        receipt: {
          version: 1,
          id,
          definition: definition.id,
          operationId: result.input.operationId,
          links: {
            self: '/v1/runs/' + id,
            events: '/v1/runs/' + id + '/events',
            commands: '/v1/runs/' + id + '/commands',
          },
        },
      };
    }
    const f = command.workflow === 'document-review' ? fixtures[command.input.fixture] : undefined;
    const value = command.workflow === 'synthetic-update' ? command.input.value : f!.value;
    const scenario = command.workflow === 'synthetic-update' ? command.input.scenario : 'normal';
    const result = await this.store.admit(
      p,
      {
        version: 1,
        type: 'run.synthetic-update',
        requestId: command.requestId,
        recordId: 'record-001',
        value,
        safety: 'idempotent',
        scenario,
      },
      async (c, input) => {
        await c.query('INSERT INTO shared_runs VALUES($1,$2,$3,$4)', [
          input.runId,
          command.workflow,
          p.actorId,
          digest(command),
        ]);
        if (command.workflow === 'document-review') {
          const evidence = [...f!.evidence],
            initial = {
              title: f!.title,
              evidence,
              inputDigest: digest({ document: value, evidence }),
            };
          await c.query(
            'INSERT INTO operator_items(run_id,tenant_id,batch_id,fixture,create_hash,initial_input) VALUES($1,$2,$1,$3,$4,$5)',
            [input.runId, p.tenantId, command.input.fixture, digest(command), initial],
          );
        }
      },
      checkAccess,
      () => this.requireBuiltin(command.workflow),
    );
    const meta = await this.meta(result.input.runId, p);
    if (
      meta.owner !== p.actorId ||
      meta.command_hash !== digest(command) ||
      meta.workflow !== command.workflow
    )
      throw new BoundaryError(409, 'request_conflict');
    return {
      created: result.created,
      receipt: {
        version: 1,
        id: result.input.runId,
        definition: meta.definition.id,
        operationId: result.input.operationId,
        links: {
          self: '/v1/runs/' + result.input.runId,
          events: '/v1/runs/' + result.input.runId + '/events',
          commands: '/v1/runs/' + result.input.runId + '/commands',
        },
      },
    };
  }
  async snapshot(id: string, p: Principal): Promise<RunSnapshot | ScopedRunSnapshot> {
    const meta = await this.meta(id, p);
    if (meta.definition.policy.effect === 'read-only') {
      const row = await this.store.getReportState(id, p.tenantId);
      const status =
        row.status === 'admitted'
          ? 'queued'
          : row.status === 'processing'
            ? 'running'
            : row.status === 'expired'
              ? 'refused'
              : row.status;
      if (isRetiredReport(row))
        return {
          version: 1,
          id,
          definition: meta.definition.id,
          status,
          terminal: true,
          contentRetired: true,
          ...(row.input.module ? { module: row.input.module } : {}),
          expiresAt: row.input.expiresAt,
        };
      const module = row.input.command.source.module;
      let outcome: ScopedRunSnapshot['outcome'];
      if (module && row.result) {
        const result = checkModuleResult(row.input, row.result);
        if (result.status === 'module_completed') {
          if (!this.modules) throw new BoundaryError(403, 'report_module_denied');
          this.modules.validate(row.input, result);
          outcome = { kind: 'module-report', report: result };
        } else outcome = { kind: 'refusal', reason: result.reason };
      } else if (row.status === 'succeeded')
        outcome = { kind: 'document-report', report: validateReport(row.input, row.result) };
      else if (row.status === 'expired' || row.status === 'cancelled')
        outcome = { kind: 'refusal', reason: row.status };
      const cancellable = await this.store.canCancel(row, p);
      return {
        version: 1,
        id,
        definition: meta.definition.id,
        ...(module ? { module } : {}),
        status,
        terminal: ['succeeded', 'expired', 'cancelled', 'failed'].includes(row.status),
        ...(outcome ? { outcome } : {}),
        ...(cancellable ? { canCancel: true, cancelDigest: row.current_digest } : {}),
        expiresAt: row.input.expiresAt,
      };
    }
    const base = await this.store.snapshot(id, p),
      row =
        meta.definition.workflow === 'reviewed-capability'
          ? await this.store.getReviewed(id, p.tenantId)
          : await this.store.get(id, p.tenantId);
    const view =
      this.store.profile === 'scoped'
        ? undefined
        : (
            await this.store.db.query<{ view: OperatorView | null }>(
              'SELECT view FROM operator_items WHERE run_id=$1',
              [id],
            )
          ).rows[0]?.view;
    if (meta.definition.workflow === 'reviewed-capability') {
      const proposal = (
        await this.store.db.query<{ input: ReviewedWorkflowInput }>(
          'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [id, base.proposalDigest],
        )
      ).rows[0]?.input;
      if (!proposal || !isCapabilityInput(proposal)) throw new Error('proposal_binding_invalid');
      await this.store.verifyCapability(proposal, false);
    }
    const effect = base.result == null ? undefined : reviewedEffectOutcome.parse(base.result);
    if (effect?.status === 'succeeded') {
      const proposal = (
        await this.store.db.query(
          'SELECT input FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [id, base.proposalDigest],
        )
      ).rows[0]!.input;
      if (isCapabilityInput(proposal)) {
        this.store.validateReviewedReceipt(proposal, effect.receipt);
      } else boundReceipt(proposal, effect.receipt);
    }
    const awaiting =
      meta.definition.policy.review === 'operator'
        ? Boolean(view && ['ready', 'needs_evidence'].includes(view.state))
        : base.status === 'awaiting_review';
    const status =
      effect?.status === 'succeeded'
        ? 'succeeded'
        : effect?.status === 'unknown_external_result'
          ? 'unknown'
          : base.status === 'cancelled'
            ? 'cancelled'
            : view?.state === 'rejected' || ['rejected', 'expired'].includes(base.status)
              ? 'refused'
              : base.status === 'failed'
                ? 'failed'
                : awaiting
                  ? 'awaiting_review'
                  : base.status === 'admitted'
                    ? 'queued'
                    : 'running';
    const outcome =
      effect?.status === 'succeeded'
        ? { kind: 'effect-receipt' as const, receipt: effect.receipt }
        : status === 'unknown'
          ? { kind: 'unknown' as const }
          : status === 'cancelled'
            ? { kind: 'refusal' as const, reason: 'cancelled' }
            : status === 'refused'
              ? {
                  kind: 'refusal' as const,
                  reason: base.status === 'expired' ? 'expired' : 'review_rejected',
                }
              : status === 'failed' && base.roleRevoked
                ? { kind: 'refusal' as const, reason: 'role_revoked' }
                : undefined;
    let scopedReview;
    if (this.store.profile === 'scoped' && awaiting) {
      const proposal = (
        await this.store.db.query<{ input: ReviewedWorkflowInput; revision: number }>(
          'SELECT input,revision FROM runtime_proposals WHERE run_id=$1 AND digest=$2',
          [id, base.proposalDigest],
        )
      ).rows[0];
      if (
        !proposal ||
        proposal.revision !== base.proposalRevision ||
        proposal.input.proposalDigest !== base.proposalDigest ||
        proposal.input.operationId !== base.operationId ||
        proposal.input.effect.operationId !== base.operationId ||
        proposal.input.tenantId !== p.tenantId ||
        proposal.input.effect.tenantId !== p.tenantId ||
        digest(proposal.input.effect) !== base.proposalDigest
      )
        throw new Error('proposal_binding_invalid');
      validateReviewedInput(proposal.input);
      const common = {
        tenantId: proposal.input.tenantId,
        proposalDigest: base.proposalDigest,
        proposalRevision: proposal.revision,
        operationId: base.operationId,
      };
      if (isCapabilityInput(proposal.input)) {
        validateCapabilityContinuity(row.input, proposal.input);
        const {
          capability,
          destinationBindingDigest,
          resource,
          args,
          evidence,
          contextDigest,
          citations,
        } = proposal.input.effect;
        scopedReview = {
          kind: 'capability-review' as const,
          ...common,
          capability,
          destinationBindingDigest,
          resource,
          args,
          ...(evidence ? { evidence, contextDigest: contextDigest! } : {}),
          ...(citations ? { citations } : {}),
        };
      } else {
        const { effect } = proposal.input;
        scopedReview = {
          kind: 'review' as const,
          ...common,
          recordId: effect.recordId,
          value: effect.value,
          safety: effect.safety,
          scenario: effect.scenario,
        };
      }
    }
    const legacyReview =
      meta.definition.policy.review === 'operator'
        ? view
          ? {
              kind: 'operator' as const,
              expected: {
                inputRevision: view.inputRevision,
                inputDigest: view.inputDigest,
                proposalRevision: view.proposalRevision,
                digest: view.digest,
                operationId: view.operationId,
                state: view.state,
              },
            }
          : undefined
        : { kind: 'review' as const, proposalDigest: base.proposalDigest };
    const terminal =
      ['succeeded', 'refused', 'failed', 'cancelled'].includes(status) ||
      (status === 'unknown' &&
        (meta.definition.policy.review === 'revision-bound' || view?.state === 'reconciled'));
    const cancellable =
      this.store.profile === 'scoped' && !terminal && (await this.store.canCancel(row, p));
    let reconciliation: ScopedRunSnapshot['reconciliation'];
    if (this.store.profile === 'scoped' && status === 'unknown') {
      const attempt = (
        await this.store.db.query<{
          id: string;
          result: ReviewedReconciliationResult | null;
          expires_at: Date;
        }>(
          `SELECT id,result,expires_at FROM runtime_reconciliations WHERE run_id=$1
        ORDER BY COALESCE(result->>'status'='receipt_found',false) DESC,created_at DESC,id DESC LIMIT 1`,
          [id],
        )
      ).rows[0];
      const result = attempt
        ? await this.store.readReconciliationResult(attempt.id, id, p.tenantId)
        : null;
      reconciliation = {
        proposalDigest: base.proposalDigest,
        operationId: base.operationId,
        ...(attempt
          ? { attempt: { commandId: attempt.id, result, expiresAt: attempt.expires_at.getTime() } }
          : {}),
      };
    }
    // Business outcome is authoritative; native read projections may converge afterward.
    // A terminal envelope never exposes a stale review token or volatile UI projection.
    const recovery =
      this.store.profile === 'scoped' && (base.status === 'approved' || terminal)
        ? await this.store.recoveryStatus(id)
        : undefined;
    const snapshot = {
      version: 1 as const,
      id,
      definition: meta.definition.id,
      status,
      terminal,
      operationId: base.operationId,
      ...(outcome ? { outcome } : {}),
      ...(reconciliation ? { reconciliation } : {}),
      ...(cancellable ? { canCancel: true, cancelDigest: base.proposalDigest } : {}),
      ...(recovery && (base.status === 'approved' || recovery.status === 'reconciled')
        ? { recovery }
        : {}),
      expiresAt: row.input.expiresAt,
    };
    if (this.store.profile === 'scoped')
      return { ...snapshot, ...(!terminal && scopedReview ? { review: scopedReview } : {}) };
    return {
      ...snapshot,
      ...(!terminal && legacyReview ? { review: legacyReview } : {}),
      ...(!terminal && view ? { operatorState: view.state } : {}),
    };
  }
  async command(
    id: string,
    p: Principal,
    raw: unknown,
    checkAccess?: () => void,
  ): Promise<{ created: boolean; receipt: CommandReceipt }> {
    const meta = await this.meta(id, p);
    if (this.store.profile === 'scoped') {
      const command = z
        .union([reviewCommand, reviseCommand, capabilityRevision, reconcileCommand, cancelCommand])
        .parse(raw);
      if (!permitsScopedCommand(meta.definition, command.type))
        throw new BoundaryError(403, 'command_not_supported');
      if (
        command.type !== 'proposal.revise' &&
        command.type !== 'proposal.revise-capability' &&
        command.type !== 'run.cancel' &&
        meta.owner === p.actorId
      )
        throw new BoundaryError(403, 'self_review_denied');
      const result =
        command.type === 'run.cancel'
          ? await this.store.cancel(id, p, command, checkAccess)
          : command.type === 'proposal.revise' || command.type === 'proposal.revise-capability'
            ? await this.store.revise(id, p, command, checkAccess)
            : command.type === 'effect.reconcile'
              ? await this.store.requestReconciliation(id, p, command, checkAccess)
              : await this.store.decide(id, p, command, checkAccess);
      return {
        created: result.created,
        receipt: {
          version: 1,
          commandId: result.id,
          links: { self: '/v1/runs/' + id + '/commands/' + result.id },
        },
      };
    }
    // Full command payload remains in the native durable idempotency ledger.
    if (meta.definition.policy.review === 'operator') {
      const result = await this.operator.submit(id, p, operatorCommand.parse(raw));
      return {
        created: result.created,
        receipt: {
          version: 1,
          commandId: result.id,
          links: { self: '/v1/runs/' + id + '/commands/' + result.id },
        },
      };
    }
    const result = await this.store.decide(id, p, reviewCommand.parse(raw));
    return {
      created: result.created,
      receipt: {
        version: 1,
        commandId: result.id,
        links: { self: '/v1/runs/' + id + '/commands/' + result.id },
      },
    };
  }
  async commandResult(id: string, commandId: string, p: Principal): Promise<CommandResult> {
    const meta = await this.meta(id, p);
    if (this.store.profile === 'scoped') {
      const cancellation = await this.store.cancellation(commandId).catch((error) => {
        if (error instanceof BoundaryError && error.status === 404) return undefined;
        throw error;
      });
      if (cancellation) {
        if (cancellation.run_id !== id || cancellation.tenant_id !== p.tenantId)
          throw new BoundaryError(404, 'command_not_found');
        return {
          version: 1,
          commandId,
          result: { status: 'applied' },
          ...(await this.delivery(commandId)),
        };
      }
    }
    if (meta.definition.policy.effect === 'read-only')
      throw new BoundaryError(404, 'command_not_found');
    if (meta.definition.policy.review === 'operator') {
      const c = await this.operator.command(commandId, p);
      if (c.run_id !== id) throw new BoundaryError(404, 'command_not_found');
      return { version: 1, commandId, result: c.result, ...(await this.delivery(commandId)) };
    }
    if (this.store.profile === 'scoped') {
      const reconciliation = await this.store.reconciliation(commandId).catch((error) => {
        if (error instanceof BoundaryError && error.status === 404) return undefined;
        throw error;
      });
      if (reconciliation) {
        if (reconciliation.run_id !== id || reconciliation.tenant_id !== p.tenantId)
          throw new BoundaryError(404, 'command_not_found');
        const result = await this.store.readReconciliationResult(commandId, id, p.tenantId);
        return {
          version: 1,
          commandId,
          result:
            result?.status === 'lookup_expired'
              ? { status: 'rejected', reason: 'expired' }
              : result
                ? { status: 'applied' }
                : null,
          ...(result ? { reconciliation: result } : {}),
          ...(await this.delivery(commandId)),
        };
      }
    }
    const c = await this.store.decision(commandId).catch((error) => {
      if (
        this.store.profile !== 'scoped' ||
        !(error instanceof BoundaryError) ||
        error.status !== 404
      )
        throw error;
      return this.store.revision(commandId).catch((error) => {
        if (error instanceof BoundaryError && error.status === 404)
          throw new BoundaryError(404, 'command_not_found');
        throw error;
      });
    });
    if (c.run_id !== id || c.tenant_id !== p.tenantId)
      throw new BoundaryError(404, 'command_not_found');
    const { delivery } = await this.delivery(commandId);
    const result =
      delivery?.status === 'applied'
        ? { status: 'applied' as const }
        : delivery?.status === 'rejected'
          ? { status: 'rejected' as const, reason: delivery.reason! }
          : null;
    return { version: 1, commandId, result, ...(delivery ? { delivery } : {}) };
  }
  private async delivery(commandId: string): Promise<Pick<CommandResult, 'delivery'>> {
    const row = (
      await this.store.db.query(
        'SELECT delivery_status,delivery_reason,attempts FROM runtime_outbox WHERE reference_id=$1',
        [commandId],
      )
    ).rows[0];
    return row
      ? {
          delivery: {
            status: row.delivery_status,
            attempts: row.attempts,
            ...(row.delivery_reason ? { reason: row.delivery_reason } : {}),
          },
        }
      : {};
  }
}
