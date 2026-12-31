import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DeterministicMockAdapter, LOCAL_POLICY, MemoryRoutingJournal, MOCK_CATALOG, OpenAIResponsesAdapter,
  planRoute, ProviderFailure, runRoutedTurn,
} from "../src/index.ts";
import type { ModelRoute, OpenAIResponsesTransport, ProviderAdapter, ProviderEvent, RunTurnOptions, TurnInput } from "../src/index.ts";

const input: TurnInput = { turnId: "synthetic-test", messages: [{ role: "user", content: "Summarize this synthetic sample.", dataClass: "synthetic" }] };
const options = (changes: Partial<RunTurnOptions> = {}): RunTurnOptions => ({ input, policy: LOCAL_POLICY, catalog: MOCK_CATALOG,
  adapters: [new DeterministicMockAdapter()], journal: new MemoryRoutingJournal(), ...changes });
async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of stream) values.push(value);
  return values;
}
async function collect(opts: RunTurnOptions) { return drain(runRoutedTurn(opts)); }
const primary = MOCK_CATALOG[0]!;
const secondary = MOCK_CATALOG[1]!;

test("quality, latency and cost preferences rank deterministically", () => {
  assert.equal(planRoute(input, MOCK_CATALOG, LOCAL_POLICY).candidates[0]?.route.id, primary.id);
  assert.equal(planRoute(input, MOCK_CATALOG, { ...LOCAL_POLICY, preference: "latency" }).candidates[0]?.route.id, secondary.id);
  const catalog = [{ ...primary, outputUsdPerMillion: 2 }, { ...secondary, outputUsdPerMillion: 1 }];
  assert.equal(planRoute(input, catalog, { ...LOCAL_POLICY, preference: "cost" }).candidates[0]?.route.id, secondary.id);
  const tie = [{ ...primary, id: "z" }, { ...primary, id: "a" }];
  assert.equal(planRoute(input, tie, LOCAL_POLICY).candidates[0]?.route.id, "a");
});

test("hard data/network/provider/capability gates precede preference", () => {
  for (const dataClass of ["internal", "restricted", undefined, "Synthetic"]) {
    const invalid = { ...input, messages: [{ ...input.messages[0]!, dataClass }] } as TurnInput;
    assert.throws(() => planRoute(invalid, MOCK_CATALOG, LOCAL_POLICY), /data_class_denied/);
  }
  const denied: ModelRoute = { ...primary, id: "remote", provider: "other", network: true, capabilities: ["text"], allowedDataClasses: ["public"] };
  const plan = planRoute({ ...input, output: "json" }, [...MOCK_CATALOG, denied], LOCAL_POLICY);
  assert.deepEqual(plan.candidates.map(c => c.route.id), [primary.id]);
  assert.deepEqual(plan.excluded.find(c => c.routeId === "remote")?.reasons,
    ["provider_denied", "network_denied", "data_class_denied", "capability_missing"]);
});

test("quality, latency, estimates and aggregate fallback budget are bounded", () => {
  assert.throws(() => planRoute(input, MOCK_CATALOG, { ...LOCAL_POLICY, minQuality: 6 }), /invalid_policy/);
  assert.equal(planRoute(input, MOCK_CATALOG, { ...LOCAL_POLICY, minQuality: 4 }).candidates.length, 1);
  assert.equal(planRoute(input, MOCK_CATALOG, { ...LOCAL_POLICY, maxExpectedLatencyMs: 2 }).candidates[0]?.route.id, secondary.id);
  const paid = MOCK_CATALOG.map(r => ({ ...r, outputUsdPerMillion: 1 }));
  const plan = planRoute(input, paid, { ...LOCAL_POLICY, maxEstimatedCostUsd: 0.0003 });
  assert.equal(plan.candidates.length, 1);
  assert.ok(plan.candidates.reduce((sum, c) => sum + c.estimatedCostUsd, 0) <= 0.0003);
  assert.throws(() => planRoute(input, paid, { ...LOCAL_POLICY, maxEstimatedCostUsd: 0 }), /no_eligible_model/);
});

test("invalid catalog values and duplicate IDs fail closed", () => {
  for (const route of [{ ...primary, quality: NaN }, { ...primary, inputUsdPerMillion: -1 }, { ...primary, expectedLatencyMs: Infinity }]) {
    assert.throws(() => planRoute(input, [route], LOCAL_POLICY), /invalid_catalog/);
  }
  assert.throws(() => planRoute(input, [primary, primary], LOCAL_POLICY), /invalid_catalog/);
});

test("pin is durable before provider call; completed turn replays stable IDs with no provider", async () => {
  const journal = new MemoryRoutingJournal();
  let calls = 0;
  const delegate = new DeterministicMockAdapter();
  const adapter: ProviderAdapter = { id: "mock", async *stream(i, route, signal) {
    calls += 1;
    const pin = await journal.read(i.turnId);
    assert.equal(pin?.status, "running");
    assert.equal(pin?.attempts[0]?.model, route.model);
    yield* delegate.stream(i, route, signal);
  } };
  const opts = options({ journal, adapters: [adapter] });
  const first = await collect(opts);
  assert.equal(calls, 1);
  const record = await journal.read(input.turnId);
  assert.equal(record?.status, "completed");
  assert.equal(record?.plan.candidates[0]?.route.model, primary.model);
  // Simulates a restarted journal using serialized data; current model order is irrelevant.
  const restored = new MemoryRoutingJournal();
  await restored.create(JSON.parse(JSON.stringify(record)));
  const replay = await collect({ ...opts, journal: restored, adapters: [], catalog: [], policy: { ...LOCAL_POLICY, preference: "latency", version: "v2" } });
  assert.deepEqual(replay, first);
  assert.equal(calls, 1);
  const tail = await collect({ ...opts, afterSequence: 2, adapters: [] });
  assert.deepEqual(tail, first.filter(e => e.sequence > 2));
  await assert.rejects(collect({ ...opts, input: { ...input, maxOutputTokens: 100 } }), /turn_input_mismatch/);
});

test("only known safe failure before provider events falls back; selected model is persisted", async () => {
  const calls: string[] = [];
  const journal = new MemoryRoutingJournal();
  const adapter: ProviderAdapter = { id: "mock", async *stream(i, route, signal) {
    calls.push(route.id);
    if (route.id === primary.id) throw new ProviderFailure("rate_limited", { retryable: true, safeToFallback: true });
    yield* new DeterministicMockAdapter().stream(i, route, signal);
  } };
  const events = await collect(options({ journal, adapters: [adapter] }));
  assert.deepEqual(calls, [primary.id, secondary.id]);
  assert.equal(events[0]?.type, "route");
  assert.equal(events[0]?.type === "route" && events[0].model, secondary.model);
  assert.deepEqual((await journal.read(input.turnId))?.attempts.map(a => a.outcome), ["fallback", "completed"]);
});

for (const barrier of ["text-delta", "usage", "side-effect-started"] as const) {
  test(`${barrier} prevents fallback even if adapter claims safe`, async () => {
    let calls = 0;
    const journal = new MemoryRoutingJournal();
    const adapter: ProviderAdapter = { id: "mock", async *stream() {
      calls += 1;
      yield barrier === "text-delta" ? { type: barrier, text: "partial" } : barrier === "usage" ? { type: barrier, inputTokens: 1, outputTokens: 1 } : { type: barrier };
      throw new ProviderFailure("failed", { retryable: true, safeToFallback: true });
    } };
    const opts = options({ adapters: [adapter], journal });
    const events = await collect(opts);
    assert.equal(calls, 1);
    assert.equal(events.at(-1)?.type, "failed");
    assert.deepEqual(await collect({ ...opts, adapters: [] }), events);
    assert.equal(calls, 1);
  });
}

test("unknown failures, unsafe failures, and silent end never fall back", async () => {
  for (const failure of [new Error("do not log this"), new ProviderFailure("timeout", { retryable: true }), null]) {
    let calls = 0;
    const adapter: ProviderAdapter = { id: "mock", async *stream() {
      calls += 1;
      if (failure) throw failure;
    } };
    const events = await collect(options({ adapters: [adapter] }));
    assert.equal(calls, 1);
    assert.equal(events.at(-1)?.type, "failed");
    assert.ok(!JSON.stringify(events).includes("do not log this"));
  }
});

test("canceling consumption persists interrupted status and prevents regeneration", async () => {
  const opts = options();
  const iterator = runRoutedTurn(opts);
  assert.equal((await iterator.next()).value?.type, "route");
  await iterator.return(undefined);
  const record = await opts.journal.read(input.turnId);
  assert.equal(record?.status, "failed");
  assert.equal(record?.events.at(-1)?.type, "failed");
  const replay = await collect({ ...opts, adapters: [] });
  assert.deepEqual(replay, record?.events);
});

test("concurrent, uncertain running, and journal failures cannot duplicate provider calls", async () => {
  const opts = options();
  const iterator = runRoutedTurn(opts);
  await iterator.next();
  await assert.rejects(collect(opts), /turn_in_progress_or_interrupted/);
  await iterator.return(undefined);
  let calls = 0;
  const adapter: ProviderAdapter = { id: "mock", async *stream() { calls += 1; yield { type: "finish" }; } };
  const failing = new MemoryRoutingJournal();
  failing.replace = async () => false;
  await assert.rejects(collect(options({ journal: failing, adapters: [adapter] })), /journal_conflict/);
  assert.equal(calls, 0);
});

test("abort before execution leaves no pin or provider call", async () => {
  const controller = new AbortController(); controller.abort();
  const opts = options({ signal: controller.signal });
  await assert.rejects(collect(opts), /aborted/);
  assert.equal(await opts.journal.read(input.turnId), undefined);
});

test("mock is deterministic and exposes explicit offline safety fixtures", async () => {
  for (const scenario of ["answer", "missing-evidence", "refuse", "escalate"] as const) {
    const opts = options({ input: { ...input, output: "json" }, adapters: [new DeterministicMockAdapter({ scenario })] });
    const first = await collect(opts);
    const second = await collect({ ...opts, journal: new MemoryRoutingJournal() });
    assert.deepEqual(first, second);
    const result = JSON.parse(first.filter(e => e.type === "text-delta").map(e => e.type === "text-delta" ? e.text : "").join(""));
    assert.equal(result.scenario, scenario);
    assert.equal(result.kind, "synthetic");
  }
});

test("OpenAI seam uses pinned model, no store/retries/tools, and terminal completion", async () => {
  const requests: unknown[] = [];
  const transport: OpenAIResponsesTransport = { async create(request, opts) {
    requests.push(request, opts);
    return (async function* () {
      yield { type: "response.output_text.delta", delta: "hello" };
      yield { type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 1 } } };
    })();
  } };
  const adapter = new OpenAIResponsesAdapter(transport);
  const route = { ...primary, provider: "openai", network: true, model: "explicit-test-snapshot" };
  const events: ProviderEvent[] = await drain(adapter.stream(input, route));
  assert.deepEqual(events.map(e => e.type), ["text-delta", "usage", "finish"]);
  assert.deepEqual(requests[0], { model: route.model, input: input.messages.map(({ role, content }) => ({ role, content })), stream: true, store: false, max_output_tokens: 256 });
  assert.deepEqual(requests[1], { signal: undefined, maxRetries: 0, timeout: 30_000 });
});

test("OpenAI incomplete/silent streams and unknown timeout cannot claim success or safe fallback", async () => {
  for (const events of [[], [{ type: "response.output_text.done" }], [{ type: "response.incomplete" }]]) {
    const adapter = new OpenAIResponsesAdapter({ async create() { return (async function* () { yield* events; })(); } });
    await assert.rejects(drain(adapter.stream(input, { ...primary, provider: "openai", network: true })), /incomplete/);
  }
  const rateLimited = new OpenAIResponsesAdapter({ async create() { throw { status: 429 }; } });
  await assert.rejects(drain(rateLimited.stream(input, { ...primary, provider: "openai", network: true })), (e: unknown) => e instanceof ProviderFailure && e.safeToFallback);
  const timeout = new OpenAIResponsesAdapter({ async create() { throw new Error("timeout"); } });
  await assert.rejects(drain(timeout.stream(input, { ...primary, provider: "openai", network: true })), (e: unknown) => e instanceof ProviderFailure && !e.safeToFallback);
});
