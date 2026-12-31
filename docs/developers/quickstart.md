# Developer quickstart

This guide uses the scoped service and a local synthetic workload. The stock launcher creates and cleans up its own PostgreSQL database and destination. It uses controlled scheduler delivery, so its results do not qualify a deployed Temporal service or live model.

## 1. Install and check

Use Node 24 or newer, npm, Git, the PostgreSQL server utilities and the dependencies documented in the [scoped service guide](../../runtime-fixture/run-service/README.md).

```sh
npm ci
npm ci --prefix runtime-fixture
npm run agent -- doctor
```

To start a separate source project, run this from the framework checkout, then run the installation commands in the generated directory.

```sh
npm run generate -- --source --out ../my-agent --name my-agent
```

## 2. Exercise an existing agent

Start the disposable reference launcher and leave it running in another terminal.

```sh
npm run demo:scoped-browser
```

It prints a loopback URL and the path to a temporary JSON file containing runner and reviewer credentials. Use the origin portion of the URL for the CLI. Load the runner credential from that private file into the current shell without printing it. The example assumes a POSIX shell and uses a temporary request file.

```sh
export ISNT_AGENT_HOST='http://127.0.0.1:PORT'
export ISNT_AGENT_RUN_TOKEN="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).runner)' /path/to/browser-test-tokens.json)"
REQUEST_FILE="$(mktemp)"
node -e 'require("node:fs").writeFileSync(process.argv[1],JSON.stringify({version:1,workflow:"document-report",requestId:require("node:crypto").randomUUID(),input:{sourceId:"example-notice",text:"Record: record-001\nObserved value: 10 boxes"}},null,2))' "$REQUEST_FILE"
npm run agent -- validate --input "$REQUEST_FILE"
npm run --silent agent -- run --host "$ISNT_AGENT_HOST" --input "$REQUEST_FILE" --json
```

The CLI returns the admission receipt. Retain the request file for an exact retry: its request ID is the idempotency identity. A different input needs a different request ID. The host performs authoritative schema, identity, tenant and capability checks; local validation covers the supported submission shape only.

Use the receipt's ID to read the current persisted run:

```sh
npm run --silent agent -- inspect --host "$ISNT_AGENT_HOST" --run-id RUN_ID --json
```

For a reviewed action on the stock demo, submit a `synthetic-update` with an input such as `{ "value": "revised synthetic value", "scenario": "normal" }`. Use a new request ID for that submission. Connect through the scoped browser as an independently authorized reviewer to inspect and decide the pending proposal. Custom `reviewed-capability` requests require a host that registers the corresponding capability.

### Run a collection of documents

For a background or headless document batch, create a JSON file with one read-only report submission per document. Give every item its own request ID. Use the stock demo's report format first.

```sh
BATCH_FILE="$(mktemp)"
node -e 'const docs=[{sourceId:"notice-1",text:"Record: record-001\nObserved value: 10 boxes"},{sourceId:"notice-2",text:"Record: record-001\nObserved value: 12 boxes"}];require("node:fs").writeFileSync(process.argv[1],JSON.stringify(docs.map(input=>({version:1,workflow:"document-report",requestId:require("node:crypto").randomUUID(),input})),null,2))' "$BATCH_FILE"
npm run --silent agent -- batch --host "$ISNT_AGENT_HOST" --input "$BATCH_FILE" --json
```

The command accepts up to 25 read-only submissions within the 64 KiB input limit. It validates the entire batch's local report syntax, including optional module and evidence references, before sending anything. The service then checks each submission against its registered application and current tenant policy. Each admitted document has its own run and receipt. Inspect a result with the preceding `inspect` command, or open an admitted task in the browser.

Keep the batch file if any admissions fail or are uncertain. The command reports items in input order as `confirmed`, `unconfirmed` or `not_attempted`. It stops sending further admissions on an authorization denial and returns a nonzero exit status for an unsuccessful batch. Repeating the unchanged file preserves the original request IDs, including requests whose first response was lost. Host authorization, admission limits and module schemas still apply to each run.

Stop the disposable launcher with Control-C after the session, then run `unset ISNT_AGENT_RUN_TOKEN ISNT_AGENT_HOST`.

## 3. Author an application-defined agent

From the framework checkout or a generated source project, start a separate disposable application host. Stop the stock demo first if you are using its terminal.

```sh
npm run demo:scoped-browser -- --example-region
```

The launcher compiles the [region application](../../runtime-fixture/run-service/src/examples/region-agent.ts), pins that build's module reference and uses the same application definition in the API, dispatcher and worker. It provisions separate tenant and executor database roles. The scheduler is controlled and the worker's authorized fixture reader returns the synthetic region `North`. This example makes no model calls and no external writes.

Open the printed URL and connect with the new runner token. Under **What would you like to do?**, submit `North` in the **Check the recorded region** form (field **Region**). Open the completed task to see **Matched: Yes**. Submit `South` to see **Matched: No**. Both are successful reports (their typed results contain `matched: true` and `matched: false`, respectively). Use **Technical details** when you need the underlying result and execution history. The host denies new synthetic updates and unpinned reports even if submitted directly to the API.

For the CLI, use the new origin, token file and pinned region request file printed by this launcher. Replace all three placeholders in the second terminal.

```sh
export ISNT_AGENT_HOST='http://127.0.0.1:PORT'
export ISNT_AGENT_RUN_TOKEN="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).runner)' /path/to/browser-test-tokens.json)"
REQUEST_FILE=/path/to/region-request.json
npm run --silent agent -- validate --input "$REQUEST_FILE" --json
npm run --silent agent -- run --host "$ISNT_AGENT_HOST" --input "$REQUEST_FILE" --json
npm run --silent agent -- inspect --host "$ISNT_AGENT_HOST" --run-id RUN_ID --json
```

Replace `RUN_ID` with `receipt.id` from the preceding command. Inspect again if the report is still running. Check `run.outcome.report.output.matched`. Repeating the run command with the unchanged file returns the same run. Use Control-C to stop the launcher and `unset ISNT_AGENT_RUN_TOKEN ISNT_AGENT_HOST REQUEST_FILE` in the second terminal.

For your own host, follow the [application SDK](application-sdk.md). Replace the fixture reader with your authorized read and pin your own reviewed implementation. The generated `agent.config.json` configures the teaching app. Scoped registration lives in trusted TypeScript code.

Run the applicable checks and qualify the application against its own deployment and integrations.

```sh
npm run typecheck
npm run test:architecture
npm run test:scoped-runs
```
