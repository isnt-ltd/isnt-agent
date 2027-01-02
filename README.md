# ![Isn’t Agent](docs/assets/isnt-agent.svg)

**Isn’t Agent is a TypeScript framework for building agents that can propose changes and wait for approval.** You define what a job can do and who can authorize it. The framework routes model calls, records progress, and lets you resume a job later.

[Architecture](docs/architecture/overview.md) · [Guides](docs/README.md) · [Packages](distribution/README.md) · [Demo](https://isnt.ltd/poolshark/)

## Create your first agent

With Node.js 24 or later and npm, run these commands in a directory where `my-agent` doesn’t exist. You won’t need an API key, model server, or database.

```sh
npm create @isntltd/agent@latest my-agent
cd my-agent
npm install
npm test
npm start
```

The starter checks a count of 12 boxes against a target of 20. A local rule recommends how many to order. No order is placed.

```text
Using stock-rule-v1
Order 8 boxes.
```

Change `count` in `main.ts` to `'25'` and run `npm start` again. You should see `Stock is sufficient.` The [starter tests](distribution/create-agent/template/agent.test.ts) show how to replay a completed turn without calling the provider again and how to reject restricted input before it leaves the application.

Already have a TypeScript project? Run `npm install @isntltd/agent` and [stream your first turn](distribution/agent/README.md#run-a-local-turn). The [full starter](distribution/README.md#create-a-project) adds the remaining framework modules and tests that only the permitted tenant can submit a report.

## How the parts fit together

A **turn** covers one request to the router, including any permitted fallback. A **run** is a job you can submit, inspect, and resume. A run can use a model, call a tool, or do all its work in ordinary TypeScript.

| If you need to…                                                          | Start with                                                                                           |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Pick an eligible provider, stream a response, or validate tool arguments | [Routing SDK](distribution/agent/README.md)                                                          |
| Define a job and restrict it to the right tenant                         | [Application SDK](docs/developers/application-sdk.md)                                                |
| Keep a job running after the client disconnects                          | [Scoped service, PostgreSQL, and Temporal](docs/architecture/overview.md#how-a-run-reaches-a-worker) |
| Require approval before changing a record                                | [Reviewed actions](docs/architecture/overview.md#from-a-packing-slip-to-a-shipping-label)            |
| Build a chat or review interface                                         | [React components and headless client](distribution/react/README.md)                                 |

For example, the [packing application](runtime-fixture/run-service/src/examples/packing-label.ts) reads a slip for five units of `BOX-123`. Preparing a label is a separate action. If the runner switches from standard to express delivery, the reviewer must approve the new proposal. The destination’s receipt confirms which label was actually issued.

## Run the repository examples

For a working application, [try Pool Shark](https://isnt.ltd/poolshark/) or [read its source](agents/pool-shark/README.md). Select a neighborhood, inspect the aerial imagery, and decide which candidate addresses to save. Searches use live services. Paid vision review is opt-in when you run the app locally and disabled in the public demo.

For local examples, clone the repository and use the [pinned Node version](.nvmrc).

```sh
git clone https://github.com/isnt-ltd/isnt-agent.git
cd isnt-agent
npm ci
npm ci --prefix runtime-fixture
npm test
```

- [Review a supplier correction in two browser sessions](docs/developers/quickstart.md#run-a-scoped-update-with-two-people) with `npm run demo:scoped-browser`. The launcher needs local PostgreSQL utilities and supplies its own scheduler for the demo.
- [Build a read-only region check](docs/developers/quickstart.md#3-author-an-application-defined-agent) and follow it from the CLI to the worker.
- [Run the teaching chat with Docker](docs/developers/teaching-app.md) to try streaming, tools, and reconnecting. This example has its own API and no user authentication.

## Contribute

See the [contributing guide](CONTRIBUTING.md) for checks and pull requests. Report vulnerabilities through the [private security channel](SECURITY.md).

## License

Isn’t Agent and the Pool Shark source are available under the [MIT license](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) cover fonts, software dependencies, and data sources.
