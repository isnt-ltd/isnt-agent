# Evals

Deterministic, synthetic and upstream-free. Start the Docker stack, then run `npm run eval` from the root. It checks the real HTTP/SSE API and Postgres snapshots, refuses non-loopback targets or a non-deterministic runtime, and exits nonzero on any failed check. Use `npm run eval -- --base-url http://127.0.0.1:8088` to include the nginx proxy. Reports go to the root `.artifacts/evals` directory and are ignored by git.

The JSON fixtures check required/forbidden evidence-boundary phrases; separate workflow cases check active stream replay, idempotency, conflict, review/rejection/correction, cancellation, failure, model pin and persisted history. These are regression checks for an explicit deterministic fixture adapter, not evidence of live model reasoning or domain accuracy. The adapter is never used as its own grader. No model judge, API credentials or upstream request is required.

Edit `fixtures/cases.json` to add reproducible evidence cases. The CLI writes both timestamped and `latest.json` reports containing named check outcomes. `npm test -w @isnt/evals` verifies the grader detects failures and the target guard rejects remote URLs.

## Choice of harness

Start with the repo's TypeScript checks plus fixture CLI: it catches replay, review and evidence-policy regressions with no model credentials. Vitest handles fast unit and integration assertions; run `typecheck` separately because test transpilation alone does not check types ([Vitest docs](https://vitest.dev/guide/learn/writing-tests)).

The isolated [model harness](model-harness/README.md) now reuses the already installed Promptfoo 0.128.0 for versioned text and image+text fixtures, deterministic and explicit model grading, and regression gates. Run `npm run eval:quality -w @isnt/evals` for network-denied replay and corruption controls. Paid model checks require an explicit `--live` command and bounded configuration; the HTTP fixture CLI above remains deterministic ([Promptfoo docs](https://www.promptfoo.dev/docs/configuration/guide/)).

Langfuse adds dataset experiments, review annotations and tracing to diagnose failed cases; it complements deterministic acceptance checks. Its service, SDK installation and data transfer remain optional. Multimodal datasets work through the documented SDK path; UI experiments currently do not support dataset media. See the [tooling decision and release policy](model-harness/DECISION.md) ([Langfuse docs](https://langfuse.com/docs/evaluation/experiments/datasets)).

LangChain is orchestration, not an equivalent to the tracing/evaluation layer; the starter uses small explicit interfaces instead of requiring it.
