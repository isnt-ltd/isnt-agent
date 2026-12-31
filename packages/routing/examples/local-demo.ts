import { DeterministicMockAdapter, LOCAL_POLICY, MemoryRoutingJournal, MOCK_CATALOG, runRoutedTurn } from "../src/index.ts";

const journal = new MemoryRoutingJournal();
const options = {
  input: { turnId: "local-demo", messages: [{ role: "user" as const, content: "Summarize a synthetic training fixture.", dataClass: "synthetic" as const }] },
  catalog: MOCK_CATALOG,
  policy: LOCAL_POLICY,
  adapters: [new DeterministicMockAdapter({ scenario: "missing-evidence" })],
  journal,
};
for await (const event of runRoutedTurn(options)) process.stdout.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
const saved = await journal.read(options.input.turnId);
console.log(JSON.stringify({ pinnedModel: saved?.attempts.at(-1)?.model, status: saved?.status }));
let replayed = 0;
for await (const _event of runRoutedTurn({ ...options, adapters: [] })) replayed += 1;
console.log(JSON.stringify({ replayedEvents: replayed, providerCallsOnReplay: 0 }));
