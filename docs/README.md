# Isn’t Agent developer guides

Start with the [architecture overview](architecture/overview.md) for a map of the framework. See how the API, database, dispatcher, and worker fit together, then follow a packing slip from a read-only report to a reviewed shipping label.

## Run an example

| Goal                                                              | Guide                                                                                                          | What you’ll need                                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Run a local rule and replay its output                            | [First agent on npm](https://github.com/isnt-ltd/isnt-agent/blob/main/distribution/README.md#create-a-project) | Node.js 24+ and npm                                        |
| Submit a job, review it as a second user, and inspect the receipt | [Scoped service quickstart](developers/quickstart.md)                                                          | Source checkout and local PostgreSQL tools                 |
| Stream a response and reconnect after a pause                     | [Teaching chat](developers/teaching-app.md)                                                                    | Source checkout and Docker Compose                         |
| Explore an application built with the SDK                         | [Pool Shark](https://github.com/isnt-ltd/isnt-agent/blob/main/agents/pool-shark/README.md)                     | A browser for the [live demo](https://isnt.ltd/poolshark/) |

## Build an application

1. [Choose the job and its permissions](building-agents.md#2-choose-the-job-and-its-authority). Decide what the agent can read, what it returns, and which actions require review.
2. [Define the application](developers/application-sdk.md). Register a report, restrict submissions by tenant, and connect your own adapters.
3. [Implement a read-only report](../runtime-fixture/run-service/REPORT_MODULES.md) or [add a reviewed action](../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md). Follow the contracts for evidence, proposals, and receipts.
4. [Connect an interface](https://github.com/isnt-ltd/isnt-agent/blob/main/distribution/react/README.md) or [submit jobs from the CLI](developers/quickstart.md#submit-a-report-from-the-cli).

For an existing codebase, [choose npm packages](https://github.com/isnt-ltd/isnt-agent/blob/main/distribution/README.md#choose-packages-for-an-existing-application) or [export an editable source project](distribution.md#generate-a-local-source-scaffold). If you run several agents, review [how to separate their authority](developers/multiple-agents.md).

## Look up a component

| Component       | Implementation and contracts                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model calls     | [Route selection](../packages/routing/README.md) and [provider contract](../packages/routing/PROVIDER_CONTRACT.md)                                                                          |
| Tool calls      | [Local tools and host approval](../packages/tools/README.md)                                                                                                                                |
| Clients         | [Chat HTTP and streaming events](../apps/server/API.md) and [scoped run client](../packages/contracts/src/shared-run.mjs)                                                                   |
| Background jobs | [Run service](../runtime-fixture/run-service/README.md), [database roles](../runtime-fixture/run-service/DATABASE_BOUNDARY.md), and [durable execution decisions](adr/durable-execution.md) |
| Operations      | [Telemetry](../packages/telemetry/README.md), [runtime observability](../runtime-fixture/observability/README.md), and [security decisions](adr/observability-security.md)                  |
| Quality         | [Evaluation tools](../packages/evals/README.md) and [model evaluation harness](../packages/evals/model-harness/README.md)                                                                   |

Source directories use internal workspace names such as `@isnt/routing`. Install the public packages under `@isntltd`. The [distribution guide](distribution.md) explains what each installation includes.

## Work on the framework

Read the [engineering standards](engineering/standards.md) and [test guide](engineering/testing.md) before changing a shared contract. The [application builder’s checklist](building-agents.md#4-build-and-verify-the-interface) covers integration, browser, and release checks.
