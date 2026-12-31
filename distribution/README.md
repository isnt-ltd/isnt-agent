# Isn't Agent on npm

## Create a project

Use Node.js 24 or later and a new folder name. The first run needs no API key or database.

```sh
npm create @isntltd/agent@latest my-agent
cd my-agent
npm install
npm test
npm start
```

The starter selects `stock-rule-v1` and prints `Order 8 boxes.` Its [README](create-agent/template/README.md) shows how to change the count and stream an explanation from a local model.

To choose a template interactively, run `npm create @isntltd/agent@latest` in a terminal. To get every framework module in a new project, use

```sh
npm create @isntltd/agent@latest my-app -- --template full
cd my-app
npm install
npm test
npm start
```

The full template adds a scoped stock report and tests its tenant policy, input validation and implementation pin. It runs the checks locally. Connect your own authenticated host, PostgreSQL and Temporal to run durable jobs.

## Choose packages for an existing application

Install only the modules your application imports. For example, run `npm install @isntltd/runtime zod` to define an application with a report. See the [application SDK guide](../docs/developers/application-sdk.md).

| Package                                                  | What you can use                                                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [@isntltd/agent](agent/README.md)                        | Plan and stream a turn, select a provider, validate the result and replay recorded events.            |
| [@isntltd/runtime](runtime/runtime.md)                   | Register reports and capabilities, submit scoped jobs and bind a verified store.                      |
| [@isntltd/review](runtime/review.md)                     | Validate an exact proposal, record approval and reconcile a receipt.                                  |
| [@isntltd/storage-postgres](runtime/storage-postgres.md) | Initialize the run ledger and verify the tenant and executor database roles.                          |
| [@isntltd/temporal](runtime/temporal.md)                 | Run the dispatcher and worker, bundle workflows and define activities.                                |
| [@isntltd/contracts](libraries/contracts.md)             | Share request types, result validation and a scoped HTTP client.                                      |
| [@isntltd/tools](libraries/tools.md)                     | Compare images, run local OCR and try a synthetic lookup.                                             |
| [@isntltd/telemetry](libraries/telemetry.md)             | Record bounded traces, redact exports and write local JSONL.                                          |
| [@isntltd/evals](libraries/evals.md)                     | Grade responses, run HTTP tests and replay a locked model suite.                                      |
| [@isntltd/cli](libraries/cli.md)                         | Check prerequisites, generate configuration, validate input and submit or inspect runs.               |
| [@isntltd/react](react/README.md)                        | Mount streaming chat, scoped submissions, operator and review interfaces, or use the headless client. |
| [@isntltd/server](libraries/server.md)                   | Run the teaching API on loopback with synthetic data.                                                 |
| [@isntltd/create-agent](create-agent/README.md)          | Generate a private TypeScript project with either template.                                           |

The initializer and routing SDK have no runtime dependencies. The review, storage and Temporal packages use the same version of the runtime to share its registries and verified database connections. The React package expects React and React DOM 19.2 or newer within version 19. The [source checkout](../README.md) includes the runnable demos, infrastructure launchers, full test suites and Pool Shark.

## Test the release locally

Run these commands from the repository root with the Node version in `.nvmrc` and `tar` on your path.

```sh
npm ci --no-audit --no-fund
npm ci --prefix runtime-fixture --no-audit --no-fund
node --test distribution/agent/package.test.mjs distribution/release.test.mjs
```

The tests build and pack each package into a disposable directory. They check the installed exports, declarations and README example. A temporary registry on loopback serves all framework tarballs. The test runs the actual `npm create` command with an empty cache, checks the installed integrity, reinstalls offline, runs the new project's tests and exercises streaming with a simulated endpoint. It also checks path refusal and existing files. The full template also downloads third-party dependencies from npm with install scripts disabled. It runs the generated tests and strict TypeScript checks, exercises the teaching API, tools, React rendering and scoped registries, and verifies each framework integrity against the lockfile. No registry login or live model is needed.

## Prepare a release

Use a clean checkout of the reviewed commit. Choose a new output directory. The build stages explicit files only, copies the MIT license, and checks each archive's inventory and SHA-512 integrity. The root workspace stays private.

```sh
out="$(mktemp -d)/packages"
node distribution/pack.mjs "$out"
cat "$out/inventory.json"
for file in "$out"/*.tgz; do
  npm publish --dry-run --ignore-scripts --access public --registry=https://registry.npmjs.org/ "$file"
done
```

Inspect the complete inventory, versions and dry runs before releasing. Keep the exact verified archives and their integrity values. The script never publishes. Verify the publishing account owns the intended scope and check all package names and versions on npm. If a version already exists, compare its integrity before taking any action.

After approval, publish the archives in the dependency order recorded in `inventory.json`. Verify each version, latest tag, `dist.integrity` and anonymous download against the inventory. Publish the initializer last, after its dependencies are available. Test both templates with a fresh npm cache in a new directory. The shared version is in [version.mjs](version.mjs).
