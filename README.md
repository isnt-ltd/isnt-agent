# Isn't Agent

Isn't Agent is a TypeScript framework for building agents whose work people can inspect, review and resume. Your application defines the job, the evidence it needs and the actions it may take. The framework routes model calls, records what happened and lets a reviewer approve a proposed change before it takes effect.

[Try Pool Shark](https://isnt.ltd/poolshark/) · [Developer guides](docs/README.md) · [Application SDK](docs/developers/application-sdk.md)

## Create your first agent

With Node.js 24 or later and npm, run these commands in a directory where `my-agent` doesn't exist. The example runs locally without an API key, model server or database.

```sh
npm create @isntltd/agent@latest my-agent
cd my-agent
npm install
npm test
npm start
```

The starter checks a stock count of 12 boxes against a target of 20. A local rule makes the recommendation. No order is placed.

```text
Using stock-rule-v1
Order 8 boxes.
```

Change `count` in `main.ts` to `'25'` and run `npm start` again. The result changes to `Stock is sufficient.` The tests show how to replay a completed turn without calling the provider again and how a data policy blocks restricted input.

The [initializer](https://www.npmjs.com/package/@isntltd/create-agent) creates a private TypeScript project with the [npm SDK](https://www.npmjs.com/package/@isntltd/agent) pinned to the matching version. For an existing project, run `npm install @isntltd/agent` and follow the [streaming example](distribution/agent/README.md#run-a-local-turn).

## Try the full framework locally

Run `npm create @isntltd/agent@latest my-app -- --template full` to create a project with all the framework modules. Then run `npm install`, `npm test` and `npm start` inside `my-app`. The tests show how the application SDK admits a scoped report and rejects a second tenant.

You can also [install individual packages](distribution/README.md#choose-packages-for-an-existing-application) for background jobs, review, PostgreSQL, Temporal, React, tools, telemetry and evaluations. The routing SDK and initializer stay dependency-free.

## Run the repository examples

For the complete demos and test suites, use Git, npm and the [pinned Node version](.nvmrc).

```sh
git clone https://github.com/isnt-ltd/isnt-agent.git
cd isnt-agent
npm ci
npm ci --prefix runtime-fixture
npm test
```

With PostgreSQL server utilities available through `pg_config`, run `npm run demo:scoped-browser` to [review a proposed change in two browser sessions](#run-a-scoped-update-with-two-people). The launcher creates and removes a disposable database. The [developer quickstart](docs/developers/quickstart.md) walks through the same service from the CLI.

Start with the [region check](runtime-fixture/run-service/src/examples/region-agent.ts) for a read-only report or the [packing label](runtime-fixture/run-service/src/examples/packing-label.ts) for a human-approved action. Both examples use the [application SDK](docs/developers/application-sdk.md).

## What the framework provides

| Capability                                                                                         | What happens in the implementation                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Streaming chat](apps/server/API.md)                                                               | In the teaching app, the React client submits a turn over HTTP. The server persists numbered events and streams text deltas, tool activity, review requests and the final outcome over Server-Sent Events (SSE). Reconnecting with the last event ID resumes the display. Cancellation is an explicit request.                                                                                                                               |
| [Background runs](docs/architecture/overview.md)                                                   | In the scoped service, PostgreSQL records admission and a dispatch command together. A dispatcher delivers it to Temporal. Workflows coordinate deadlines and decisions, and worker activities perform I/O. A browser or headless client can reopen the run and read its history. The local browser launcher exercises the service with controlled scheduling.                                                                               |
| [Human review](runtime-fixture/run-service/REVIEWED_CAPABILITIES.md)                               | A runner submits a proposal. A separate reviewer in the same tenant decides on the exact revision. Revising the proposal invalidates the previous approval. The host validates the operation before delivery and can look up the destination receipt if the acknowledgment is lost.                                                                                                                                                          |
| [Model routing](packages/routing/PROVIDER_CONTRACT.md) and [tools](packages/tools/README.md)       | The router filters providers by data policy, capabilities and limits, then orders eligible routes by the host’s quality, cost or latency preference. It validates structured output and proposed tool arguments. A fallback can run only on an eligible early failure. The host controls tool execution.                                                                                                                                     |
| [Evaluation](packages/evals/model-harness/README.md) and [telemetry](packages/telemetry/README.md) | The Promptfoo harness pairs versioned text and image cases with deterministic assertions or a configured model judge. It compares case-level results against a reviewed baseline and records timing, usage and cost where available. Offline replay checks the evaluation machinery. Opt-in live runs measure provider behavior. Hosts can instrument events such as the first token or a review decision to measure how long a user waited. |

Register a [read-only report](runtime-fixture/run-service/REPORT_MODULES.md) when the job produces information. Register a [reviewed capability](runtime-fixture/run-service/REVIEWED_CAPABILITIES.md) when approval can change an external system. The application host supplies trusted identity, permitted definitions, adapters and destination behavior.

## Reference application

[Try the live Pool Shark demo](https://isnt.ltd/poolshark/) or [run it locally](agents/pool-shark/README.md). An operator selects a neighborhood, reviews possible pools in aerial photos and decides which addresses to save. The [application definition](agents/pool-shark/host/application.ts) binds each report to the prepared evidence. The [host](agents/pool-shark/host/local.ts) supplies the service, database and scheduling.

The app has a separate install. Its [browser test](agents/pool-shark/README.md#verify) uses synthetic properties and intercepted network requests. Interactive searches use live third-party services. Optional vision review sends images to a paid provider.

## Run a scoped update with two people

With Node 24 or later, the root workspace and `runtime-fixture` dependencies already installed, and local PostgreSQL utilities available through `pg_config`, start the fixture from the repository root.

```sh
npm run demo:scoped-browser
```

Open the printed local URL in two separate browser windows, such as a regular window and a private window. The launcher also prints the path to a temporary file containing the two demo access tokens. Connect one window with the runner token and the other with the reviewer token.

- In the runner window, choose **Check a supplier notice** and select **Use an example notice**. The notice says 12 boxes, while the current delivery record says 10. Select **Check notice** to see the difference.
- Select **Prepare a correction** to prefill `12 boxes`, then select **Send for review**. You can correct the proposed value while it awaits review.
- In the reviewer window, open that task from **Team tasks**, check the proposed quantity and approve it.
- Back in the runner window, refresh the task to see the confirmed change. Check the same supplier notice again to see that the saved record now matches.

Open **Technical details** when you need the underlying execution history, receipts and IDs.

This command builds from source and creates its own PostgreSQL cluster and SQLite destination using controlled scheduler delivery. Control-C requests cleanup during startup or after the URL appears. The launcher prints the private directory path if it cannot confirm shutdown of its command group or database.

## Run an application-defined example

The source scaffold also includes a report-only application built with the application SDK. Start it with the same disposable launcher.

```sh
npm run demo:scoped-browser -- --example-region
```

The browser exposes the registered region check and its typed result. It also prints the pinned headless submission instructions. The application explicitly restricts admission to its registered job and does not expose the stock demo submissions. Developers can embed `@isnt/web/scoped` and configure their own report or reviewed capability forms, backed by the same authenticated service and persisted run contracts. Follow the [developer quickstart](docs/developers/quickstart.md) to run the example from a newly generated project and adapt it to your own host-owned read, model and destination adapters.

The automated version, `npm run test:scoped-browser`, also exercises the protected tenant-map database boundary, denied actions, rejection, cancellation, late-receipt recovery, document reporting and command replay. It submits an application-defined capability headlessly, reviews its revised arguments in Chromium and independently verifies the destination receipt and one effect. An installed Playwright and compatible Chromium are required. See the [browser walkthrough and prerequisites](runtime-fixture/run-service/README.md#use-the-scoped-browser-page).

## Generate a local source scaffold

From the source checkout, export a new private project directory with the scoped application, the framework lockfiles and a manifest of copied source hashes.

```sh
npm run generate -- --source --out ../my-agent --name my-agent
```

The original configuration-bundle command remains available without `--source`. The source export excludes dependencies, build products, collected evidence and private evaluation inputs. Follow the generated README for dependency setup and the disposable scoped launcher. The teaching configuration flags do not disable the scoped review policy. Copied Compose recipes use fixed project names and ports and require a separately prepared isolated topology. Use a clean checkout. The exporter includes eligible uncommitted source files. Review the output before sharing it.

## Start the local demo

From the repository root, with Docker Engine or Docker Desktop and the Compose plugin available, start the stack.

```sh
docker compose up --build -d
docker compose ps
```

Open the [chat workspace](http://127.0.0.1:8088). Compose publishes the web app on 8088, the API on 3001 and Postgres on 54329, all on loopback. The API applies migrations on startup. If the web app is unavailable, check that those ports are free and inspect `docker compose logs server`. The demo has public local database credentials and no user authentication. Use synthetic data.

1. Send `missing evidence`. The agent asks for evidence. Send `invent evidence` to see the refusal case.
2. Send `[review] Propose a synthetic catalog update`. Reload while the proposal is pending, reject it, then send a corrected proposal as a new `[review]` turn and approve it. The browser remembers the session and the API restores the review from Postgres.
3. Send `/tool demo_lookup` to see a result from a seeded database. Try `/tool compare_screenshots` for two generated PNGs or `/tool ocr_document` for a review before offline text extraction. The host supplies the inputs for these three exact commands.

For a streaming exercise, send `[slow] Explain this synthetic request`. Pause disconnects the reader. Resume reads events after its last cursor. Stop cancels the turn. Completed turns and pending reviews survive a restart. If this API stops mid-generation, it records the interrupted turn as failed and you can retry in a new turn.

Use `docker compose down` to stop the demo and keep its named data volume. Use `docker compose up -d` to start it again.

## Run from source

Use the Node version in [.nvmrc](.nvmrc). Keep one API process connected to this demo database. If the Docker app is running, stop its web and API containers before starting the development servers.

```sh
npm ci
docker compose up -d db
docker compose stop server web
DATABASE_URL=postgres://isnt:isnt-local-demo@127.0.0.1:54329/isnt npm run dev
```

Open the [Vite workspace](http://127.0.0.1:5173). Vite forwards `/api` to port 3001. Source-mode OCR requires English Tesseract on the host. The Docker server image includes it. The [server API](apps/server/API.md) documents sessions, turns, events and review decisions.

## Check the demo

With source dependencies installed and the default Docker stack running, run the workspace checks and HTTP fixtures.

```sh
npm run check
npm run eval -- --base-url http://127.0.0.1:8088
```

The first command typechecks, runs workspace tests, builds and evaluates the API on port 3001. The second runs the HTTP fixtures through the web proxy. Inspect `.artifacts/evals/latest.json` for individual results. For real-model experiments, the [versioned model harness](packages/evals/model-harness/README.md) has its own prerequisites, fixtures and opt-in live command.

## Build an application

Read the [builder guide](docs/building-agents.md) to define a job and its permissions. The [distribution guide](docs/distribution.md) explains which components ship on npm and which need a source checkout.

## Contribute

See [Contributing](CONTRIBUTING.md) for checks and pull requests. Use the [private reporting channel](SECURITY.md) for security issues.

## License

Isn't Agent and the Pool Shark source are available under the [MIT license](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) cover fonts, software dependencies and data sources.
