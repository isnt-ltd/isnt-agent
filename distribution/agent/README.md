# @isntltd/agent

Isn't Agent's Node.js routing SDK plans and runs a model turn under a host-supplied policy. It selects from a catalog you configure, validates inputs and structured results, and journals events for replay.

## Run a local turn

Use Node.js 24 or later. The package exports ES modules and includes TypeScript declarations.

```sh
npm install @isntltd/agent
```

Save this as `example.mjs` and run `node example.mjs`.

```js
import {
  DeterministicMockAdapter,
  LOCAL_POLICY,
  MemoryRoutingJournal,
  MOCK_CATALOG,
  runRoutedTurn,
} from '@isntltd/agent';

const options = {
  input: {
    turnId: 'first-turn',
    messages: [{ role: 'user', content: 'A sample input', dataClass: 'synthetic' }],
  },
  policy: LOCAL_POLICY,
  catalog: MOCK_CATALOG,
  adapters: [new DeterministicMockAdapter()],
  journal: new MemoryRoutingJournal(),
};

for await (const event of runRoutedTurn(options)) {
  if (event.type === 'text-delta') process.stdout.write(event.text);
  if (event.type === 'completed') process.stdout.write('\n');
  if (event.type === 'failed') throw new Error(event.code);
}
```

`LOCAL_POLICY` permits the mock provider and blocks network routes. The mock emits fixed synthetic responses. This example runs without a provider account or credentials.

## Integrate with your agent

- Use `planRoute` to inspect the ordered candidates before running a turn. Routing checks the provider, data classification, requested capabilities and configured quality, latency and estimated cost limits.
- Implement `ProviderAdapter` to connect your own backend, or supply a transport to `OpenAIResponsesAdapter` or `OpenAICompatibleChatAdapter`. The HTTP transport factories accept explicit configuration. Apply your policy to every eligible fallback.
- Replace `MemoryRoutingJournal` with a `RoutingJournal` backed by your store for replay across processes or restarts. Implement atomic creation and revision-checked replacement. Reusing a completed or failed turn ID with the original input replays recorded events without another provider call. `afterSequence` resumes replay after a saved event. Reconcile an interrupted running checkpoint with your application before starting a new turn.
- Use `runSpecialist` and `acceptHandoff` to route delegated turns and handle typed specialist results.

This package covers model routing and the per-turn event journal contract. Your application supplies session authorization, tenant-scoped storage, credentials, and review and execution of any proposed tool action. A validated tool-call proposal still needs authorization before execution.

## Data policy

The default policy permits only `synthetic` and `public` inputs. Missing labels and `restricted` inputs always fail. Classify messages on the trusted host.

For internal text, explicitly allow network access, add `internal` to the host and route data classes, and set `internalTextProviderId` to one allowed provider. Use matching OpenAI Responses route and adapter profiles with `internalText: true`, zero images and zero tools. Every message must be a string. Delegation and tools are disabled for the turn. Use `runRoutedTurn` to apply the host policy and check provider approval on replay. Direct `OpenAIResponsesAdapter.stream` calls rely on the configured route and adapter profile and do not apply an independent host policy.

MIT © Isn't Limited
