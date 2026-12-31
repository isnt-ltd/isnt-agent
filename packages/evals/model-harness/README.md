# Versioned model evaluations

This harness runs reviewed text and image+text cases through the **existing Promptfoo 0.128.0 installation**, applies deterministic assertions and an explicitly configured model judge, and compares complete results against an explicit baseline. It has no new dependencies and does not start, stop or modify application services.

The original HTTP/Postgres fixture checks in `packages/evals/src` remain separate from model evaluations. A model score does not certify workflow effects or durability. See [the tooling decision and release policy](DECISION.md).

## Run locally

From the repository root, using preinstalled Node **26 or later** and Promptfoo **exactly 0.128.0**:

```sh
npm ci --prefix runtime-fixture/quality --ignore-scripts
node packages/evals/model-harness/cli.mjs verify
npm run eval:quality -w @isnt/evals
node packages/evals/model-harness/cli.mjs run
```

`eval:quality` runs unit contracts, the installed engine with network denied, two independent replay runs, fixture creation/locking, a passing regression comparison, and known-bad/tampered-baseline controls that must fail. Its verification JSON names every expected exit status. Replay never verifies current model behavior.

The default engine path is `runtime-fixture/quality/node_modules/promptfoo`. To use another **already installed** copy, set `ISNT_PROMPTFOO_ROOT` to its absolute package directory. A missing or mismatched engine fails; the harness never runs `npm install`, `npx`, or an upgrade. Pure unit contracts and fixture verification need no Promptfoo installation.

An existing `OPENAI_API_KEY` is read only inside the live child process and never printed or copied into configuration or reports. Inspect readiness without a request:

```sh
node packages/evals/model-harness/cli.mjs doctor --config packages/evals/model-harness/configs/openai-live.json --live
```

To run paid synthetic checks, use the explicit command:

```sh
node packages/evals/model-harness/cli.mjs run --config packages/evals/model-harness/configs/openai-live.json --live
```

The checked-in live configuration compares `gpt-6-luna` and `gpt-6.1-terra`, with `gpt-6.2-sol` as the distinct judge. It schedules eight case/model rows and at most twelve logical requests, including four judge calls. Each model receives image bytes for image cases; the judge sees the same image. Model availability and capabilities can differ by account: change explicit IDs and capability declarations in a reviewed config, then run `doctor` and the smoke suite. There is no model discovery fallback, automatic judge selection or silent modality downgrade.

## Create and version fixtures

```sh
node packages/evals/model-harness/cli.mjs new --id my-suite --kind text --out packages/evals/model-harness/private/my-suite/suite.json
```

For an image scaffold, use `--kind image-text`, then place the reviewed image beside the suite and set its relative path. Replace scaffold text/expectations before evaluation. The scaffold is deliberately marked `reviewRequired` in command output.

Each suite and case has an ID and semantic version. Each rubric has its own ID/version. Use a new case/suite version when input, reference, expected output, rubric or media changes. Keep released suite directories and locks immutable; create a new release directory rather than rewriting an old release. The lock command uses exclusive creation and hashes the exact source bytes, case definitions and media bytes:

```sh
node packages/evals/model-harness/cli.mjs lock --suite path/to/suite.json --out path/to/1.0.0.lock.json
node packages/evals/model-harness/cli.mjs verify --suite path/to/suite.json --lock path/to/1.0.0.lock.json
node packages/evals/model-harness/cli.mjs run --suite path/to/suite.json --lock path/to/1.0.0.lock.json --config path/to/config.json --live
```

[`fixture.schema.json`](fixture.schema.json) and [`config.schema.json`](config.schema.json) support editor validation. Runtime validation in `core.mjs` additionally checks unique IDs, alias separation, media/variant consistency, full request budget and cross-field constraints. Arbitrary fixture JavaScript and custom network endpoints are refused. Supported assertions are `equals`, `contains`, `is-json` (JSON schema), and `json-field` (an explicit key path and expected JSON value).

Image cases accept local PNG, JPEG or WebP files, at most four images per case and 5 MiB per image. Paths cannot escape the suite directory or point to a symlink; MIME signatures and SHA-256 hashes are checked again before dispatch. There are no external image URLs or implicit image downloads. The synthetic red PNG is generated reproducibly with built-in Node libraries by `scripts/build-synthetic-image.mjs`; no image tool or dataset download is needed.

Use synthetic/public fixtures by default. Protected fixtures belong under ignored `private/`, require a review reference, and list **every allowed target and judge alias** in `protection.allowedTargetAliases`. A live run additionally requires `--allow-protected`. This is a local routing guard; the review reference does not itself establish authorization or provider retention terms. Fixtures, locks and recordings can contain private material and must stay inside the approved storage boundary. No Langfuse dataset upload, report sharing or telemetry is enabled.

## Results and regression

Each run gets a new UUID directory under ignored `.artifacts/runs/`, with `report.json`, `results.junit.xml` and a metadata-only `events.jsonl` journal. Files are mode 0600 and newly created run directories are 0700. There is no mutable `latest` baseline. Raw provider errors, unrecognized response fields, image data and judge reasoning are not retained. Reports normally save output hashes; `--retain-content` explicitly retains candidate answers locally for a reviewed calibration exercise.

Reports record suite/config/scoring/source hashes, configured and resolved model IDs, judge identity, per-request timing, input/output usage, supplied cost, each scheduled row/check and its result. A timeout, worker failure, missing row, malformed grade, unknown live cost or missing usage fails the gate. An unfinished worker produces `complete:false`; interrupted runs are not automatically retried or resumed because the provider might already have processed a request.

Create a baseline reference only after reviewing the result. This explicit local command binds the exact report bytes; it is an operator action, not a signed approval identity:

```sh
node packages/evals/model-harness/cli.mjs baseline --candidate /absolute/run-a/report.json --out /absolute/reviewed-baseline.json
node packages/evals/model-harness/cli.mjs compare --baseline /absolute/reviewed-baseline.json --candidate /absolute/run-b/report.json --out /absolute/run-b/regression.json
```

A baseline reference cannot be overwritten. Comparison recomputes outcomes instead of trusting a saved green summary, verifies baseline SHA-256, and rejects mismatched suites, checks, scorer source, grading configuration, gate policy, resolved judge models, execution modes or transports. Target model IDs may change under the same aliases to qualify a model replacement. A rubric/fixture/grader change requires a new reviewed qualification, rather than a misleading paired comparison. A changed target model that passes this four-case suite is still only smoke qualified.

## Controls and limits

Live runs are sequential with explicit output token limits, per-call/run timeouts, a preflight call budget and no implicit retries. `maxObservedCostUsd` stops later calls after supplied cost reaches the limit; **it is an observed-cost stop, not a hard billing cap**. The final request can cross the threshold, and provider pricing/usage estimates may differ from an invoice. Use account-side limits where a strict financial cap is required. Unknown costs stop later work and cannot qualify.

The worker uses Node permissions: replay denies network; both modes deny spawning children and native addons, constrain writes to their own artifacts/cache, and receive a small environment whitelist. Live mode permits network for the installed provider; Node's permission flag is not a host firewall. Configuration is restricted to native OpenAI Responses, with no custom endpoint/proxy options and no inherited proxy variables. `store:false` is requested but is not a claim of zero provider retention. Credentials already present in a user's shell remain outside the report.

## CI

The evaluation workflow runs offline checks using synthetic fixtures. A passing model score does not establish authorization, durable execution or application readiness.
