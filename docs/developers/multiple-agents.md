# Building multiple independent agents

An implementation can include several agents in one repository. Each agent has its own purpose, application code, configuration, deployment and evaluation cases. The agents use the same Isn't Agent framework and can share infrastructure where appropriate.

For example, a business may run an inventory agent for reviewing stock changes and a separate support agent for investigating customer questions. Each operates independently, even when the same employee uses both.

## Where code belongs

Use the following layout as applications are added to an implementation. Create the subdirectories when they have real content.

```text
isnt-agent/
  packages/                    Shared framework libraries and contracts
  apps/                        Generic framework web and teaching applications
  runtime-fixture/             Shared scoped service, dispatcher, worker and source SDK
  agents/                      Application implementations
    inventory/
      README.md                Purpose, setup, launch commands and operator workflow
      package.json             Application-specific dependencies and scripts
      src/
        application.ts         Trusted job and reviewed capability registrations
        contracts/             Business inputs, outputs and evidence schemas
        adapters/              Application-specific tools and external services
        host/                  API, dispatcher and worker process composition
      web/                     Application-specific operator experience
      test/                    Application behavior and integration checks
      evals/                   Versioned cases, graders and quality baselines
    customer-support/
      ...                      An independent application with the same convention
```

An application imports shared framework contracts and composes the [application SDK](application-sdk.md). Keep business rules in its directory. Extract genuinely common framework features into the owning framework package, with their own tests and documented interface. Dependencies between applications should be explicit and may use an application-owned shared library if one becomes necessary.

The current root npm workspace and source generator include the generic `apps/` and `packages/` projects. Applications under `agents/` initially use their own build, dependency lock and test commands. Their code must not rely on another application's dependency directory or compiled output. A general framework source export should continue to contain the generic starter. Application exports should identify the requested application and explicitly list its source and dependencies.

The framework's application SDK is currently a source-level TypeScript entry point. Establish a reproducible, application-owned build of the SDK and the application's code before introducing an installable shared SDK package or adding agent workspaces to the root lockfile. Coordinate any root workspace expansion with the generator, Docker build, lint, architecture checks and CI.

## What constitutes an agent

| Term         | Meaning                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Agent        | A stable, named application with a business purpose, versioned definitions and a trusted host configuration.                |
| Job          | A bounded unit of work the agent performs, such as analyzing a property or preparing a mailer.                              |
| Run          | An individual durable execution of a job, with its own admission, result, history and identity.                             |
| Tenant       | The customer or organizational scope whose data, identities and policies the installation enforces.                         |
| Installation | An agent deployed with a specific configuration, data boundary and runtime. The same agent can have multiple installations. |

Use a stable application identifier (`pool-shark`) in source paths and trusted installation configuration. Pin job and capability definitions separately with their version and reviewed implementation digest. The current wire protocol does not have a separate agent ID, so the configured API endpoint and its bound runtime identify the installation. Within that runtime, the existing tenant, principal, run and revision identities remain authoritative.

An agent can register many types of work. For example, an inventory application could register stock analysis, report preparation and a separately reviewed update action. The application owns the relationships between those jobs. Independent agents in one repository need not be related or call one another.

## How independent agents run

Use one configured scoped runtime per independent agent installation. Each application composes the API, dispatcher and worker from the same trusted definitions. The API authenticates and admits work, the dispatcher delivers persisted commands to Temporal, and the worker executes only its registered jobs and adapters.

```mermaid
flowchart LR
    Operator[Operator] --> PoolUI[Inventory UI]
    Operator --> SupportUI[Support UI]
    PoolUI --> PoolAPI[Inventory API]
    SupportUI --> SupportAPI[Support API]
    PoolAPI --> PoolDB[(Inventory database)]
    SupportAPI --> SupportDB[(Support database)]
    PoolDispatch[Inventory dispatcher] --> PoolDB
    SupportDispatch[Support dispatcher] --> SupportDB
    PoolDispatch --> PoolTemporal[Inventory Temporal namespace]
    SupportDispatch --> SupportTemporal[Support Temporal namespace]
    PoolTemporal --> PoolWorker[Inventory worker]
    SupportTemporal --> SupportWorker[Support worker]
    PoolWorker --> PoolTools[Pool imagery and property adapters]
    SupportWorker --> SupportTools[Account and support adapters]
    PoolWorker --> PoolDB
    SupportWorker --> SupportDB
```

The PostgreSQL server and Temporal service can be shared infrastructure. Give each independent installation a separate database, database roles, Temporal namespace, scheduler credentials, application API address and configured connectors. Restrict each database role's connection and data privileges to its assigned database, and scope scheduler permissions to its installation's namespace. The existing runtime binds the database to the Temporal address and namespace, and the worker also validates its destination binding. A separate namespace isolates the current fixed workflow task queue from the other installation's workers. Shared infrastructure still shares maintenance, availability and capacity concerns.

For each installation, record its application version and module/capability pins, API origin, database binding, Temporal namespace, identity and tenant policy, provider/tool/destination configuration, budget, retention and telemetry policy. Use separate credentials per installation and pass only the appropriate adapters to its worker. A deployment may reuse an identity provider or gateway across agents. The gateway and each trusted host must enforce which agent an authenticated principal can access.

Developers should be able to build, start, test and stop each application's processes through its own documented commands. A future common launcher may select an application by its stable identifier and configured installation. The current developer CLI accepts an explicit API host and does not discover or launch arbitrary agent folders. Keep the selection and startup paths explicit until that launcher is implemented.

An optional application catalog or common web shell can give an operator a single place to select agents. It should route to the configured application API using the host's authorized identity, so the existing run and review contracts continue to operate unchanged. The first application can use its own web entry point and a direct API connection.

## Existing support and the remaining boundary

The [SDK implementation](../../runtime-fixture/run-service/src/application.ts) currently accepts several registered report modules and reviewed capabilities inside one application. Each application has its own immutable pins and policies. Multiple isolated installations can use the same source code and runtime entrypoints with different configurations.

The current [run service](../../runtime-fixture/run-service/src/service.ts) scopes run reads and lists by tenant, runner/reviewer role and ownership. The [store](../../runtime-fixture/src/store.ts) scopes request identity by tenant and request ID. Neither public run records nor these persistence boundaries currently include an independent agent ID. Module registration controls new admissions and dispatch, so a different registry alone cannot provide agent-level isolation inside the same tenant database. Use the separate installation boundary for agents with independent authority or data.

If a later product needs a single API, database or runtime to host several independently authorized agents, treat that as a distinct framework feature. The trusted host would need an explicit agent identity and agent-aware membership, admission, run storage, idempotency, reads, reviews, worker dispatch, evidence, effects and telemetry. It would also need compatible migration and replay behavior. Merely adding a directory or an `agentId` field to a client request would leave the current authority model unchanged.

Agent-to-agent collaboration is another distinct feature. Implement it when a business workflow needs one application to delegate work to another through an explicit, authorized interface. A directory convention does not grant one agent authority to invoke another or access its data.

## Establish the first real application

1. Select its purpose and stable identifier. Define supported jobs, input and output schemas, authorized tools, and the reviewed actions it may execute.
2. Register job definitions using `defineReport` and `defineApplication`. Use host-owned read, model and reviewed-capability adapters. Compose the existing `runSharedApi`, `runDispatcherProcess` and `runSharedWorker` entrypoints with the same application definitions.
3. Establish the app's dependency lock, explicit build, test and local startup commands. Check that the generic framework source export and packaged runtime still build without application-specific code.
4. Build the business-facing operator experience. Use the scoped client for admission, status, replay and review. The application owns its forms and permitted data sources.
5. Verify the end-to-end job with the application's actual interfaces, reviewed evidence, known-negative cases, and representative evaluation inputs. Report the source revision, provider and deployment profile used.

## Acceptance for independent applications

Before describing multiple independent agents as a qualified framework capability, demonstrate two independently composed applications using the same shared framework and disposable installation-specific configuration. This is a focused integration test, separate from the applications' own quality evaluations.

- Start both applications and submit a job through each app's public API. Each reaches its expected persisted result using its own registered definitions and adapters. Refresh and replay return the original result.
- A definition allowed in one app and unavailable in the other is rejected by the latter. App A's API cannot read or approve app B's run, and a credential authorized for A alone is refused by B. Test the same tenant and actor identifiers with separate installations to exercise the app boundary itself. An operator authorized for both can access each through its own installation.
- The two applications can use the same caller request ID independently. An exact retry within one installation returns the same receipt. A conflicting retry is refused and reviewed effects occur once within their respective installation.
- Stop one app-owned worker or process under the disposable test topology. The other application continues to complete work, and the interrupted app reconciles its own runs when resumed. Record the actual scheduler profile used.
- Build and test each application's package independently from source with declared dependencies. Verify the generic starter and shared runtime export remain application-independent, and document the commands that reproduce this layout.

Run `npm run test:scoped-runs` to exercise independent application boundaries using synthetic data. Qualify each installation and its infrastructure separately.
