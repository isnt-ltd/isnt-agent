# Architecture overview

Your application defines a job, the people allowed to run it, and the systems it can reach. Isn’t Agent provides two pieces you can use together or independently. The **routing SDK** handles individual requests to providers. The **scoped run service** tracks a job across requests, workers, and review decisions.

[Turns and runs](#turns-and-runs) · [Runtime diagram](#how-a-run-reaches-a-worker) · [Packing label example](#from-a-packing-slip-to-a-shipping-label) · [Source map](#where-to-change-things)

## Turns and runs

|                        | Turn                                                                                                                 | Run                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| What starts it?        | Messages and a routing policy                                                                                        | A typed request from an authenticated caller                                           |
| What do you get back?  | Events such as text, tool requests, and a final result                                                               | An admission receipt, then a history and an outcome you can look up by run ID          |
| Where does state live? | In the journal supplied by the host. The npm starter keeps it in memory.                                             | PostgreSQL stores requests, decisions, and results. Temporal tracks workflow progress. |
| Where do I start?      | [Route a local turn](https://github.com/isnt-ltd/isnt-agent/blob/main/distribution/agent/README.md#run-a-local-turn) | [Run a job locally](../developers/quickstart.md)                                       |

A turn keeps the same ID and journal if an early failure allows a [fallback to another provider](../../packages/routing/README.md#safe-fallback-and-adapter-seam).

A report can call a model through the router, use a read adapter, or compute the answer in TypeScript. The [region check](../../runtime-fixture/run-service/src/examples/region-agent.ts) compares a submitted value with a trusted record. It returns a typed result even when the values disagree.

The [teaching chat](../developers/teaching-app.md) is a separate example. Its HTTP server saves turn events in PostgreSQL and streams them to React. Reconnecting resumes the display from the last event. The scoped service can run without that server or any browser.

## How a run reaches a worker

A **scoped** request runs under a verified identity and tenant. The host configures the same versioned job definitions for the API, dispatcher, and worker. Only the worker needs the adapters that call models, read external records, or deliver changes.

```mermaid
flowchart TD
    Client([React, CLI, or your service]) --> API[Scoped API]
    Host([Host identity and policy]) --> API
    API -->|admit job| DB[(PostgreSQL)]
    DB -->|outbox| Dispatch[Dispatcher]
    Dispatch --> Workflow[Temporal workflow]
    Workflow -->|activities| Worker[Worker]
    Worker -->|results and receipts| DB
    Worker --> Read[Model and read adapters]
    Worker -->|approved change| Destination[Destination]

    classDef service fill:#1c2a42,color:#fff,stroke:#8197b5
    classDef store fill:#ff826b,color:#0a1224,stroke:#cc4f3a
    classDef edge fill:#e9ecf2,color:#142136,stroke:#8197b5
    class API,Dispatch,Workflow,Worker service
    class DB store
    class Client,Host,Destination,Read edge
```

- **API.** The host authenticates the caller. The API checks the request against the application policy and uses a database connection for that tenant. It saves the run and a command to start it in one transaction. The admission receipt means the service accepted the job.
- **Dispatcher.** The pending commands form an **outbox**. The dispatcher reads the outbox and delivers commands to Temporal. This lets it recover if the API commits a request and the scheduler is unavailable.
- **Workflow and worker.** The workflow coordinates deadlines and decisions. Worker activities perform I/O and record outcomes. A destination receipt confirms an external action. A client can reopen the run to see its history and final status.

The [local browser launcher](../developers/quickstart.md#run-a-scoped-update-with-two-people) uses controlled scheduling and disposable storage. For a deployment with Temporal, see [process configuration](../../runtime-fixture/run-service/README.md#host-owned-infrastructure-transports), [database roles](../../runtime-fixture/run-service/DATABASE_BOUNDARY.md), and the [durability decision](../adr/durable-execution.md).

## From a packing slip to a shipping label

The [packing example](../../runtime-fixture/run-service/src/examples/packing-label.ts) handles a slip that says `Order: BOX-123` and `Units: 5`. Reading the slip and issuing a label are **two separate runs**.

1. **Read the slip.** The `packing-slip@1` report validates the input and extracts the order and quantity. It has no permission to issue a label. An application that only needs the data can stop here.
2. **Propose a label.** The client reads the completed report and builds a `packing-label@1` request for standard delivery. The host checks the tenant, order, quantity, and permitted delivery methods, even if the caller bypasses the client.
3. **Review the exact change.** The runner switches delivery to express. The revision gets a new operation ID. An attempt to approve the old revision fails. A different authorized reviewer in the same tenant can approve the current one.
4. **Confirm the result.** The worker calls the destination adapter. Its receipt must match the operation and the approved order, quantity, and delivery method.

**What if the destination doesn’t respond?** The worker automatically looks up the receipt. A verified match completes the run successfully. Otherwise, the run ends with an unknown outcome. An authorized reviewer can later request [reconciliation](../../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md#submit-revise-review-and-recover) with `effect.reconcile`. A receipt found then is added to the audit history alongside the original unknown outcome. Neither lookup repeats the write.

The [integration test](../../runtime-fixture/run-service/test/examples/packing-label.ts) verifies that self-approval, a stale decision, and a reviewer from another tenant all fail. It counts exactly one write at the synthetic destination.

The host must verify permissions independently of any report ID or hash supplied by the client. If an action must depend on a particular source document, [bind it to evidence verified by the host](../../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md#bind-an-effect-to-immutable-evidence).

## Where to change things

| I want to change…                  | Start here                                                                          | Read next                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| The job, inputs, or tenant policy  | [Application SDK](../developers/application-sdk.md)                                 | [Application definition](../../runtime-fixture/run-service/src/application.ts)                                               |
| Model selection and fallback       | [Provider contract](../../packages/routing/PROVIDER_CONTRACT.md)                    | [Router](../../packages/routing/src/index.ts)                                                                                |
| Which tools can run                | [Tool registry](../../packages/tools/README.md)                                     | [Host review and privacy](../../packages/tools/README.md#host-review-and-privacy)                                            |
| Authentication and admissions      | [Identity resolver](../../runtime-fixture/run-service/src/auth.ts)                  | [Run service](../../runtime-fixture/run-service/src/service.ts) and [store](../../runtime-fixture/src/store.ts)              |
| Workflow scheduling or recovery    | [Dispatcher](../../runtime-fixture/run-service/src/dispatch.ts)                     | [Workflows](../../runtime-fixture/src/scoped-workflows.ts) and [activities](../../runtime-fixture/src/activities.ts)         |
| How a report reads evidence        | [Report modules](../../runtime-fixture/run-service/REPORT_MODULES.md)               | [Evidence binding](../../runtime-fixture/run-service/REPORT_MODULES.md#bind-a-report-to-immutable-evidence)                  |
| What a reviewer approves           | [Reviewed capabilities](../../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md) | [Receipt checks](../../runtime-fixture/src/reviewed-capabilities.ts)                                                         |
| How people submit and inspect runs | [Client contract](../../packages/contracts/src/shared-run.d.mts)                    | [React workspace](../../apps/web/src/shared-run/scoped.tsx)                                                                  |
| What to measure or test            | [Telemetry](../../packages/telemetry/INTEGRATION.md)                                | [Model evaluations](../../packages/evals/model-harness/README.md) and [security decisions](../adr/observability-security.md) |

Next, [build your own agent](../building-agents.md), [isolate multiple applications](../developers/multiple-agents.md), or browse the [developer guides](../README.md).
