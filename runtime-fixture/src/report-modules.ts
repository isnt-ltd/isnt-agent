import { z } from 'zod';
import { BoundaryError, digest } from './contracts';
import type { ReportInput } from './document-report';
import { citedOutputFields, evidenceCitations } from './evidence-reference';
import {
  authorizeEvidence,
  checkEvidenceContext,
  checkEvidenceCitations,
  evidenceReferences,
  resolveEvidence,
  type EvidenceCatalog,
  type EvidenceContext,
  type EvidenceRef,
} from './evidence';

const sha256 = z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/);
const identifier = z
  .string()
  .max(80)
  .regex(/^[a-z][a-z0-9_-]*@[1-9][0-9]*$(?![\s\S])/);
export const moduleReference = z.strictObject({ id: identifier, digest: sha256 });
export type ModuleReference = z.infer<typeof moduleReference>;
export const plannedModelUnitsSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const manifestSchema = z
  .strictObject({
    id: identifier,
    implementationSha256: sha256,
    modelRoute: identifier.optional(),
    plannedModelUnits: plannedModelUnitsSchema.optional(),
    readCapability: identifier.optional(),
    modelReadContext: z.literal(true).optional(),
    evidencePolicy: identifier.optional(),
    citedOutputFields: citedOutputFields.optional(),
    deadlineMs: z.number().int().min(10).max(5000),
  })
  .refine(
    (manifest) => manifest.plannedModelUnits === undefined || manifest.modelRoute !== undefined,
  )
  .refine(
    (manifest) =>
      !manifest.modelReadContext ||
      (manifest.readCapability !== undefined && manifest.modelRoute !== undefined),
  )
  .refine(
    (manifest) => manifest.citedOutputFields === undefined || manifest.evidencePolicy !== undefined,
  );
export type ModuleManifest = z.infer<typeof manifestSchema>;
export type ModuleSource = Readonly<{ sourceId: string; text: string }>;
type Invocation = Readonly<{
  tenantId: string;
  operationKey: string;
  signal: AbortSignal;
  source: ModuleSource;
  evidence?: EvidenceContext;
  /** Declared conservative units for the complete planned invocation, not billing usage. */
  plannedModelUnits?: number;
}>;
export type ModelReadContext = Readonly<{
  capability: string;
  operationKey: string;
  value: unknown;
  digest: string;
}>;
type ModelInvocation = Invocation & Readonly<{ readResult?: ModelReadContext }>;
export interface ModuleHost {
  permits(tenantId: string, module: ModuleReference): boolean;
  evidence?: EvidenceCatalog;
  read?(capability: string, invocation: Invocation): Promise<unknown>;
  model?(route: string, invocation: ModelInvocation): Promise<unknown>;
}
export interface ReportModule {
  manifest: ModuleManifest;
  input: z.ZodType<ModuleSource>;
  output: z.ZodType<Record<string, unknown>>;
  run(context: {
    source: ModuleSource;
    evidence?: EvidenceContext;
    read: () => Promise<unknown>;
    model: () => Promise<unknown>;
    signal: AbortSignal;
  }): Promise<unknown>;
}
export function reportModuleReference(manifest: ModuleManifest): ModuleReference {
  const checked = manifestSchema.parse(manifest);
  return Object.freeze({ id: checked.id, digest: digest(checked) });
}

const resultBinding = {
  module: moduleReference,
  sourceDigest: sha256,
  operationKey: sha256,
  evidence: evidenceReferences.optional(),
  contextDigest: sha256.optional(),
};
export const moduleResult = z.discriminatedUnion('status', [
  z.strictObject({
    ...resultBinding,
    status: z.literal('module_completed'),
    output: z.record(z.string(), z.json()),
    outputDigest: sha256,
    citations: evidenceCitations.optional(),
    citationsDigest: sha256.optional(),
  }),
  z.strictObject({
    ...resultBinding,
    status: z.literal('module_refused'),
    reason: z.enum([
      'module_unavailable',
      'capability_denied',
      'invocation_uncertain',
      'invalid_module_output',
      'module_failed',
      'model_budget_required',
      'model_budget_exhausted',
      'model_budget_unavailable',
    ]),
  }),
]);
export type ModuleResult = z.infer<typeof moduleResult>;
export function moduleBinding(input: ReportInput) {
  const { sourceId, text, module, evidence } = input.command.source;
  if (!module || input.sourceDigest !== digest(input.command.source))
    throw new Error('module_binding_invalid');
  const context = checkEvidenceContext(input, evidence, input.evidenceContext);
  return {
    module,
    sourceDigest: digest({ sourceId, text, ...(evidence ? { evidence } : {}) }),
    ...(context ? { evidence, contextDigest: context.digest } : {}),
    operationKey: digest(['report-module-v1', input.tenantId, input.runId, input.sourceDigest]),
  };
}
function invalidJsonbText(value: string) {
  return value.includes('\0') || /[\uD800-\uDFFF]/u.test(value);
}
function boundedJson(value: unknown) {
  const json = JSON.stringify(value, (_key, item) => {
    if (
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol' ||
      (typeof item === 'number' && !Number.isFinite(item))
    )
      throw new Error('lossy_module_output');
    return item;
  });
  if (!json || Buffer.byteLength(json) > 8192) throw new Error('module_output_limit');
  const parsed: unknown = JSON.parse(json, (_key, value) => {
    if (invalidJsonbText(_key) || (typeof value === 'string' && invalidJsonbText(value)))
      throw new Error('invalid_jsonb');
    return value;
  });
  if (digest(value) !== digest(parsed)) throw new Error('lossy_module_output');
  return parsed;
}
export function checkModuleResult(input: ReportInput, value: unknown) {
  const parsed = moduleResult.safeParse(value);
  if (!parsed.success) throw new Error('module_binding_invalid');
  const result = parsed.data;
  const binding = moduleBinding(input);
  if (
    result.operationKey !== binding.operationKey ||
    result.sourceDigest !== binding.sourceDigest ||
    digest(result.module) !== digest(binding.module) ||
    result.contextDigest !== binding.contextDigest ||
    (result.evidence === undefined) !== (binding.evidence === undefined) ||
    (result.evidence && digest(result.evidence) !== digest(binding.evidence))
  )
    throw new Error('module_binding_invalid');
  if (
    result.status === 'module_completed' &&
    result.outputDigest !== digest(boundedJson(result.output))
  )
    throw new Error('module_output_invalid');
  if (result.status === 'module_completed') {
    if ((result.citations === undefined) !== (result.citationsDigest === undefined))
      throw new Error('module_output_invalid');
    if (result.citations) {
      const context = checkEvidenceContext(
        input,
        input.command.source.evidence,
        input.evidenceContext,
      );
      // Store-level integrity check. The exact pin's declared fields are enforced by Registry.validate.
      const fields = [...new Set(result.citations.map((citation) => citation.field))];
      const citations = checkEvidenceCitations(context, result.output, fields, result.citations);
      boundedJson({ output: result.output, citations });
      if (
        result.citationsDigest !==
        digest(['report-citations-v1', result.contextDigest, result.outputDigest, citations])
      )
        throw new Error('module_output_invalid');
    }
  }
  return result;
}

export class ReportRegistry {
  readonly #entries = new Map<string, ReportModule>();
  readonly #host: ModuleHost;
  constructor(modules: readonly ReportModule[], host: ModuleHost) {
    this.#host = Object.freeze({
      permits: host.permits.bind(host),
      ...(host.evidence
        ? {
            evidence: Object.freeze({
              permits: host.evidence.permits.bind(host.evidence),
              resolve: host.evidence.resolve.bind(host.evidence),
            }),
          }
        : {}),
      ...(host.read ? { read: host.read.bind(host) } : {}),
      ...(host.model ? { model: host.model.bind(host) } : {}),
    });
    for (const entry of modules) {
      const manifest = manifestSchema.parse(entry.manifest);
      if (manifest.citedOutputFields) Object.freeze(manifest.citedOutputFields);
      Object.freeze(manifest);
      if (this.#entries.has(manifest.id)) throw new Error('duplicate_report_module');
      if (manifest.evidencePolicy && !host.evidence)
        throw new Error('missing_report_evidence_catalog');
      if ((manifest.modelRoute && !host.model) || (manifest.readCapability && !host.read))
        throw new Error('missing_report_capability');
      this.#entries.set(
        manifest.id,
        Object.freeze({
          manifest,
          input: entry.input,
          output: entry.output,
          run: entry.run.bind(entry),
        }),
      );
    }
  }
  resolve(
    tenantId: string,
    ref: ModuleReference,
    source: ModuleSource & { evidence?: EvidenceRef[] | undefined },
  ) {
    const entry = this.#entries.get(ref.id);
    if (
      !entry ||
      reportModuleReference(entry.manifest).digest !== ref.digest ||
      this.#host.permits(tenantId, Object.freeze({ ...ref })) !== true
    )
      throw new BoundaryError(403, 'report_module_denied');
    if (Boolean(entry.manifest.evidencePolicy) !== Boolean(source.evidence))
      throw new BoundaryError(403, 'report_evidence_denied');
    const checked = entry.input.safeParse({ sourceId: source.sourceId, text: source.text });
    if (
      !checked.success ||
      checked.data.sourceId !== source.sourceId ||
      checked.data.text !== source.text
    )
      throw new BoundaryError(400, 'invalid_module_source');
    return entry;
  }
  resolveContext(input: ReportInput) {
    const { module, evidence } = input.command.source;
    if (!module) throw new Error('report_module_missing');
    const entry = this.resolve(input.tenantId, module, input.command.source);
    if (!evidence) return undefined;
    return resolveEvidence(
      this.#host.evidence,
      {
        tenantId: input.tenantId,
        policy: entry.manifest.evidencePolicy!,
        subject: module,
      },
      input,
      evidence,
    );
  }
  private authorize(input: ReportInput) {
    const { module, evidence } = input.command.source;
    if (!module) throw new Error('report_module_missing');
    const entry = this.resolve(input.tenantId, module, input.command.source);
    if (evidence)
      authorizeEvidence(
        this.#host.evidence,
        {
          tenantId: input.tenantId,
          policy: entry.manifest.evidencePolicy!,
          subject: module,
        },
        evidence,
      );
    return entry;
  }
  validate(input: ReportInput, result: ModuleResult) {
    const entry = this.resolve(input.tenantId, result.module, input.command.source);
    const checked = checkModuleResult(input, result);
    if (checked.status !== 'module_completed') return;
    if (digest(entry.output.parse(checked.output)) !== checked.outputDigest)
      throw new Error('module_output_invalid');
    const fields = entry.manifest.citedOutputFields;
    if (Boolean(fields) !== Boolean(checked.citations)) throw new Error('module_output_invalid');
    if (fields)
      checkEvidenceCitations(
        checkEvidenceContext(input, input.command.source.evidence, input.evidenceContext),
        checked.output,
        fields,
        checked.citations,
      );
  }
  async execute(
    input: ReportInput,
    reserve: (kind: 'read' | 'model', plannedModelUnits?: number) => Promise<boolean>,
    activitySignal?: AbortSignal,
  ): Promise<ModuleResult> {
    activitySignal?.throwIfAborted();
    const binding = moduleBinding(input);
    const evidence = checkEvidenceContext(
      input,
      input.command.source.evidence,
      input.evidenceContext,
    );
    const context = evidence ? { evidence } : {};
    const { tenantId } = input;
    const { sourceId, text } = input.command.source;
    const source = Object.freeze({ sourceId, text });
    let entry: ReportModule;
    try {
      entry = this.authorize(input);
    } catch (error) {
      return {
        ...binding,
        status: 'module_refused',
        reason:
          error instanceof BoundaryError && error.code === 'report_evidence_denied'
            ? 'capability_denied'
            : 'module_unavailable',
      };
    }
    const controller = new AbortController();
    const signal = activitySignal
      ? AbortSignal.any([controller.signal, activitySignal])
      : controller.signal;
    const timeout = setTimeout(
      () => controller.abort(),
      Math.max(0, Math.min(entry.manifest.deadlineMs, input.expiresAt - Date.now())),
    );
    let reason: Extract<ModuleResult, { status: 'module_refused' }>['reason'] = 'module_failed';
    const used = new Set<'model' | 'read'>();
    let readResult: ModelReadContext | undefined;
    let blocked = false,
      pending = 0,
      unacknowledged = 0;
    const invoke = async (kind: 'model' | 'read') => {
      const capability =
        kind === 'read' ? entry.manifest.readCapability : entry.manifest.modelRoute;
      const handler = this.#host[kind];
      const units = kind === 'model' ? entry.manifest.plannedModelUnits : undefined;
      if (
        blocked ||
        !capability ||
        !handler ||
        used.has(kind) ||
        signal.aborted ||
        (kind === 'model' && entry.manifest.modelReadContext && !readResult)
      ) {
        if (!blocked) reason = 'capability_denied';
        blocked = true;
        throw new Error(reason);
      }
      used.add(kind);
      pending++;
      try {
        this.authorize(input);
        signal.throwIfAborted();
        let reserved: boolean;
        try {
          reserved = await reserve(kind, units);
        } catch (error) {
          // A lost COMMIT acknowledgment cannot prove the reservation did not
          // consume budget. Known policy denials are handled separately below.
          if (units !== undefined && !(error instanceof BoundaryError))
            reason = 'invocation_uncertain';
          throw error;
        }
        if (!reserved) {
          reason = 'invocation_uncertain';
          throw new Error(reason);
        }
        signal.throwIfAborted();
        this.authorize(input);
        signal.throwIfAborted();
        const operationKey = digest([binding.operationKey, kind, capability]);
        // A throw or deadline after dispatch cannot prove the host did no work.
        unacknowledged++;
        const response = await handler(capability, {
          tenantId,
          operationKey,
          signal,
          source,
          ...context,
          ...(kind === 'model' && readResult ? { readResult: structuredClone(readResult) } : {}),
          ...(units === undefined ? {} : { plannedModelUnits: units }),
        });
        unacknowledged--;
        const bounded = boundedJson(response);
        if (kind === 'read' && entry.manifest.modelReadContext) {
          // Keep the original bounded host result separate from the mutable value
          // returned to module code. The model receives the completed read only.
          readResult = Object.freeze({
            capability,
            operationKey,
            value: structuredClone(bounded),
            digest: digest(bounded),
          });
        }
        return bounded;
      } catch (error) {
        // Current authorization may change across the reservation lock. A denied
        // call never dispatches; if a reservation exists it remains durable.
        if (!unacknowledged && error instanceof BoundaryError) {
          if (
            error.code === 'model_budget_required' ||
            error.code === 'model_budget_exhausted' ||
            error.code === 'model_budget_unavailable'
          )
            reason = error.code;
          else if (error.status === 403) reason = 'capability_denied';
        }
        blocked = true;
        throw error;
      } finally {
        pending--;
      }
    };
    let onAbort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('module_timeout'));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const output = await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return entry.run({
            source,
            signal,
            ...context,
            read: () => invoke('read'),
            model: () => invoke('model'),
          });
        }),
        aborted,
      ]);
      signal.throwIfAborted();
      if (blocked || pending) throw new Error('incomplete_module_capability');
      reason = 'invalid_module_output';
      const bounded = boundedJson(output);
      const fields = entry.manifest.citedOutputFields;
      const envelope = fields
        ? z.strictObject({ output: z.unknown(), citations: evidenceCitations }).parse(bounded)
        : undefined;
      const checked = entry.output.parse(envelope ? envelope.output : bounded);
      const outputDigest = digest(checked);
      const citations = fields
        ? checkEvidenceCitations(evidence, checked, fields, envelope?.citations)
        : undefined;
      if (citations) boundedJson({ output: checked, citations });
      const result = moduleResult.parse({
        ...binding,
        status: 'module_completed',
        output: checked,
        outputDigest,
        ...(citations
          ? {
              citations,
              citationsDigest: digest([
                'report-citations-v1',
                binding.contextDigest,
                outputDigest,
                citations,
              ]),
            }
          : {}),
      });
      return checkModuleResult(input, result);
    } catch {
      // Scheduler cancellation has a separate durable outcome and must not
      // project a module result. A committed reservation remains in the store.
      activitySignal?.throwIfAborted();
      return {
        ...binding,
        status: 'module_refused',
        reason: unacknowledged ? 'invocation_uncertain' : reason,
      };
    } finally {
      clearTimeout(timeout);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      controller.abort();
    }
  }
}
