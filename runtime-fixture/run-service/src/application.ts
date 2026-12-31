import { verifiedDatabaseAccess } from '../../src/database-boundary';
import { activities } from '../../src/activities';
import type { EvidenceCatalog } from '../../src/evidence';
import {
  ReportRegistry,
  reportModuleReference,
  type ReportModule,
  type ModuleHost,
  type ModelReadContext,
} from '../../src/report-modules';
import {
  ReviewedCapabilityRegistry,
  ReviewedCapabilityExecutor,
  reviewedCapabilityReference,
  reviewedDestinationBinding,
  type ReviewedCapabilityDescriptor,
  type ReviewedCapabilityAdapter,
} from '../../src/reviewed-capabilities';
import type { Store } from '../../src/store';
import type { RunnerTelemetry } from '../../src/telemetry';
import { RunService, type BuiltinAdmission } from './service';

export type {
  ReportModule,
  ModuleHost,
  ModelReadContext,
  ReviewedCapabilityDescriptor,
  ReviewedCapabilityAdapter,
  EvidenceCatalog,
};

export interface ApplicationDefinition {
  /** Explicitly permit new unpinned demo jobs. Registered modules and capabilities use their own policies. */
  builtins?: readonly BuiltinAdmission[];
  reports?: {
    modules: readonly ReportModule[];
    permits: ModuleHost['permits'];
    evidence?: EvidenceCatalog;
  };
  reviewed?: {
    descriptors: readonly ReviewedCapabilityDescriptor[];
    permits: ReviewedCapabilityRegistry['permits'];
    evidence?: EvidenceCatalog;
  };
}

export interface WorkerOptions extends Pick<ModuleHost, 'read' | 'model'> {
  destination: string;
  telemetry?: RunnerTelemetry;
  adapters?: readonly ReviewedCapabilityAdapter[];
}

/** Pin trusted code metadata once. The host supplies the actual implementation digest. */
export function defineReport(module: ReportModule) {
  const manifest = structuredClone(module.manifest);
  const reference = reportModuleReference(manifest);
  if (manifest.citedOutputFields) Object.freeze(manifest.citedOutputFields);
  return Object.freeze({
    manifest: Object.freeze(manifest),
    reference,
    input: module.input,
    output: module.output,
    run: module.run.bind(module),
  });
}

async function workerOnly(): Promise<never> {
  throw new Error('worker_capability_required');
}

/** Compose the scoped run service and activity handlers from one trusted deployment definition. */
export function defineApplication({ reports, reviewed, builtins = [] }: ApplicationDefinition) {
  if (
    !Array.isArray(builtins) ||
    builtins.some((name) => name !== 'synthetic-update' && name !== 'document-report')
  )
    throw new Error('invalid_builtin_admission');
  const enabled = Object.freeze([...builtins]);
  const modules = reports?.modules.map(defineReport) ?? [];
  const descriptors = reviewed?.descriptors ?? [];
  if (!modules.length && !descriptors.length) throw new Error('empty_application');
  const policy = reports && {
    permits: reports.permits.bind(reports),
    ...(reports.evidence
      ? {
          evidence: Object.freeze({
            permits: reports.evidence.permits.bind(reports.evidence),
            resolve: reports.evidence.resolve.bind(reports.evidence),
          }),
        }
      : {}),
  };
  // Admission uses the same schemas and policies without receiving worker handlers.
  const admission =
    policy && new ReportRegistry(modules, { ...policy, read: workerOnly, model: workerOnly });
  if (descriptors.some((entry) => entry.manifest.evidencePolicy && !reviewed?.evidence))
    throw new Error('missing_reviewed_evidence_catalog');
  const registry =
    reviewed &&
    new ReviewedCapabilityRegistry(descriptors, reviewed.permits.bind(reviewed), reviewed.evidence);
  const pins = Object.freeze({
    reports: Object.freeze(modules.map((entry) => entry.reference)),
    reviewed: Object.freeze(
      descriptors.map((entry) => reviewedCapabilityReference(entry.manifest)),
    ),
  });
  return Object.freeze({
    pins,
    service(store: Store) {
      if (verifiedDatabaseAccess(store)?.kind !== 'tenant')
        throw new Error('verified_runtime_tenant_required');
      return new RunService(store, admission, registry, enabled);
    },
    dispatcher(store: Store) {
      if (verifiedDatabaseAccess(store)?.kind !== 'executor')
        throw new Error('verified_runtime_executor_required');
      return new RunService(store, admission, registry, enabled);
    },
    worker(store: Store, options: WorkerOptions) {
      if (verifiedDatabaseAccess(store)?.kind !== 'executor')
        throw new Error('verified_runtime_executor_required');
      if (
        !options.destination ||
        pins.reviewed.some(
          (pin) =>
            registry?.resolve(pin).manifest.destinationBindingDigest !==
            reviewedDestinationBinding(options.destination),
        )
      )
        throw new Error('runtime_executor_binding_mismatch');
      const adapters = options.adapters ?? [];
      if (adapters.length !== pins.reviewed.length)
        throw new Error('reviewed_adapter_count_mismatch');
      const executor = registry && new ReviewedCapabilityExecutor(registry, adapters);
      const execution =
        policy &&
        new ReportRegistry(modules, {
          ...policy,
          ...(options.read ? { read: options.read.bind(options) } : {}),
          ...(options.model ? { model: options.model.bind(options) } : {}),
        });
      return activities(store, options.destination, options.telemetry, execution, executor);
    },
  });
}
