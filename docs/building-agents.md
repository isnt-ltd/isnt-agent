# Building an agent with Isn't Agent

This guide is for a developer preparing an application on the framework. A specific customer workflow, identity provider and linked destinations are application choices. The reusable foundation is the run lifecycle, authorization, typed contracts, review and effect ledger, model and tool boundaries, and operational evidence.

## 1. Start with the reference application

Use the [source quickstart](../README.md#run-a-scoped-update-with-two-people). With the locked dependencies installed and local PostgreSQL utilities available, run the source-based browser launcher.

```sh
npm run demo:scoped-browser
```

The printed URL opens the scoped workspace. Connect with the disposable runner token in one browser context and the reviewer token in another. Submit a record update, revise the proposed value, approve its current revision and reload the reviewer page to see the persisted receipt. Try a document report from the runner page and view its evidence as the reviewer. Stop the launcher with Control-C. It owns its temporary database and destination; it reports incomplete cleanup if ownership cannot be confirmed.

This uses controlled scheduler delivery. The [runtime guide](../runtime-fixture/run-service/README.md) describes separate API and worker processes.

To create an application source scaffold, export a new directory.

```sh
npm run generate -- --source --out ../my-agent --name my-agent
```

The generator copies source, both package locks and a source hash manifest. The package is editable and includes the reference application. The generated README specifies the prerequisites. Private grading data, prior evidence and compiled products are excluded.

## 2. Choose the job and its authority

Start from the task a person wants to accomplish. For example, a procurement application might let a user compare a supplier notice with an inventory record and present the differences, or propose a change to a specific item for an authorized colleague to approve.

An application developer supplies the business inputs, result schema, permitted data and operation, and the task form. The framework supplies the common lifecycle: admission, progress, independent review when required, durable outcomes, replay and execution evidence. Use the [application SDK](developers/application-sdk.md) to register these definitions and [embed the workspace](../apps/web/README.md#embed-the-scoped-run-workspace) to present them to users. The [application quickstart](developers/quickstart.md#3-author-an-application-defined-agent) shows a complete synthetic example.

A durable job should have a single, explicit business outcome. A reviewed record update needs a target, proposed value, evidence and permission to write. A document comparison can have a read-only report as its outcome. Define inputs, outputs, errors, allowed tools, review policy, expiry, resource limits and required evidence before adding a model. Use a stable operation key across retries where the job changes external state.

The framework currently demonstrates two scoped shapes through one service:

- `synthetic-update@1` has an immutable proposal, separate reviewer and independently bound destination receipt. Review binds the operation and exact digest. A changed proposal supersedes the old operation. An ambiguous first write remains unknown until a bound receipt can be found.
- `document-report@1` accepts bounded literal text and emits a typed comparison/evidence result. It uses a scoped record lookup and has no write operation.

Both use `RunService`, PostgreSQL admission/outbox, the same scoped read and event contract and native Temporal workflows. The teaching chat API has its own session contract and does not establish the scoped job's permissions.

## 3. Find the extension points

| Responsibility            | Source and contract                                                                                                                                                                       | Application work                                                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run definition and schema | [Application SDK](developers/application-sdk.md), [definitions.ts](../runtime-fixture/src/definitions.ts), [contracts.ts](../runtime-fixture/src/contracts.ts)                            | Register a pinned report or reviewed capability with strict schemas. Extend shared runtime definitions only when adding a genuinely new execution kind.                                      |
| Admission and lifecycle   | [RunService](../runtime-fixture/run-service/src/service.ts), [Store](../runtime-fixture/src/store.ts), [dispatch](../runtime-fixture/run-service/src/dispatch.ts)                         | Reuse durable request receipt, idempotency, command ledger, audit, limits, cancellation and replay. Extend the persistence shape deliberately if a job needs new evidence or outcomes.       |
| Durable execution         | [scoped workflows](../runtime-fixture/src/scoped-workflows.ts), [workflow implementation](../runtime-fixture/src/workflows.ts), [native activities](../runtime-fixture/src/activities.ts) | Keep workflow orchestration deterministic. Put provider calls, destination access, extraction and other external I/O in bounded activities. Add replay and fault tests for workflow changes. |
| Identity                  | [HTTP identity resolver](../runtime-fixture/run-service/src/auth.ts), [API](../runtime-fixture/run-service/src/api.ts), [Store](../runtime-fixture/src/store.ts)                          | Authenticate server-side, map to a current tenant/actor/role and expiry, and withdraw revoked roles via the host store interface. Never let a prompt select credentials or grant rights.     |
| Model routing             | [routing package](../packages/routing/PROVIDER_CONTRACT.md), [routing exports](../packages/routing/src/index.ts)                                                                          | Configure eligible provider/model routes, required capabilities, output schema, deadline, budget and allowable fallback. Treat output as untrusted until validated.                          |
| Tools                     | [tool registry](../packages/tools/README.md), [tools exports](../packages/tools/src/index.ts)                                                                                             | Supply trusted host context, register bounded operations and validate arguments separately from the model. Required approvals must bind the exact intended action.                           |
| External destination      | [destination transport](../runtime-fixture/src/destination-client.ts), [receipt binding](../runtime-fixture/src/contracts.ts)                                                             | Implement an authenticated, bounded connector with stable idempotency and read-only receipt lookup. Define the actual destination's operation key and recovery contract.                     |
| Client                    | [shared client contract](../packages/contracts/src/shared-run.d.mts), [scoped workspace](../apps/web/src/shared-run/scoped.tsx)                                                           | Reuse the same API from the UI, CLI or triggers. Display the exact proposal and evidence, drive actions from allowed commands, restore committed events by cursor.                           |
| Measurement               | [telemetry package](../packages/telemetry/INTEGRATION.md), [model evaluation harness](../packages/evals/model-harness/README.md), [operations ADR](adr/observability-security.md)         | Add representative cases, bounded metadata and assertions for policy, quality, resource limits, and degraded behavior. Qualify the actual provider and destination before using real data.   |

When using a report module with a planned model reservation, supply the host's reserved `plannedModelUnits` to the routing engine and conservative per-attempt units in the trusted catalog. The [routing contract](../packages/routing/PROVIDER_CONTRACT.md#bind-a-durable-planned-model-reservation) checks all selected fallback attempts before any provider call and pins the declared plan. Use installation-qualified bounds and actual billing evidence for operational spend decisions.

The built-in registry is a fixed set of reviewed TypeScript declarations. An application can register a trusted read-only report module with its own strict input and output schema and a manifest pinned to the reviewed build. The [report-module guide](../runtime-fixture/run-service/REPORT_MODULES.md) includes the host composition and client submission contract. The integration test exercises routed model validation, a bounded tool read, a persisted typed result and refusal after uncertain invocation. The shipped entrypoints register no custom modules. Scoped tenant keys support canonical, bounded host-owned identifiers. Applications can also register reviewed effects with their own pinned resource, argument and receipt schemas. See [reviewed capabilities](../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md) for the descriptor, host policy, adapter and revision-bound client contract. The reference destination remains synthetic.

For a report backed by document or record evidence, register a versioned host evidence policy and submit bounded immutable references. The host catalog checks tenant scope and resolves exact UTF-8 snapshots at admission. The runtime persists the verified context, binds the result and leaves the payload out of scheduler history. The [report evidence contract](../runtime-fixture/run-service/REPORT_MODULES.md#bind-a-report-to-immutable-evidence) includes the wire format and host responsibilities. A [reviewed capability](../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md#bind-an-effect-to-immutable-evidence) uses the same reference and catalog contract, binding an immutable context digest across argument revisions before approval and rechecking current authority at first dispatch. Application storage and retention remain explicit choices.

A report module can also pin [`citedOutputFields`](../runtime-fixture/run-service/REPORT_MODULES.md#cite-exact-evidence-locations-in-a-report) and return exact source-version and UTF-8 byte-range locators for those fields. The runtime verifies the locators against the admitted snapshots and binds them to the output and context digests. The operator can inspect those locations in the authorized result. A reviewed capability can pin `citedArgumentFields` and use the same locator shape on its initial arguments and subsequent revisions. Approval binds the exact proposal digest, including the citations, and an effect claim revalidates the stored context and required fields. See the [reviewed capability contract](../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md). The host still owns task-specific semantic evaluation of whether the cited passage supports the claim.

The host's maintenance owner can invoke a [bounded logical retirement batch](../runtime-fixture/run-service/REPORT_MODULES.md) with an explicit tenant, retention duration, journal and page limit. The process uses the database clock, reconciles committed intents before discovering later eligible terminal reports and returns an owner-held continuation cursor. Application code supplies the actual retention policy and maintenance schedule separately. The [independent PostgreSQL reference journal](../runtime-fixture/run-service/REPORT_MODULES.md#independent-postgresql-reference-journal) implements the journal compare-and-swap and freeze/release contract using a separately provisioned host database; installation storage durability, authority and cutover remain host responsibilities. The shared [API and client reference](../runtime-fixture/run-service/README.md) also documents the opt-in canonical HTTPS origin for a host-owned gateway that forwards to the protected loopback API using a host identity resolver and tenant-map configuration.

For custom application code, start with the [application SDK](developers/application-sdk.md) to compose one trusted definition across the API, dispatcher and worker entrypoints. Use `runSharedApi({identity, service})`, `runDispatcherProcess(serviceFactory)` and `runSharedWorker(activityFactory)` to reuse the configured protected stores, readiness, scheduler connection and graceful shutdown lifecycle. The [database boundary](../runtime-fixture/run-service/DATABASE_BOUNDARY.md) and [report module guide](../runtime-fixture/run-service/REPORT_MODULES.md) show the composition. The standalone default commands initialize only built-in workloads. The application host can supply an explicit authenticated infrastructure transport for a protected topology. The API receives only the scheduler address and namespace binding, while the dispatcher and worker each receive their own authenticated scheduler configuration. PostgreSQL transport is pinned to the configured DNS endpoint, port and database and verifies TLS certificates. See the [host transport composition](../runtime-fixture/run-service/README.md#host-owned-infrastructure-transports). The local fixture behavior remains the default.

For the production configuration profile, use `RUN_SERVICE_MODE=production` and the [explicit host composition and immutable production policy](../runtime-fixture/run-service/README.md#explicit-production-configuration-profile). It requires the verified tenant-map and executor login patterns, both infrastructure transports and the owner-provisioned admission, reconciliation, model and retention bindings. The default development commands remain scoped or synthetic. The host's installed infrastructure and application-specific authentication, connectors and operations still need qualification.

For operator visibility, a trusted dispatcher host can opt into a fixed, metadata-only [authoritative operational snapshot](../runtime-fixture/observability/README.md#authoritative-scoped-operations-snapshot). This reports durable run, effect and delivery state from the executor's verified Store and explicitly indicates capped or unavailable observations. The host supplies the synchronous observation sink and owns the monitoring and alerting configuration.

### Identity and review lifecycle

The reference API accepts `HostIdentityResolver`, an asynchronous or synchronous host interface over the incoming HTTP request. It must return a validated `AuthenticatedPrincipal` with a tenant, actor, role and expiry. The fixture bearer digest adapter is one resolver. An application can supply a trusted real identity and membership adapter without changing the run transport. Membership state remains a host responsibility. The shared store provides monotonic role withdrawal and rejects revoked roles on first claims and authenticated commands/reads. The [host database boundary](../runtime-fixture/run-service/DATABASE_BOUNDARY.md) supports verified per-tenant login pools, a separate restricted executor and a withdrawal-only authority. Its startup validation checks installed policy and privilege integrity. A revoked approval cannot authorize a new first-write claim; receipt-only recovery of an already dispatched effect can continue. For a destination that must reject even a request already authorized and in flight, its own authority fence is required.

## 4. Build and verify the interface

With both dependency sets installed, run the applicable checks. Use a designated temporary directory for generated output.

```sh
npm run typecheck
npm test
npm run test:scoped-runs
npm run test:scoped-browser
npm run test:scoped-load -- --access tenant-map --out /path/to/output/load-evidence.json
npm --prefix runtime-fixture run build:release
npm run build -w @isnt/web -- --outDir /path/to/output/web --emptyOutDir
node runtime-fixture/scripts/verify-shared-release.mjs runtime-fixture /path/to/output/web
```

The load check submits 1,000 synthetic HTTP jobs in groups of 50 ready requests, uses real PostgreSQL and independently counts destination effects and duplicate operations. Use `--access tenant-map` to exercise a separate restricted PostgreSQL login for each tenant. The check invokes native activities through a controlled scheduler and measures terminal snapshot retrieval, not real Temporal task queue or SSE latency. It also reconnects every run.

The release verifier loads the shared API, checks the scoped page/assets and compiles the scoped workflow bundle with the actual Temporal SDK. Packaging the candidate for a specified environment additionally requires a locked dependency installation and topology rehearsal. The root Dockerfile's `shared-runtime` target contains both the matching API and worker. See the run-service runbook for the distinction between packaging and starting an isolated stack.

Add negative tests before calling a new job supported. Cover invalid schema, unknown tool, expired/revoked identity, cross-tenant and stale revision, exact retry, conflict, cancellation, partial delivery and loss of acknowledgment. Count external effects independently. Test the same typed result and event replay through headless and browser entry points where both are provided. For model-backed work, attach required successful, invalid, missing-evidence and unsafe-proposal cases to a versioned eval manifest.

## 5. Qualify the framework and the application

Qualify each application separately with representative cases and its actual identity, model, destination and deployment configuration. Local fixtures do not authorize live operations.
