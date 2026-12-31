# Shared run service

An opt-in common request/receipt/outcome/event contract for chat transports and headless clients. Both use `RunService`, the same Postgres request ledger/outbox and Temporal. The host-owned definitions use the existing reviewed-update and document-review fixture workflows and a separate scoped, read-only document report. The native workflow modules own execution and replay. The built-in workloads use synthetic data and controlled record access. Host applications can register [read-only report modules](REPORT_MODULES.md) and [reviewed capabilities](REVIEWED_CAPABILITIES.md) with their own pinned schemas, policy and adapters.

The scoped review page in `apps/web` uses the same bearer transport and command ledger as headless scoped clients.

## Scoped reviewed updates

`RUN_SERVICE_MODE=scoped` enables a local multi-user HTTP API for `synthetic-update@1` and `document-report@1`. The host supplies principals. The submitted record update still targets a controlled destination. The regular operator preview and fixture inspector have their own entry points.

For an isolated integration check from the repository root with both the root workspace and `runtime-fixture` dependencies installed, local PostgreSQL utilities and OpenSSL, run `npm run test:scoped-runs`. It builds into a new directory, creates private test databases and exercises the HTTP contract, outbox, native activities and SQLite destination. Temporal delivery in this check uses a controlled client. The separate bounded `npm run test:scoped-load -- --access tenant-map --out /path/to/new/private/load-evidence.json` runs 1,000 reference jobs with 50 ready admissions per batch, independently counts writes and dispatches, and checks HTTP latency and persisted replay. Its scheduler remains controlled. Add `--workload reviewed` with a different new report path to collect 1,000 review-commit observations and count 1,000 synthetic writes independently. The original mixed workload stays at 500 reports and 500 reviewed updates. Each report includes per-admission-batch diagnostic observations and uses the same thresholds. The [database-boundary runbook](DATABASE_BOUNDARY.md) explains the opt-in verified tenant logins, executor and role-withdrawal authority.

The development source build is `npm --prefix runtime-fixture run build:shared`. The release-only build is `npm --prefix runtime-fixture run build:release`; both write to `runtime-fixture/shared-dist/`, so run them in separate fresh checkout directories when comparing outputs. The API and worker package commands are `start:shared` and `start:shared-worker` in the same package. The matching shared-runtime image is selected with `docker build --target shared-runtime -t isnt-agent-shared:<candidate> .` and defaults to the API command. Override the image command with `npm run start:shared-worker` for the worker. The release image has source-independent compiled entries, scoped browser assets and the telemetry hook. Use `node runtime-fixture/scripts/verify-shared-release.mjs runtime-fixture /path/to/built-web` to verify the package layout and actual SDK workflow bundle from a private source build. Image build and launch qualification requires a separately approved topology. The standalone scoped commands expect a dedicated loopback scheduler, database and destination. Trusted application hosts can explicitly compose authenticated database and scheduler transports as described below.

### Offline native history compatibility

The developer-only scoped replay command accepts a private, custodian-pinned bundle of actual synthetic Temporal histories. No capture or scheduler connection takes place. With the existing locked workspace/runtime dependencies installed, prepare two separate 0700 directories outside the checkout, one for captured history files and one for the new report. From a clean checkout, run:

```sh
node scripts/replay-scoped-histories.mjs \
  --bundle /absolute/private/history-bundle \
  --manifest-sha256 <custodian-manifest-sha256> \
  --revision "$(git rev-parse HEAD)" --tree "$(git rev-parse 'HEAD^{tree}')" \
  --out /absolute/private/report/scoped-replay.json
```

The bundle contains a flat `manifest.json` and only the exact named JSON histories. Manifest version 1 has this shape (illustrative identity fields, not a replay fixture):

```json
{
  "version": 1,
  "mode": "synthetic",
  "sdkVersion": "1.28.0",
  "negativeControl": "parked-001",
  "entries": [
    {
      "id": "parked-001",
      "phase": "parked",
      "workflowId": "isnt-fixture/synthetic/10000000-0000-4000-8000-000000000001",
      "executionId": "10000000-0000-4000-8000-000000000002",
      "file": "parked-001.json",
      "eventCount": 11,
      "sha256": "<exact-history-sha256>"
    }
  ]
}
```

Use opaque case IDs and phase labels. The custodian supplies the manifest pin separately from the bundle. Each file must match its retained SHA-256, event count, consecutive event IDs and workflow/run identity in the first recorded event. Distinct captures of the same execution may occur in separate phases with different history hashes. The incompatible control must be a captured `reviewedUpdate` history that actually exercises the incompatible activity command. The loader permits at most 250 captures in eight phases, 256KiB for the manifest, 2MiB per history, 64MiB total history data and 10,000 events per history. Symlinks, hardlinks, unknown files and unsafe identities are rejected. Keep all histories outside source control.

The command builds the fixed scoped and incompatible workflow modules into a new temporary directory and replays with the installed Temporal SDK 1.28.0. It records the candidate identity and runtime source/build/compiled fingerprints, checks and negative-control result. A Git-less copied source tree is accepted with custodian-supplied revision/tree explicitly marked unverified; its fingerprints are the source evidence. An existing Git checkout must be clean with exact matching revision/tree. The report excludes raw histories, workflow/run identifiers and SDK error text. It fails on missing, incompatible or mismatched histories or an accepted negative control. A normal run removes its owned temporary build. Keep the private bundle and results under your custody.

This is offline SDK compatibility evidence. It does not reexecute activities or prove deployed worker upgrades, scheduler availability, destination behavior or a new recovery trial. Legacy v1 fixture replay remains available through the existing runtime package command.

### Host-owned infrastructure transports

The standalone commands preserve the controlled loopback defaults. A trusted application can explicitly compose a protected tenant-map API and separate executor dispatcher/worker with a `ScopedPostgresTransport` and a dedicated Temporal binding. Configuration is passed through the TypeScript host entrypoints rather than activated by environment variables alone. The API does not acquire a scheduler credential or connection.

```ts
// Host-owned values supplied by the application's infrastructure configuration.
const database = { host: databaseHost, port: databasePort, database: databaseName, ca: databaseCA };
const binding = { address: schedulerAddress, namespace: schedulerNamespace };

// Independent process compositions. The API loads only its tenant logins.
await runSharedApi({ identity, service, transport: { database, temporal: binding } }, apiEnv);
// The dispatcher and worker each load their own restricted executor login
// and scheduler API key or mutually authenticated TLS certificate/key.
await runDispatcherProcess(service, dispatcherEnv, {
  database,
  temporal: { ...binding, authentication: dispatcherAuthentication },
});
await runSharedWorker(activities, workerEnv, {
  database,
  temporal: { ...binding, authentication: workerAuthentication },
});
```

These calls are examples for separate process entrypoints. API host identity and service factories, and dispatcher/worker factories, must be provided explicitly. Configure the verified tenant-map and executor database access modes described in [DATABASE_BOUNDARY.md](DATABASE_BOUNDARY.md); all configured PostgreSQL URLs must match the transport endpoint and database exactly. Certificate verification is mandatory, and an optional host-provided CA can establish the trust root. Supply the exact canonical DNS scheduler address and dedicated namespace in the binding. The current namespace contract accepts letters, digits, underscores and hyphens, with an alphanumeric first character and up to 128 characters; check the selected managed scheduler naming scheme. Any environment values for those settings must match. Scheduler authentication supports a host-provided API key over TLS or mutually authenticated TLS, with an optional pinned server CA. The API accepts only the binding. The reference destination remains a controlled loopback origin; application business effects require their own trusted, reviewed adapter and receipt contract. Keep all credentials in the host's protected configuration and do not place them in example files or telemetry. Host entrypoints should sanitize infrastructure SDK errors before logging.

The disposable PostgreSQL TLS and controlled SDK composition tests qualify the local transport mechanics. A particular authenticated Temporal server, gateway, identity provider, credential lifecycle and production network topology require installation-specific qualification.

### Explicit production configuration profile

Set `RUN_SERVICE_MODE=production` only from a trusted host composition that supplies both authenticated infrastructure transports and a reviewed deployment policy. The production entrypoints require an explicit host service/activities factory, protected tenant-map API / executor access, and a host identity resolver with the canonical HTTPS gateway origin. The built-in fixture bearer resolver and token-registry environment option are refused. The API still listens on loopback and receives only the scheduler identity binding. External destination authorization and egress, actual gateway/identity provider, and installed TLS lifecycle remain host responsibilities.

During offline provisioning, quiesce all older API, dispatcher, worker and retirement writers before binding a production policy. Drain outstanding writes and resolve or retain any independently committed intents for exact recovery. The scoped migration owner initializes the protected database, binds scheduler and destination identity, provisions the existing admission, reconciliation and model limits, and binds the independent journal. Then bind the exact production policy from authorized application operations code:

```ts
const retentionBinding = await bindRetirementJournal(owner, journalId);
const policy = {
  version: 1 as const,
  admission: admissionLimits,
  reconciliation: reconciliationLimits,
  model: modelReservationBudget,
  retention: { ...retentionBinding, retentionMs },
};
await bindProductionPolicy(owner, policy);
```

Supply the same immutable policy in each host's existing `transport` object next to its database and Temporal configuration. The runtime verifies the canonical prebound rows, exact policy values and retirement scope before opening the API listener or connecting an executor to its scheduler. A production-bound database refuses the ordinary high-level scoped or fixture modes. The API health route rechecks the bindings and reports unavailable on drift. The application host removes unhealthy processes from traffic and owns any subsequent offline policy or runtime transition. Runtime processes cannot provision or rewrite policy. The bound retention limits fresh manual retirement cutoff and batch duration; already journaled intents remain authoritative for reconciliation.

The scoped qualification also starts the actual production API entrypoint with a separate test-owned HTTPS gateway certificate, certificate-verified protected PostgreSQL tenant pools, and a synthetic host identity resolver. It verifies admission, exact duplicate admission acknowledgement, cross-scope denial, and durable pending delivery without scheduler credentials. The gateway fixture is not an identity provider or a deployed reference gateway.

This profile qualifies configuration acceptance and policy enforcement. It requires the host to supply actual authenticated infrastructure, independent journal storage and maintenance, authorized identity and connectors, network restrictions, tested backup/restore and production observability. Activation, scheduled retention, physical deletion and installed service health require separate verification.

| Host setting                             | Scoped contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RUN_SERVICE_MODE`                       | Set to `scoped` for the reference API and worker or `production` in the explicit protected host composition. The API listens on IPv4 loopback. `RUN_SERVICE_PORT` selects its port.                                                                                                                                                                                                                                                                                                               |
| `RUNTIME_DATABASE_URL`                   | Dedicated loopback PostgreSQL database with explicit port, database, user and password and no query options. Scoped code fixes encoding, TLS mode and search path and rejects ambient replication/binary mode overrides. First initialization checks for existing user relations, then atomically marks the database. Current fixture binaries refuse a scoped database. Older binaries and privileged database clients need separate infrastructure access controls.                             |
| `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` | Explicit literal loopback address with port and an existing, dedicated, non-default namespace. The scoped worker registers the v2 reviewed workflow, receipt lookup and document report workflows. The database pins the address and namespace.                                                                                                                                                                                                                                                   |
| `DESTINATION_URL`                        | Worker-only HTTP loopback origin serving the controlled record/effect/receipt contract. Its origin is pinned on first worker binding. Continuity of the destination's actual storage is an operator responsibility.                                                                                                                                                                                                                                                                               |
| `RUN_SERVICE_AUTH_TOKENS`                | API-only JSON array of `{tokenSha256, tenantId, actorId, role, expiresAt}`. Supply digests of strong existing host-managed bearer credentials. Each entry has a lowercase 64-hex digest, a canonical tenant key of 1–64 lowercase ASCII characters with alphanumeric endpoints and internal hyphens or underscores, a stable actor ID, the runner or reviewer role, and expiry in epoch milliseconds. These mappings load at process start. The host owns subject identity across token rotation. |

Use `runClient(origin, {bearerToken})` from `@isnt/contracts/shared-run` for the literal loopback reference transport. An application host that supplies a trusted TLS-terminated API origin can explicitly construct `runClient(origin, {bearerToken, trustedHttpsOrigin: origin})`. Both values must be the same canonical HTTPS origin with no path, query, fragment or user information. The browser uses its own HTTPS origin only in a secure context. Scoped requests remain pinned to that origin, refuse redirects and omit cookies and referrers. The host must obtain the configured origin from trusted deployment configuration. The existing runtime server, PostgreSQL and scheduler reference profiles remain local-loopback fixtures. TLS termination, network policy and actual service authentication require installation verification. Use a separate client for the reviewer. Both admission routes share one ledger. The host-owned definition registry pins profile, execution kind, workflow target and command capabilities for each version. `GET /v1/runs?after=<uuid>` lists up to 25 runs in UUID order with an optional `nextCursor`. Runners see their own runs, and reviewers see the other actors’ runs in their tenant. The detail endpoint still enforces its existing independent read and review rules. A runner can see and revise their own proposal. A separate reviewer can read a run within their tenant and approve or reject it. Each scoped operation, command receipt and event replay uses the same run visibility policy. The API rejects fixture headers and rechecks credential expiry during streams and after acquiring write locks.

For a host-owned HTTPS gateway, pass the same `trustedHttpsOrigin` to `runSharedApi({identity, service, trustedHttpsOrigin}, env)`. This opt-in requires the host's identity resolver and protected tenant-map database configuration. The API listener stays on loopback. The gateway must terminate TLS, forward to that local listener and preserve the configured public authority in `Host`. The API checks any incoming `Origin` against the configured HTTPS origin, rejects requests from non-loopback peers and does not use forwarded headers to select authority. Health probes must use the configured `Host` in this mode. Host and loopback checks constrain the upstream interface. The gateway must enforce its TLS and forwarded-header policy, and the host identity resolver must authenticate the bearer independently of those headers. Scoped data access retains the usual tenant, role and review checks. The standalone reference startup retains the loopback-origin restriction.

At `awaiting_review` the snapshot shows tenant, record, proposed value, safety, test scenario, revision, operation ID and proposal digest. The owner sends `{version:1,type:'proposal.revise',requestId,expectedDigest,nextValue}` to the run's commands link. A revision creates a new operation and digest. The reviewer sends `{version:1,type:'review.decide',requestId,proposalDigest,decision}` after reading that revision. The worker checks the persisted independent approval before claiming the effect. The ledger permits one first dispatch in this profile. A repeated or ambiguous attempt reads the destination receipt. A matching receipt completes the effect. A missing, unavailable or mismatched receipt yields a durable unknown. An independent reviewer can submit `{version:1,type:'effect.reconcile',requestId,proposalDigest,operationId}` for a terminal unknown. The separate bounded workflow reads only the pinned destination and stores the checked receipt or a specific missing, unavailable, invalid or expired lookup result. An exact retry returns the same command ID. A completed unsuccessful lookup can be tried again with a new request ID. The original effect and run retain the unknown outcome; a verified receipt appears separately, including after reconnect.

Scoped replay keeps the effect result and the run's terminal transition as separate events. For a direct success, both carry `type: "succeeded"`. A terminal unknown can also have separate effect and run entries. Their optional `subject` is `effect` or `run`, respectively. Each retains its own event ID and can be resumed with the same cursor rules. Scoped replay includes a stable run trace ID and the committed wall-clock timestamp for newly recorded events. Historical rows without known timestamps keep that omission. The optional scoped worker telemetry uses the same trace correlation for destination calls without exporting source content, tenant or actor labels.

If a required owner or reviewer role has been withdrawn before the first effect claim, the worker durably records one operation-specific `effect_role_revoked` event and audit entry, then refuses the claim. The effect remains pending at epoch zero. After terminal failure is recorded, an authorized snapshot returns `status: "failed"` and `outcome: { "kind": "refusal", "reason": "role_revoked" }`. This reason requires the matching persisted denial and untouched effect; older failed runs remain readable with their original outcome. A previously claimed effect still uses the existing receipt-only recovery contract. The scoped browser displays the refusal reason and the distinct blocked-effect replay event.

The dispatcher alternates due starts and commands, using spare slots for either. Each pass handles up to 20 attempts. PostgreSQL leases scoped start attempts for eight seconds and other attempts for 30 seconds, then fences late writes by attempt number. Scoped starts reuse the same immutable scheduler workflow ID. Existing in-flight lease expiries survive an upgrade, so startup during a mixed-version rollout may initially retain an older start lease. Each Temporal call gets a two-second deadline. An unconfirmed delivery retries under the same workflow or update ID with backoff from 0.5 to 30 seconds. The scoped command receipt exposes `delivery.status`, `attempts` and an optional sanitized `reason`. An unapplied review or revision has a null result while delivery is unconfirmed. Receipt lookup and cancellation distinguish their durable application outcome from scheduler delivery. The dispatcher checks committed application evidence when acknowledgements are lost. An expired unapplied review is rejected. An approval that already committed keeps its recorded outcome. The run snapshot and destination receipt describe the separate effect outcome.

### Admission, cancellation and the read-only report

The scoped profile serializes admission per tenant, across processes and both definitions. The host defaults are 64 outstanding runs and 120 new logical runs per rolling hour, with a ten-minute pre-authority deadline. Exact retries are checked before quotas. The hourly ledger uses PostgreSQL time; migration derives earlier admissions from the original persisted expiry. Expired pre-authority runs are swept in bounded batches and do not consume outstanding capacity. Approved effects remain counted until their outcome is recorded. Quota exhaustion returns HTTP 429. A reference installation can provision lower deployment-wide caps with `Store.bindAdmissionLimits({ outstanding, hourly })` from its trusted migration-owner setup before opening admission traffic. The immutable protected metadata binding is read inside the admission lock by every upgraded API instance. Both values must be positive integers within the existing 64/120 ceilings. A malformed binding blocks new admission and fails the store readiness check. Authenticated exact retry retains its original receipt path. The owner must upgrade every admission writer before binding custom limits. Per-tenant overrides, live policy changes and provider spend reservations are separate work. Approved runs whose workflow has not projected a terminal result are checked by a bounded recovery lane. Only positively identified closed scheduler evidence permits recovery under the run/effect lock; a persisted receipt is reused, claimed ambiguous operations remain unknown, unclaimed expired work is refused, and unavailable/running scheduler evidence retains capacity. A late completion cannot override the recovered result.

The scoped deadline handler consults the committed review and current proposal after the timer, including an in-flight review acknowledgment. An already committed approval remains in the audit; a first effect claim after its deadline is still forbidden.

The owner can submit `{version:1,type:'run.cancel',requestId,expectedDigest}` when the snapshot permits cancellation. Cancellation commits a terminal `cancelled` state under the run lock, before an effect has authority, or while a report is still processing. A previously accepted review decision prevents cancellation. The delivery receipt separately tracks the scheduler cancellation request. Ambiguous starts retain cancellation delivery until acknowledgment or the two-minute deadline. The business cancellation remains effective while delivery is uncertain. A report completion after cancellation cannot replace its outcome.

New native document-report workflows use the `document-report-cooperative-cancellation-v1` Temporal patch to schedule a five-second heartbeat timeout, heartbeat once per second during the activity and wait for activity cancellation acknowledgment. The original eight-second attempt and sixty-second schedule deadlines remain in force. The report activity combines scheduler cancellation with the existing bounded destination request and module deadline, stops additional host calls after cancellation reaches it, and leaves any committed model reservation in the durable budget. The run lock preserves the committed cancelled result. Earlier unmarked histories retain their original activity schedule for replay. Keep the patch branch available while such histories may execute or replay.

`document-report@1` is a read-only background job. Submit the following shape to either admission route using a runner bearer. The report source is limited to 4,096 UTF-16 code units and the scoped submission body to 26 KiB; strings must be representable as PostgreSQL JSONB.

```json
{
  "version": 1,
  "requestId": "<uuid>",
  "workflow": "document-report",
  "input": {
    "sourceId": "inspection-note-1",
    "text": "Record: record-001\nObserved value: synthetic original"
  }
}
```

The host-owned deterministic module accepts the exact two-line source format and performs only a scoped GET of `record-001` from the pinned controlled destination. Missing or ambiguous source fields yield `needs_evidence` without a lookup. The result distinguishes `matched`, `difference`, `needs_evidence` and `record_unavailable`. It binds the exact source digest, literal source evidence and bounded record observation/digest. The scheduler arguments contain only the run ID and digest; source text stays in PostgreSQL. The report uses the common admission/outbox, lifecycle, scope, event and audit records, with a fenced completion epoch and immutable result. It allocates no proposal, decision or effect record. It does not invoke a model or OCR and the record observation is synthetic. A report's successful run status means the bounded report was recorded; its comparison status states whether evidence was sufficient.

[Architecture overview](../../docs/architecture/overview.md)

## Use the scoped browser page

From the repository root, run the following command with the installed web and runtime dependencies, Node 24 or later, and local PostgreSQL utilities.

```sh
npm run demo:scoped-browser
```

Open the printed loopback URL. The command builds the existing web app and shared service into a temporary directory. It starts a private PostgreSQL cluster, the scoped HTTP API and a SQLite destination. The page identifies the controlled Temporal boundary. The dispatcher calls an in-process client that runs the native prepare, revise, decide, write, transition, receipt-lookup and report activities.

SIGINT (Control-C) and SIGTERM request shutdown during startup and after readiness. On POSIX hosts the launcher stops its own build and initialization process groups. If PostgreSQL startup is already in progress, it waits for the start command to settle before requesting a fast stop of the private cluster. Other in-flight setup and cleanup can take time. Credential expiry also closes a ready interactive fixture. The launcher removes its temporary data after shutdown. If the OS refuses to stop an owned command group, or the launcher cannot confirm the database stopped, it exits with an error and prints the retained directory for inspection. An interrupted automated check exits unsuccessfully. Evidence already written under `.artifacts` is retained.

1. Open the temporary token file named in the terminal. In one browser window, connect with the runner token and submit a proposed value. In a separate browser context connect with the reviewer token and open the proposal from the tenant run list, or use its run link.
2. In the runner window, save a revised value. In the reviewer window, refresh the run to read the revised value, revision number, record, operation and digest. Approve that revision.
3. Read the resulting status and receipt. Reload the run link and reconnect with an authorized token to read the persisted receipt and history. The link contains the run ID. Bearer tokens stay in memory. The reviewer can also reject the displayed revision. The runner can cancel before review authority is accepted.
4. Submit a read-only document report with the source ID and exact two-line example above, then open its comparison and evidence in either authorized context.

For the automated browser journey, run `npm run test:scoped-browser`. The check uses separate tenant and executor database logins and exercises an application-owned synthetic reviewed capability through the shipping HTTP API, compact activity references and the scoped browser. It verifies exact admission and revision retries, immutable versioned evidence across revised arguments, stale/self/cross-scope review denial, a separate reviewer approval, receipt lookup after a controlled postcommit acknowledgment loss, one destination effect, and persisted replay on desktop and mobile. The same automated journey submits a pinned evidence report headlessly and verifies that the authorized browser renders the versioned reference and context digest after the host catalog content becomes unavailable. Custom capability and report fixtures are registered only in the automated check. The interactive launcher retains the built-in examples. It requires an already-installed Playwright module and compatible Chromium executable. Set `PLAYWRIGHT_MODULE` to the absolute module directory and `CHROMIUM_EXECUTABLE` to the absolute binary path when using an existing installation outside this workspace. The command writes its results under a fresh `.artifacts/scoped-browser-check-*` directory. Both npm commands call `scripts/scoped-browser.mjs`; its direct `--serve` and `--check` forms remain available.

In a separately provisioned scoped API and worker topology, the API accepts an optional `RUN_SERVICE_WEB_DIST` pointing at a **built** `apps/web` directory. It serves the shared-run entry and the JS/CSS assets referenced by that entry on the API's own loopback origin. `GET /v1/session` returns the authenticated actor, role, tenant, expiry and delivery runtime. The normal service entry point constructs the Temporal client. The controlled executor exists only in the disposable browser launcher.

## Verify

Run `npm run test:scoped-runs` from the repository root for scoped service checks with synthetic data. Qualify real infrastructure and integrations separately.

## Synthetic qualification limits

The report contract can read a trusted terminal historical record with retired content while preserving the original receipt, scope and audit history. See [historical report content state](REPORT_MODULES.md#historical-report-content-state). A separate owner-maintenance library can retire an exact terminal report after independently durable intent, then reapply that intent to an older terminal backup under a host-held writer freeze before restoring service. The [optional scheduled maintenance window and independent PostgreSQL journal adapter](REPORT_MODULES.md#optional-scheduled-maintenance-window) are available to a deliberately provisioned host. Installed maintenance supervision, independent journal storage durability, least-privilege maintenance authority, physical erasure and multi-store retention remain installation gates.

No Continue-As-New is used. Trusted report modules can opt in to a deployment-wide [planned model reservation budget](REPORT_MODULES.md#reserve-a-planned-model-budget), enforced per tenant without an additional provider request. Remaining framework gates include artifact storage and retention, provider billing and usage reconciliation, production-shaped runtime and fleet upgrade qualification, full multi-store recovery and operational SLOs. Actual identity/connector selection and model/task quality belong to each installation.
