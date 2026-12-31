# Architecture overview

The [builder guide](../building-agents.md) maps lifecycle, identity, tools and model boundaries to source. The root README describes the teaching app, scoped service and fixture entry points.

The teaching application combines a React client, TypeScript HTTP API and PostgreSQL. The scoped service uses host-owned versioned definitions, admission and outbox records, scoped identity, durable workflows and explicit review for external effects. Temporal orchestrates supported fixture workflows while activities own I/O. Routing validates provider capabilities and output contracts. The host enforces business evidence and authority beyond schema validity.

## Shared runtime ownership

```mermaid
flowchart LR
    Client[React or headless client] --> API[Scoped shared API]
    Identity[Host identity resolver] --> API
    API --> TenantDB[(Tenant-bound PostgreSQL pool)]
    TenantDB --> Ledger[(Admission, outbox, audit and operation ledger)]
    Dispatch[Standalone dispatcher] --> Ledger
    Dispatch --> Temporal[Temporal workflows]
    Temporal --> Worker[Executor activities]
    Worker --> Ledger
    Worker --> Destination[Bounded destination and receipt lookup]
    Worker --> Registry[Trusted application module registry]
    Registry --> Capabilities[Host model and read adapters]
    Capabilities --> Router[Routing and tool contracts]
    Worker --> Telemetry[Metadata-only exporter]
    Ledger --> API
    API --> Client
```

The API authenticates transport requests and chooses an independently verified tenant pool. It records admission, review and commands inside PostgreSQL before acknowledgment. The dispatcher owns scheduler delivery and recovery, the worker owns activity execution, and neither needs tenant API credentials. The [database boundary](../../runtime-fixture/run-service/DATABASE_BOUNDARY.md) describes the restricted login roles, migration owner, current membership withdrawal and startup policy verification.

The portable execution unit is a versioned definition. The built-in reviewed update binds the approved digest to an operation and recovers uncertain receipts without a new write. The deterministic report and [trusted report-module extension](../../runtime-fixture/run-service/REPORT_MODULES.md) share the read-only lifecycle. A module pins developer code and schemas through a manifest, reserves the declared model or read invocation before a host call and refuses uncertain redelivery. The reference module exercises the existing routing package with a controlled provider. A host supplying another module supplies its own schema, policy, capability implementation and verified manifest.

| Boundary                         | Owning source                                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared wire types and client     | [packages/contracts](../../packages/contracts)                                                                                                          |
| Typed model and route validation | [packages/routing](../../packages/routing)                                                                                                              |
| Local tool implementations       | [packages/tools](../../packages/tools)                                                                                                                  |
| Scoped HTTP and persistence      | [runtime-fixture/run-service](../../runtime-fixture/run-service) and [native runtime](../../runtime-fixture/src)                                        |
| Source scaffolding               | [packages/cli](../../packages/cli)                                                                                                                      |
| React interfaces                 | [apps/web](../../apps/web)                                                                                                                              |
| Metrics and quality              | [packages/telemetry](../../packages/telemetry), [packages/evals](../../packages/evals) and [runtime observability](../../runtime-fixture/observability) |

Applications compose the same scoped service using trusted [report modules](../../runtime-fixture/run-service/REPORT_MODULES.md) and [reviewed capabilities](../../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md). Their versioned manifests, strict schemas and host policy are shared across the API, dispatcher and worker. Only the worker receives the actual adapters. Reviewed capability delivery references the persisted proposal and records a receipt independently of scheduler history.

An implementation can contain multiple independent agent applications. The [multiple-agent developer guide](../developers/multiple-agents.md) describes the `agents/` source convention and separate configured runtime boundaries that the current tenant-scoped service needs for independent agent authority.

The teaching session path in `apps/server` remains a separate reference for streaming, model routing and local tools. The shared run service does not rely on that process for durable workflow delivery. Reuse the shared packages and contracts when composing a new application.

Preserve the contracts and execution boundaries in the [provider contract](../../packages/routing/PROVIDER_CONTRACT.md), [durability decision](../adr/durable-execution.md) and [security decision](../adr/observability-security.md). Record consequential architectural decisions in `docs/adr/` with context, alternatives and consequences.
