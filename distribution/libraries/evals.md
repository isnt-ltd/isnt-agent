# @isntltd/evals

Install with `npm install @isntltd/evals`. Run `npx isnt-model-eval verify` to check the bundled synthetic suite and its media against the lock. Run `npx isnt-model-eval doctor` to inspect the evaluation plan without making provider calls.

For replay, use Node.js 26 or later, install `npm install --save-dev promptfoo@0.128.0` and run `npx isnt-model-eval run`. Use `ISNT_PROMPTFOO_ROOT` for a separate, already installed engine. The worker runs with limited file access. Replay checks the recorded answers and grading logic. It makes no live model calls.

Use `gradeOutput` for local assertions or `npx isnt-eval --base-url http://127.0.0.1:3001` to exercise the running teaching API and its disposable test database. This writes synthetic sessions and reports under `.artifacts/evals` in the current project.

See the [model evaluation guide](https://github.com/isnt-ltd/isnt-agent/tree/main/packages/evals/model-harness) for custom suites, explicit live execution, data permissions and budgets.
