# Add a reviewed application effect

Use `reviewed-capability` for a host-owned action with application-specific resource, argument and receipt schemas. It shares the scoped run service, admission, review, revision, cancellation, persisted replay, effect ledger and reconciliation. The built-in synthetic update remains available as a reference. No arbitrary plugin, endpoint or credentials can be selected by a submission.

## Register the contract

Define a `ReviewedCapabilityDescriptor` using strict, deterministic Zod schemas for resource, arguments and receipt evidence. Its manifest has a versioned `id`, `implementationSha256`, `contractSha256`, `destinationBindingDigest` (from `reviewedDestinationBinding(configuredDestination)`) and `deadlineMs` (10–5000). The host verifies the build and contract hashes and retains the exact pinned descriptors for pending and historical runs. A new version is required for changes in semantics.

`matchesReceipt(effect, evidence)` must validate business meaning, including which resource and change actually committed. The framework additionally verifies the operation, tenant, proposal digest and exact capability pin. The [complete synthetic inventory example](test/reviewed-capabilities.test.ts) implements a versioned asset, quantity, receipt schema and a controlled destination ledger.

Build a `ReviewedCapabilityRegistry` with descriptors and a synchronous tenant/resource/argument policy function. Use actual authorized host policy. `ReviewedCapabilityExecutor` takes the same registry and trusted adapters. Each implements `dispatch({effect, proposalDigest, signal})` and a read-only `lookupReceipt({effect, proposalDigest, signal})`. Both return the complete bound `capability-receipt` envelope, including operation ID, tenant ID, proposal digest, capability reference and independently verified evidence. A missing receipt is `undefined`. The destination must honor stable operation keys and enforce any business preconditions, including expected resource version. A transport error cannot establish that a write failed.

Compose the actual processes with the exported host entrypoints. This fragment assumes that `registry`, `executor`, `hostIdentityResolver` and optional `reportRegistry` have been constructed in trusted application code. Call each entrypoint in its own process.

```ts
import { RunService } from './src/service';
import { runSharedApi } from './src/main';
import { runDispatcherProcess } from './src/dispatcher-main';
import { runSharedWorker } from '../src/worker';
import { activities } from '../src/activities';

// API process
await runSharedApi({
  identity: hostIdentityResolver,
  service: (store) => new RunService(store, reportRegistry, registry),
});
// Dispatcher process (descriptors only, no adapter credentials)
await runDispatcherProcess((store) => new RunService(store, undefined, registry));
// Worker process
await runSharedWorker((store, destination, telemetry) =>
  activities(store, destination, telemetry, reportRegistry, executor),
);
```

Use the protected database configuration in [DATABASE_BOUNDARY.md](DATABASE_BOUNDARY.md). The dispatcher needs the descriptors to validate closed-run receipt evidence. Only the worker needs destination write access. The default packaged entrypoints register no application capabilities. Apply private host configuration and identity policy before exposing a service.

## Submit, revise, review and recover

A runner submits through the existing shared client. The reference is returned by `reviewedCapabilityReference(descriptor.manifest)`.

```ts
const command = {
  version: 1 as const,
  workflow: 'reviewed-capability' as const,
  requestId: crypto.randomUUID(),
  input: {
    capability: reference,
    resource: { assetId: 'asset-1', expectedVersion: 7 },
    args: { quantity: 5, note: 'approved change' },
  },
};
const run = await client.submit(command);
```

Retain the request ID for exact retries. Revise arguments with `proposal.revise-capability`, the current `expectedDigest` and the new bounded JSON `args`. Resource identity and capability pin remain unchanged. Revision supersedes the old operation and requires a new decision. A separate authorized reviewer submits `review.decide` with the exact current `proposalDigest`. The scoped workspace renders the resource, arguments, revision and receipt evidence. Clients replay persisted events by cursor and retrieve the canonical snapshot after a reconnect.

The first effect claim requires a current, approved, authorized proposal and is durably recorded before calling the adapter. A retry of an ambiguous effect uses receipt lookup only. If the outcome remains unknown, an authorized reviewer can submit `effect.reconcile` with the original proposal digest and operation ID. A valid recovered receipt is appended to the audit history without erasing the original unknown outcome or dispatching again.

New manual reconciliation commands have a per-tenant rolling one-hour admission ceiling of 120, matching the existing scoped hourly run ceiling. This independently bounds new recovery command allocations and scheduled lookup work. The trusted migration owner can provision a lower positive limit once with `Store.bindReconciliationLimits({ hourly: n })` before opening command admission. Upgrade all command-admission writers before relying on the bound; readiness rejects an invalid stored policy. The quota counts admitted manual commands using PostgreSQL time across API pools and runs, including unsuccessful or expired commands, and denies a new command at the ceiling with HTTP 429 `reconciliation_admission_limit` without allocating its command, event, audit or outbox. Exact admission retries continue to retrieve their original command receipt. Already-admitted commands, their expiry and completion, and automatic receipt-only recovery of an authorized effect remain available. A new manual command is eligible again as older admissions leave the rolling hour.

This is a logical command-admission limit, with the existing native activity retry policy and adapter deadlines still governing individual lookup attempts. It does not meter connector billing or actual network requests; adapters remain responsible for their declared behavior and must not add unbounded internal retries. The default is available on existing scoped schemas without a new binding. Running the existing owner migration adds a tenant/time index for the quota query.

The new capability workflow uses compact run references in scheduler history. Activities resolve authoritative persisted proposal material and the ledger retains the receipt. Authorized application reads still return the material, so configure data retention and privacy for the database and destination. Existing synthetic workflow history remains compatible.

## Bind an effect to immutable evidence

A new version of a capability can declare a pinned `evidencePolicy` in its manifest. Supply the trusted tenant-scoped `EvidenceCatalog` as the third argument to `ReviewedCapabilityRegistry` in the API and effect worker. The registry uses the [same bounded versioned evidence contract](REPORT_MODULES.md#bind-a-report-to-immutable-evidence) as report modules. Its `permits` and `resolve` functions operate on the exact policy, capability pin, tenant and reference. Return content only from a trusted pre-acquired snapshot. Do not perform external retrieval inside the admission transaction.

Submit the immutable references using the optional `input.evidence` field when the capability requires them. The runtime checks and resolves up to four references once on new admission. It persists the byte-verified snapshots in the canonical run, and the proposal digest binds the references and context digest together with the operation, resource, arguments and destination. Argument revisions preserve the evidence binding and allocate a new operation and approval digest. A reviewer sees the references and digest with the proposed arguments. A change of evidence version requires a new submission and review.

Before a first effect claim, the runtime verifies the persisted context and current role and host evidence authority. The dispatch adapter receives the frozen `evidenceContext` in addition to the reviewed effect, proposal digest and signal. Receipt lookup receives the original operation and reviewed binding without evidence content. Exact retry and persisted replay do not reacquire the catalog. Following an ambiguous dispatch, an already authorized operation remains eligible for receipt-only recovery even if catalog availability, evidence permission or approver membership later changes. Descriptor-only receipt validation continues to require the original immutable proposal and independently matched receipt. The scheduler receives compact run references, and proposal/revision rows and the public review projection carry reference metadata without raw snapshot content.

The application owns storage, disclosure and retention policies for its catalog and any external evidence copies. The versioned snapshot contract provides bounded context for the reviewed operation and its audit, without providing automatic access to arbitrary documents.

## Cite reviewed argument fields

A capability version with `evidencePolicy` can additionally pin `citedArgumentFields`, a nonempty list of up to 16 distinct top-level argument field names. Submit `citations` beside `args` and `evidence`. Each citation has `{ field, reference, startByte, endByte, sha256 }`: the field must be declared by the pin, the reference must be an admitted evidence version, and the nonempty byte range must begin and end on UTF-8 boundaries. Its lowercase SHA-256 identifies exactly those bytes. At least one locator is required for every pinned field, with no undeclared or duplicate locators. See the [report citation contract](REPORT_MODULES.md#cite-exact-evidence-locations-in-a-report) for the same locator format.

Every `proposal.revise-capability` command for a cited capability must supply the complete new citation set, including locators that remain valid. A citation-only change is review-bound in the same way as an argument change and allocates a new proposal digest and operation ID. Exact revisions retain their original command receipt, and an unchanged argument and citation set conflicts. Evidence versions and the frozen context remain unchanged. The reviewed proposal digest binds exact arguments, citations and context. Existing capabilities without a citation pin retain their original command and effect shape.

Admission verifies citations against the trusted resolved snapshots; revision, approval, first effect claim and authorized proposal display revalidate the same stored context. The public proposal shows locators, source versions and digests without the source passages. Receipt-only recovery after a possible dispatch continues to use the bound proposal and operation without reacquiring the catalog. Citation checks establish source and byte-range integrity for the proposed fields. A domain evaluator or reviewer still assesses whether a passage supports the proposed value.

## Qualification

Run `npm run test:scoped-runs` to exercise the scoped service with a controlled scheduler and destination. Qualify the destination adapter, identity integration, model and workload for each installation.
