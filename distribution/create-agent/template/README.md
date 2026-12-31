# Stock check

This small TypeScript agent uses a local rule to recommend how many boxes to order. The target is 20 boxes. It never places an order. Node.js 24 or later runs the TypeScript directly.

```sh
npm install
npm test
npm start
```

The example starts with 12 boxes and recommends ordering 8. Change the synthetic count in `main.ts` to `'25'` or `'unknown'` and run it again. Edit the rule in `agent.ts` to change the recommendation.

The framework selects the route, checks the data policy and records the events. The tests replay a completed turn with no provider available and check that restricted input is denied. The journal lasts for one process. Use a distinct turn ID for new input.

## Try a local model

If you run a local OpenAI-compatible chat server, replace `model-id` with one of its model IDs and supply its port.

```sh
npm start -- --explain model-id 11434
```

Only this option sends the synthetic count and recommendation to `http://127.0.0.1:11434/v1/chat/completions` (or the specified loopback port). Use a server you control that supports streaming without credentials. The explanation streams to the terminal. The rule still makes the recommendation.

See `explain.ts` for the adapter, catalog and policy. Keep secrets and data classification in your trusted host. Treat streamed text as provisional until the turn completes.
