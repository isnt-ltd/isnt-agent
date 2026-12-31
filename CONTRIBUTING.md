# Contributing

Use a branch or worktree and describe the problem, the expected behavior and how to reproduce it. Report vulnerabilities through the [private security channel](SECURITY.md). Use invented examples in issues, tests and screenshots. Leave out credentials, customer material, property data and private model inputs.

Use the Node version in `.nvmrc`. From a clean checkout run

```sh
npm ci
npm ci --prefix runtime-fixture
npm run lint
npm run format:check
npm run test:architecture
npm run typecheck
npm test
npm run build
```

The [test guide](docs/engineering/testing.md) covers PostgreSQL, browser, replay and evaluation checks. For changes to Pool Shark, use its own package directory and test commands. For a scoped service change, exercise authorization denial, duplicate delivery and recovery where applicable.

Open a focused pull request with the behavior change, test results, compatibility implications and limitations. Explain migrations and changes to stored workflow data or authorization. Update the relevant guide and request independent review before merging.

By submitting a contribution, you agree to provide it under the [MIT license](LICENSE). Include only material you have permission to contribute and retain third-party notices.
