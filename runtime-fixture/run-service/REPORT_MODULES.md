# Add a read-only report to the shared runtime

Use this extension for trusted application code that reads one document and returns a bounded JSON object. The API and activity share the existing `document-report` workflow, admission quota, tenant checks, cancellation, outbox and persisted event cursor. A submission without a module still uses the original document comparison. The scoped browser can open a module run by link or list and show its result and replay. Submit a custom module through the client. The browser's built-in form submits the original comparison.

## Compose a host

Build your own API and worker from the runtime sources. Register the same versions and policies on both, using the exported `runSharedApi` and `runSharedWorker` startup functions to retain the configured protected topology, readiness and cleanup behavior. The shipped CLI entrypoints register no custom modules. There is no plugin directory, executable request field, or automatic discovery.

The following composition uses a reviewed application release digest and a tenant policy supplied by the host. Import paths are relative to this directory. The API uses the tenant-selected store. The worker uses its separately verified executor store. See [database boundary](DATABASE_BOUNDARY.md).

```ts
import { z } from 'zod';
import {
  ReportRegistry,
  reportModuleReference,
  type ModuleHost,
  type ReportModule,
} from '../src/report-modules';
import { RunService } from './src/service';
import { runSharedApi } from './src/main';
import { runSharedWorker } from '../src/worker';
import { activities } from '../src/activities';
import type { Store } from '../src/store';
import type { RunnerTelemetry } from '../src/telemetry';

function register(implementationSha256: string, host: ModuleHost) {
  const definition: ReportModule = {
    manifest: {
      id: 'region-check@1',
      implementationSha256,
      readCapability: 'region@1',
      deadlineMs: 2000,
    },
    input: z.strictObject({ sourceId: z.literal('region'), text: z.string().min(1).max(32) }),
    output: z.strictObject({ matched: z.boolean() }),
    async run({ source, read }) {
      const record = z.strictObject({ region: z.string().max(32) }).parse(await read());
      return { matched: source.text === record.region };
    },
  };
  const registry = new ReportRegistry([definition], host);
  return {
    reference: reportModuleReference(definition.manifest),
    api: (tenantStore: Store) => new RunService(tenantStore, registry),
    worker: (executor: Store, destination: string, telemetry: RunnerTelemetry) =>
      activities(executor, destination, telemetry, registry),
  };
}
```

Compose the registered service in a trusted API entrypoint with `await runSharedApi({ identity: hostIdentityResolver, service: registration.api })`. The worker entrypoint can call `await runSharedWorker(registration.worker)`. These exported functions own startup and shutdown and use the same explicit environment configuration as the built-in entrypoints. Run them in their respective processes. The API can supply a throwing read/model stub so it needs no provider credentials. The dispatcher needs no application code. The worker factory retains runtime telemetry.

Implement `host.permits(tenantId, reference)` as a synchronous allowlist for exact pins. Implement `host.read(name, {tenantId, source, operationKey, signal})` against an authorized, tenant-scoped source. Accept only the declared name. Use the same rules for `host.model` when the manifest declares a model route. Apply byte limits before decoding network responses, propagate cancellation and never take an endpoint or privilege from source text. Do not retry a paid request inside the adapter. The [integration test](test/report-modules.test.ts) provides a complete host using the workspace `@isnt/routing` facade, a single-attempt controlled adapter, a response schema and a bounded synthetic SQLite reference read through the workspace `@isnt/tools` package. The runtime package does not load the workspace router automatically.

Submit the exact reference returned by registration with a runner's existing client. Retain the request ID for retries.

```ts
const command = {
  version: 1 as const,
  workflow: 'document-report' as const,
  requestId: crypto.randomUUID(),
  input: { sourceId: 'region', text: 'North', module: registration.reference },
};
const receipt = await client.submit(command);
const snapshot = await client.get(receipt.id);
if (snapshot.outcome?.kind === 'module-report') {
  console.log(snapshot.outcome.report.outputDigest);
}
```

For a report that needs its model to consider a tool read, declare `modelReadContext: true` in the module manifest alongside `readCapability` and `modelRoute`. This opt-in changes the module pin. The module must complete `await read()` before calling `model()`:

```ts
async run({ read, model }) {
  const record = recordSchema.parse(await read());
  const result = modelOutputSchema.parse(await model());
  return { matched: result.status === record.status };
}
```

The host model adapter receives `readResult` with the read capability name, its stable operation key, the original bounded JSON `value` and its digest. The adapter can validate the expected business schema and use the authorized value to construct the routed model request. The framework takes a separate copy of the completed read, limits encoded JSON to 8 KiB and refuses a model call before an acknowledged valid read. It continues to reserve each capability once and propagates cancellation. Existing modules without the opt-in retain their original pins and independent read/model behavior. Raw read content stays in the invocation rather than being automatically persisted or included in telemetry. The application owns the choice of what authorized data may reach its model provider.

## Bind a report to immutable evidence

A module can opt in by declaring a versioned `evidencePolicy` such as `supplier-notice@1` in its manifest. Register a trusted `ModuleHost.evidence` catalog alongside its existing policy, model and read capabilities. The same module pin and policy are required in the API and worker. Existing modules without an evidence policy retain their original literal-source contract.

A runner submits one to four references in `input.evidence`. For example, the application can supply a reference to a specific immutable, authorized text snapshot:

```ts
const evidence = {
  version: 1 as const,
  sourceId: 'supplier-notice',
  revision: 3,
  mediaType: 'text/plain' as const,
  sha256: approvedContentSha256,
};
const receipt = await client.submit({
  version: 1,
  workflow: 'document-report',
  requestId: crypto.randomUUID(),
  input: {
    sourceId: 'notice-check',
    text: 'Check the notice',
    module: reference,
    evidence: [evidence],
  },
});
```

Supply the lowercase SHA-256 of the exact UTF-8 content. The catalog validates the reference and current tenant/module policy through `permits(access, ref)`. Its synchronous `resolve(access, ref)` returns `{ tenantId, reference, content }` from trusted, versioned application snapshots. `access` binds the tenant, policy and exact module pin. Prepare the catalog outside the admission transaction. The registry checks source IDs, revisions, duplicate references, returned tenant, media type, exact content hash, valid JSON text for `application/json` and a combined 16 KiB content limit. A caller cannot select a network location or supply the resolved content in this field.

On first durable admission the runtime resolves and persists the bounded snapshots once in the report input. Exact retries and historical reads do not reacquire the catalog. The worker validates the stored context and current catalog authority before using it, including before and after the existing one-shot model/read reservations. The module implementation and its host invocations receive an optional frozen `evidence` context containing its digest and snapshots. The result binds the references and context digest, which the scoped workspace displays. The scheduler still receives a compact run reference. Report authors control which evidence is included in the typed result and must preserve its application privacy policy.

See [the protected integration tests](test/report-modules.test.ts) for catalog registration, tenant and version denial, policy withdrawal, persistence, exact retry and tamper cases. This is a bounded host snapshot contract. Application-owned artifact retention, storage and retrieval operations outside that contract need their own implementation and qualification.

## Reserve a planned model budget

A trusted module that declares `modelRoute` can also pin `plannedModelUnits` in its manifest. Use a positive safe integer representing the installation's agreed planning unit. Choose a conservative quantity that covers the complete bounded invocation, including every allowed fallback attempt; the host adapter must enforce that same reviewed plan and receive the declared quantity alongside its operation key. Do not derive the reservation from caller text or provider-reported usage. The manifest digest includes the declaration, so changes need a new module pin.

The reusable [reserved routing contract](../../packages/routing/PROVIDER_CONTRACT.md#bind-a-durable-planned-model-reservation) connects the manifest reservation to the actual routed invocation. Configure conservative `plannedAttemptUnits` on each trusted candidate in the host's route catalog and pass the `ModuleHost.model` invocation's `plannedModelUnits` into `runRoutedTurn`. The router checks the complete ordered fallback plan before creating a routing checkpoint or invoking any provider. For example, a declared three-unit reservation can cover two candidates of one and two units; a two-unit reservation for the same plan is refused before dispatch. The durable marker remains charged, and exact retries do not invoke the host again. The framework conservatively records an adapter exception after dispatching to the host as `invocation_uncertain`, even when the host's controlled routing test proves zero provider attempts. The protected integration exercises a real mock-router fallback with the actual durable reservation and cap.

Before admitting production-shaped synthetic work, the trusted migration owner initializes the scoped schema and provisions `Store.bindModelReservationBudget({ hourlyUnits })` once. The positive integer cap is enforced separately for each tenant over a rolling hour of PostgreSQL time. Every updated executor uses the same immutable protected database binding, including across processes. The model reservation and existing one-shot event/audit commit together before the host invocation can start. There is no refund within the accounting window after a reservation commits, even if acknowledgment is lost, execution times out or authority changes. An exhausted cap refuses before dispatch; an unknown recent or untimed legacy marker prevents a new budgeted model call because its usage cannot be determined.

Both the bound budget and the manifest declaration are required for a planned model invocation. A configured budget also refuses unplanned model calls. Legacy modules and installations without either setting keep their previous one-shot behavior. Read-only capabilities are unaffected. Enable the budget only while admission and every model-reservation writer are quiesced, all in-flight legacy model invocations have drained, and every writer has been upgraded. The trusted owner completes the nullable event-column migration and binds the budget before traffic resumes. Live activation is unsupported. An older writer can ignore the binding, and an already committed legacy reservation cannot be retroactively charged. The runtime's readiness check validates the budget binding and compatible event columns. The policy does not automatically clear ambiguous accounting or authorize live provider spend.

These units bound the declared plan. They are neither actual token usage nor a provider invoice. An installation must separately qualify rate cards, tokenizer and output limits, provider retry behavior, cancellation, actual usage and billing reconciliation. See [the routing contract](../../packages/routing/PROVIDER_CONTRACT.md) for per-turn candidate planning and [protected budget tests](test/report-modules.test.ts) for concurrent reservations and failure cases.

## Cite exact evidence locations in a report

A module that declares `evidencePolicy` can pin `citedOutputFields: ['matched', 'evidence']` in its manifest. This opt-in changes the module pin and requires its run implementation to return `{ output, citations }` with the existing validated output object and a bounded list of citations. Each citation is `{ field, reference, startByte, endByte, sha256 }`, where `field` is a pinned top-level output field, `reference` is the exact admitted evidence reference and the nonempty UTF-8 byte range is half-open (`startByte` inclusive, `endByte` exclusive). The lowercase SHA-256 is of the exact bytes in that range. Provide at least one citation for each pinned output field, with no undeclared fields or duplicate locators. The limit is 16 citations and the existing 8 KiB result envelope bound applies.

The runtime verifies the locator against each persisted immutable snapshot without reacquiring the catalog. It checks UTF-8 boundaries, digest, field existence and complete pinned-field coverage. The result carries `citationsDigest`, binding the locators to both the context and output digests. Authorized reads validate the expected pinned manifest and render source versions, byte ranges and hashes without copying source passages into the projection. Existing unpinned modules retain their original output shape. A verified locator establishes source integrity. Semantic adequacy of the cited passage still requires application-specific evaluation or human review. The [reviewed capability contract](REVIEWED_CAPABILITIES.md) uses the same locator format for proposed argument fields and includes the exact locators in the approval digest.

## Historical report content state

The scoped client recognizes a trusted terminal report record whose content has already been retired. It returns `contentRetired: true`, the original logical run identity, terminal status and optional module reference. The browser displays the status and remaining audit history without presenting a result that is no longer available. An authenticated exact admission retry returns the original receipt. A changed request remains a conflict. The service does not reacquire evidence or execute a retired report, and an in-flight stale worker cannot recreate its result.

The runtime validates persisted retirement metadata against the original request hash, run, owner, tenant, digest and terminal state. The owner-only maintenance library in [report-retirement.ts](../src/report-retirement.ts) provides a narrowly scoped logical retirement primitive for an explicitly selected terminal report with known terminal time and settled delivery. The API and runtime roles have no retirement command. This candidate requires the existing, authenticated scoped migration database owner, verified as a PostgreSQL superuser and owner of the relevant tables. The maintenance audit identifies that database login separately from the earlier application runner. No database grants change. A production least-privilege maintenance authority remains an installation requirement.

Before taking eligible backups, the owner provisions `bindRetirementJournal(owner, journalId)`, binding a deployment-specific independent journal to the protected database metadata. The trusted host supplies an append-only, compare-and-swap `RetirementJournal` adapter with an authoritative durable read-back. `retireReport(owner, journal, {tenantId, runId, terminalBefore})` confirms the exact independent intent before replacing the original input and result in a single database transaction with its retention event and audit. The original PostgreSQL event sequence ID is reserved and recorded with the intent. Exact retries reconcile the same intent and cursor, including after lost acknowledgement. The terminal cutoff is a host policy decision. Unknown timestamps, unsettled work, conflicting metadata or absent journal confirmation fail closed. This separate authenticated maintenance operation may run alongside the live source runtime: the existing terminal run lock and immutable binding fence stale completions. It does not require stopping source runtime processes. The offline requirement applies to restore and its host-held cutover freeze.

### Independent PostgreSQL reference journal

The optional [PostgreSQL reference adapter](../src/retirement-journal-postgres.ts) supplies the journal mechanics using a separate, explicitly host-provisioned PostgreSQL database. Provision the fixed journal schema and bind it to the deployment once, with the independently configured journal pool. The API and worker never provision or acquire the journal. The pool is host-owned, authenticated and configured separately from the runtime database. Set bounded connection acquisition and query/statement deadlines, handle idle pool errors with fixed safe diagnostics, and keep the dedicated freeze session alive through cutover. Use a durable independent storage/backup lifecycle and keep both the journal connection and maintenance authority in trusted application operations code.

```ts
const binding = await bindRetirementJournal(owner, journalId);
await provisionPostgresRetirementJournal(journalPool, binding);
const journal = new PostgresRetirementJournal(journalPool, binding);
await retireReportBatch(owner, journal, { tenantId, retentionMs, limit: 20 });
```

The adapter validates the exact deployment binding and authoritative ordered snapshot, appends one validated retirement intent with a transactional compare-and-swap and synchronous commit, and refuses changed or full heads. An ambiguous acknowledgement is resolved with a fresh authoritative read, using the existing retirement retry contract. Restore acquires a dedicated journal writer freeze for the independently authenticated current anchor. The returned lease verifies its live transaction and head across the restore operation. A competing writer is refused while the freeze holds. A lost connection or ended lease invalidates the freeze and requires the host to re-establish the authorized recovery process before any cutover. Keep the lease active through the host's offline restore, validation and activation, then release it and close the host's pools at shutdown. The host controls startup exclusion, recovery operations and physical storage retention.

The optional production configuration profile adds an immutable owner-bound retention duration to the deployment's journal identity. Quiesce old runtime and retirement writers during offline binding and preserve independently committed intents. With this policy present, fresh single-report retirement cannot select a cutoff newer than the bound TTL allows using PostgreSQL time, and `retireReportBatch` must use the exact bound duration. Existing independently journaled intents remain eligible for exact reconciliation even if they predate the new binding. See the [production configuration profile](README.md#explicit-production-configuration-profile) for binding and startup requirements. This enforces logical retirement eligibility when maintenance runs; the installation still owns its maintenance schedule, independent storage, backup and physical deletion policy.

For bounded host-invoked TTL maintenance, `retireReportBatch(owner, journal, {tenantId, retentionMs, limit, cursor?})` requires an explicit tenant, a positive integer retention duration in milliseconds (up to ten years of 365 days), and a page limit of 1–20. It obtains the cutoff from PostgreSQL and fixes it across a pass. The returned trusted host cursor binds the tenant, policy duration, cutoff, deployment journal and last terminal timestamp/event ID. Only continue with the unchanged policy and cursor. Outcomes contain protected run IDs and fixed retired, already-retired or deferred labels. Active reports, unknown terminal timestamps, unsettled starts or cancellations and effect-bearing executions are excluded; the single-report primitive still checks authoritative eligibility and content under lock. A deferred row does not prevent later eligible work from advancing. Start a fresh pass after a null cursor or failure to revisit deferred and newly settled reports. A page may have a non-null cursor after reconciling pending intents even if there are no remaining new candidates.

Previously journaled but unapplied tenant intents are reconciled before new intents, even after extending the retention duration or reaching journal capacity. Every page verifies applied tenant intents against the database and checks complete journal coverage with the existing 1,000-record bound. The host must protect cursors and results as maintenance metadata and schedule each applicable tenant. Concurrent changes to the independently durable journal or uncertain append or commit outcomes stop the page with a fixed error; restart from a fresh pass to reconcile any committed intent. The page has no background job or API command and cannot rotate or discard journal records. Maintaining the journal and backup lifecycle, binding actual policy to the installation, and meeting a purge-lag target are host responsibilities. The optional bounded maintenance window below helps a host schedule those pages. No retirement is authorized by mere application admission.

### Optional scheduled maintenance window

The host can invoke `runReportRetirementSchedule(owner, journal, selection, signal, observe)` in an explicitly provisioned maintenance job. It requires the bound production policy and an authenticated owner connection. There is no default startup, timer or API route. Supply the reviewed tenant roster, exact bound duration, page limit (1–20), round count (1–100), and interval between rounds (100 ms to 24 hours). Each round attempts one page per tenant in order; there is no overlap. Use a dedicated, direct or session-affine PostgreSQL owner connection; transaction pooling cannot qualify session locks. A PostgreSQL session lock refuses another schedule window in the same runtime database, and each page verifies the original backend and granted lock. The independent journal still fences competing intent writers or recovery after a lost scheduler lease. The scheduler discards its dedicated connection after releasing the lease.

```ts
const maintenance = await runReportRetirementSchedule(
  owner,
  journal,
  {
    tenants: reviewedTenantRoster.map((tenantId) => ({ tenantId })),
    retentionMs: boundPolicy.retention.retentionMs,
    pageLimit: 20,
    rounds: 4,
    intervalMs: 1000,
  },
  shutdownSignal,
  recordPrivateMaintenanceObservation,
);
```

On acknowledged pages the observer receives bounded counts and whether another page remains. An uncertain page emits a distinct failure observation and resets that tenant's cursor; a later round consults the independent journal before creating new intents. The returned trusted tenant cursors can continue a subsequent window. For a partial window the roster begins with the next unserved tenant. After a crash, restart from fresh discovery. Stop on policy/authority drift or lease loss. Shutdown stops new pages and waits for the current page and observer; the host remains responsible for supervising its job, selecting a bounded schedule, handling permanent failures, and protecting trusted cursors and observations. Provision the policy offline with older writers quiesced. The qualification exercises real independent disposable PostgreSQL databases, competing scheduled windows, ambiguous intent acknowledgment, drift or absent policy, a lost lease and missing lock on a still-live session, two-tenant progress and partial-window continuation. Physical retention, installed orchestration, production storage durability and backup/erasure policies require separate qualification.

To restore an older terminal-report backup, the host must acquire an independently authenticated current journal head under a writer freeze and hold that freeze through cutover. `reconcileRetirementJournal(owner, frozenJournal, expectedHead)` requires the trusted freeze capability, verifies the complete snapshot before and after its transaction, and rejects mismatched, missing or nonterminal rows. Keep ingress, dispatcher, workers and other retirement writers quiesced until the restored runtime has been qualified and activated. This library checks its database and journal boundary; the host must enforce startup exclusion and the freeze lifecycle. The current implementation is bounded to journal snapshots of up to 1,000 entries and older backups already containing the exact terminal report. It does not reconstruct absent or preterminal runs.

Run the controlled qualification from source using existing dependencies and PostgreSQL tools:

```sh
node scripts/verify-scoped-restore.mjs --retirement --out /absolute/new/retirement-report.json
```

The qualification uses three private disposable PostgreSQL clusters, synthetic report content and the shipped reference journal in its own cluster. A separate adapter qualification exercises competing writers, authority and capacity, ambiguous acknowledgment, and lease loss. Deliberately malformed journal controls use the test file journal. It exercises retirement authorization, journal confirmation, lost acknowledgements, atomic rollback, exact event IDs, stale backup reconciliation, missing target records, reserved cursor collision, incomplete journal coverage, stale activity completion and unchanged independent reviewed effect counts. It also exercises bounded TTL pages, tied terminal timestamps, tenant isolation, damaged-row deferral, database-clock cutoff and cursor mismatches, lost append/commit acknowledgements and exact pending-intent recovery across a longer policy and a synthetic full-capacity journal snapshot. Six additional reports are reconciled against a fresh older terminal backup, with exact receipt/event replay and unchanged independent effect counts. The disposable independent reference journal verifies the adapter mechanics. The installed journal's authenticity, storage/failover durability, writer-freeze supervision and activation controls require installation qualification. Logical replacement does not erase prior PostgreSQL pages, WAL or backup media. External host catalog storage, provider copies, client state, exports, artifact retention, backup lifecycle and physical deletion remain separate operational gates. New reports retain their normal stored input and typed result until the authenticated maintenance operation is invoked.

## Guarantees and limits

- Pin a new version for changes to code, schemas, prompts or capability semantics. Supply a lowercase SHA-256 of the reviewed build. The registry hashes the manifest, including that digest and the capability names. The host is responsible for verifying its deployed bytes. Preserve old pins for pending work and result validation. Missing or changed pins fail closed.
- Admission binds the source and module reference in one digest. The completed report separately binds the original document, manifest, operation key and output. The existing workflow still receives just the run ID and admission digest. No workflow history format changes are required.
- Source text is limited to 4096 characters. Each capability result and final output is limited to 8192 UTF-8 bytes of JSON. Keep schemas strict and deterministic. The module deadline is 10–5000 ms, capped by run expiry. The report module and its host adapters receive a signal combining the module deadline and native activity cancellation on the heartbeat-enabled report schedule. Honor that signal in any host request. The runtime checks the signal before reserving, after reservation acknowledgment and before dispatching another capability. Already committed reservations remain charged, and a request already sent may still complete externally. The runtime cannot preempt synchronous code, undo a request or sandbox developer code.
- Each declared kind can be invoked once. PostgreSQL commits a reservation and audit event before each host call under the current run epoch, runner membership and expiry checks. A reservation proves intent, not provider completion. On redelivery the claim transaction checks for either reservation before entering application code. It records `invocation_uncertain` and closes the run even if the next attempt would have chosen a different branch. A claim lost before any reservation remains retryable. Investigate with the host's operation-key records before authorizing a new run. An adapter throw or deadline after a host call reservation also records `invocation_uncertain`. The same rule applies if the expiry sweep or outbox recovery wins the run lock before the module result is committed. The host may already have sent a request. No external write or reviewed effect capability is supplied.
- Run `npm run test:scoped-runs` from the workspace with dependencies and local PostgreSQL tools available. This verifies the HTTP client, service, PostgreSQL, controlled dispatch, real routed validation and injected completion failure. It does not call a live model or qualify a Temporal server.
