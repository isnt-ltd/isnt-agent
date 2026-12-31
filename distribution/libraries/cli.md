# @isntltd/cli

Install with `npm install @isntltd/cli` on Node.js 24 or later. Run `npx isnt-agent doctor --json` to check prerequisites. PostgreSQL utilities are optional for a client that connects to an existing local service.

```sh
npx isnt-agent config --name stock-check --out ./stock-config --no-chat
npx isnt-agent validate --input submission.json
npx isnt-agent run --help
```

`config` writes a manifest and environment defaults into a new folder. To start a TypeScript app, use `npm create @isntltd/agent@latest stock-check -- --template full`.

`validate` checks the public request shape locally. The service enforces the full schema and policy. Use a loopback `--host` and set `ISNT_AGENT_RUN_TOKEN` in the calling process for `run`, `inspect` and `batch`. Keep tokens out of command arguments and reports. Inspect an uncertain outcome before submitting again.
