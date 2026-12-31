# @isntltd/create-agent

Create a small TypeScript project that uses [Isn't Agent](https://isnt.ltd/isnt-agent/) on Node.js 24 or later.

```sh
npm create @isntltd/agent@latest my-agent
cd my-agent
npm install
npm test
npm start
```

Choose a new folder name in the current directory. Start with a lowercase letter or digit and use lowercase letters, digits, hyphens or underscores. The initializer refuses existing paths. It writes the starter files and leaves dependency installation to you.

The private project pins the corresponding version of `@isntltd/agent`. It runs a local stock check with synthetic data and tests event replay and policy denial. No API key, model server or database is required. The example recommends an order without submitting one.

To stream an explanation from an optional local OpenAI-compatible server, run `npm start -- --explain model-id 11434` with your model ID and port. The generated README describes the exact data and destination.

## Start with every package

Run `npm create @isntltd/agent@latest my-app -- --template full` to add the scoped report example, runtime, review, Temporal, PostgreSQL, contracts, tools, CLI, telemetry, evaluation, server and React packages. Run `npm test` after installing to check the report's tenant and input boundaries. Use `npm run doctor` and `npm run eval:verify` to check local prerequisites and the bundled evaluation fixtures. The [package guide](https://github.com/isnt-ltd/isnt-agent/tree/main/distribution) lists service requirements.

To choose the project name and template interactively, run `npm create @isntltd/agent@latest` in a terminal. A name without a template selects the small starter.
