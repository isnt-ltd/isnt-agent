import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LOCAL_POLICY,
  MemoryRoutingJournal,
  MOCK_CATALOG,
  ProviderFailure,
  RoutingError,
  planRoute,
  runRoutedTurn,
  type ModelRoute,
  type ProviderAdapter,
  type RoutingCheckpoint,
  type RunTurnOptions,
  type RoutedEvent,
  type TurnInput,
} from '../src/index.ts';

const input: TurnInput = {
  turnId: 'synthetic-reservation',
  messages: [{ role: 'user', content: 'Synthetic fixture', dataClass: 'synthetic' }],
};
const routes = (): ModelRoute[] => [
  { ...MOCK_CATALOG[0]!, plannedAttemptUnits: 1 },
  { ...MOCK_CATALOG[1]!, plannedAttemptUnits: 2 },
];
async function collect(options: RunTurnOptions): Promise<RoutedEvent[]> {
  const values: RoutedEvent[] = [];
  for await (const value of runRoutedTurn(options)) values.push(value);
  return values;
}
const hasCode = (code: string) => (error: unknown) =>
  error instanceof RoutingError && error.code === code;
class CountingJournal extends MemoryRoutingJournal {
  creates = 0;
  replaces = 0;
  override async create(record: RoutingCheckpoint) {
    this.creates++;
    return super.create(record);
  }
  override async replace(turnId: string, revision: number, record: RoutingCheckpoint) {
    this.replaces++;
    return super.replace(turnId, revision, record);
  }
}

test('reserved model units bind the complete selected fallback plan before dispatch', async () => {
  const catalog = routes();
  const lower = { ...MOCK_CATALOG[0]!, id: 'lower-unselected', quality: 1 };
  catalog.push(lower);
  // Model units are evaluated on the already selected fallback set, after
  // USD policy, ranking and maxAttempts. The unselected route needs no units.
  const prior = planRoute(input, catalog, LOCAL_POLICY);
  const plan = planRoute(input, catalog, LOCAL_POLICY, 3);
  assert.deepEqual(plan.candidates, prior.candidates);
  assert.deepEqual(plan.excluded, prior.excluded);
  assert.equal(plan.candidates.length, 2);
  assert.deepEqual(plan.modelReservation, { reservedUnits: 3, totalAttemptUnits: 3 });
  assert(Object.hasOwn(plan.candidates[0]!.route, 'plannedAttemptUnits'));
  assert.deepEqual(
    planRoute(input, [catalog[0]!, lower], { ...LOCAL_POLICY, maxAttempts: 1 }, 1).modelReservation,
    { reservedUnits: 1, totalAttemptUnits: 1 },
  );
  const priced = [
    { ...catalog[0]!, outputUsdPerMillion: 1 },
    { ...lower, outputUsdPerMillion: 1 },
  ];
  const usdPolicy = { ...LOCAL_POLICY, maxEstimatedCostUsd: 0.0003 };
  assert.equal(planRoute(input, priced, usdPolicy, 1).candidates.length, 1);
  assert.deepEqual(
    planRoute(input, priced, usdPolicy, 1).candidates,
    planRoute(input, priced, usdPolicy).candidates,
  );

  const journal = new CountingJournal();
  const calls: string[] = [];
  const adapter: ProviderAdapter = {
    id: 'mock',
    async *stream(turn, route) {
      calls.push(route.id);
      const checkpoint = await journal.read(turn.turnId);
      assert.deepEqual(checkpoint?.plan.modelReservation, plan.modelReservation);
      assert.deepEqual(checkpoint?.plan.candidates, plan.candidates);
      if (calls.length === 1) {
        assert.equal(route.plannedAttemptUnits, 1);
        // Both the caller's catalog and the adapter's local route copy can
        // change without changing the durable pinned fallback or its units.
        catalog[1]!.plannedAttemptUnits = 100;
        route.plannedAttemptUnits = 100;
        throw new ProviderFailure('rate_limited', { retryable: true, safeToFallback: true });
      }
      assert.equal(route.plannedAttemptUnits, 2);
      yield { type: 'text-delta', text: 'bounded fixture' };
      yield { type: 'finish' };
    },
  };
  const options: RunTurnOptions = {
    input,
    catalog,
    policy: LOCAL_POLICY,
    adapters: [adapter],
    journal,
    plannedModelUnits: 3,
  };
  const read = journal.read.bind(journal);
  journal.read = async (id) => {
    options.plannedModelUnits = 1;
    return read(id);
  };
  const events = await collect(options);
  assert.equal(events.at(-1)?.type, 'completed');
  assert.deepEqual(
    calls,
    plan.candidates.map((candidate) => candidate.route.id),
  );
  const saved = await journal.read(input.turnId);
  assert.deepEqual(saved?.plan.modelReservation, plan.modelReservation);
  assert.deepEqual(saved?.plan.candidates, plan.candidates);
  assert.deepEqual(
    saved?.attempts.map((a) => a.outcome),
    ['fallback', 'completed'],
  );
  assert.equal(journal.creates, 1);
});

test('invalid or insufficient model reservation never creates a journal or dispatches', async () => {
  const invalid = [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null];
  const cases: { catalog: ModelRoute[]; units: number; code: string }[] = [];
  for (const units of invalid)
    cases.push({ catalog: routes(), units: units as number, code: 'model_reservation_invalid' });
  for (const units of [undefined, ...invalid])
    cases.push({
      catalog: [routes()[0]!, { ...routes()[1]!, plannedAttemptUnits: units as number }],
      units: 10,
      code: 'model_reservation_invalid',
    });
  cases.push(
    { catalog: routes(), units: 2, code: 'model_reservation_exceeded' },
    {
      catalog: [
        { ...routes()[0]!, plannedAttemptUnits: Number.MAX_SAFE_INTEGER },
        { ...routes()[1]!, plannedAttemptUnits: 1 },
      ],
      units: Number.MAX_SAFE_INTEGER,
      code: 'model_reservation_exceeded',
    },
  );
  const exactMax = planRoute(
    input,
    [{ ...routes()[0]!, plannedAttemptUnits: Number.MAX_SAFE_INTEGER }],
    LOCAL_POLICY,
    Number.MAX_SAFE_INTEGER,
  );
  assert.deepEqual(exactMax.modelReservation, {
    reservedUnits: Number.MAX_SAFE_INTEGER,
    totalAttemptUnits: Number.MAX_SAFE_INTEGER,
  });
  let calls = 0;
  const adapter: ProviderAdapter = {
    id: 'mock',
    async *stream() {
      calls++;
      yield { type: 'finish' };
    },
  };
  for (const { catalog, units, code } of cases) {
    assert.throws(() => planRoute(input, catalog, LOCAL_POLICY, units), hasCode(code));
    const journal = new CountingJournal();
    await assert.rejects(
      collect({
        input,
        catalog,
        policy: LOCAL_POLICY,
        adapters: [adapter],
        journal,
        plannedModelUnits: units,
      }),
      hasCode(code),
    );
    assert.equal(journal.creates, 0);
    assert.equal(journal.replaces, 0);
    assert.equal(await journal.read(input.turnId), undefined);
  }
  assert.equal(calls, 0);
});

test('reserved model replay uses the pinned candidates and denies changed or malformed reservations', async () => {
  let calls = 0;
  const journal = new CountingJournal();
  const adapter: ProviderAdapter = {
    id: 'mock',
    async *stream() {
      calls++;
      yield { type: 'text-delta', text: 'pinned fixture' };
      yield { type: 'finish' };
    },
  };
  const options: RunTurnOptions = {
    input,
    catalog: routes(),
    policy: LOCAL_POLICY,
    adapters: [adapter],
    journal,
    plannedModelUnits: 4,
  };
  const events = await collect(options);
  assert.equal(events.at(-1)?.type, 'completed');
  const checkpoint = (await journal.read(input.turnId))!;
  assert.deepEqual(checkpoint.plan.modelReservation, { reservedUnits: 4, totalAttemptUnits: 3 });
  const restored = new CountingJournal();
  assert(await restored.create(JSON.parse(JSON.stringify(checkpoint))));
  const replay: RunTurnOptions = {
    ...options,
    catalog: [],
    journal: restored,
    policy: { ...LOCAL_POLICY, version: 'later' },
  };
  assert.deepEqual(await collect(replay), events);
  assert.deepEqual(await collect({ ...replay, afterSequence: 1 }), events.slice(1));
  for (const units of [undefined, 3, 5])
    await assert.rejects(
      collect({ ...replay, plannedModelUnits: units }),
      hasCode('model_reservation_mismatch'),
    );
  await assert.rejects(
    collect({ ...replay, plannedModelUnits: 0 }),
    hasCode('model_reservation_invalid'),
  );
  const corrupted: ((pin: RoutingCheckpoint) => void)[] = [
    (pin) => {
      delete pin.plan.modelReservation;
    },
    (pin) => {
      pin.plan.modelReservation = undefined;
    },
    (pin) => {
      pin.plan.modelReservation = null as unknown as NonNullable<typeof pin.plan.modelReservation>;
    },
    (pin) => {
      pin.plan.modelReservation!.reservedUnits = 5;
    },
    (pin) => {
      pin.plan.modelReservation!.totalAttemptUnits = 2;
    },
    (pin) => {
      pin.plan.modelReservation!.totalAttemptUnits = NaN;
    },
    (pin) => {
      pin.plan.modelReservation = { ...pin.plan.modelReservation!, extra: 1 } as NonNullable<
        typeof pin.plan.modelReservation
      >;
    },
    (pin) => {
      delete pin.plan.candidates[1]!.route.plannedAttemptUnits;
    },
    (pin) => {
      pin.plan.candidates[1]!.route.plannedAttemptUnits = 3;
    },
    (pin) => {
      pin.plan.candidates[1]!.route.plannedAttemptUnits = Number.MAX_SAFE_INTEGER;
    },
    (pin) => {
      pin.plan.candidates = [];
    },
    (pin) => {
      pin.plan.candidates = null as unknown as typeof pin.plan.candidates;
    },
  ];
  for (const mutate of corrupted) {
    const damaged = structuredClone(checkpoint);
    mutate(damaged);
    const damagedJournal = new CountingJournal();
    await damagedJournal.create(damaged);
    const opts = { ...replay, journal: damagedJournal };
    // Even partial replay is denied before any events or provider dispatch.
    const iterator = runRoutedTurn({ ...opts, afterSequence: 1 });
    await assert.rejects(iterator.next(), hasCode('model_reservation_mismatch'));
    assert.equal(damagedJournal.creates, 1);
    assert.equal(damagedJournal.replaces, 0);
  }
  // Journal values with inherited metadata cannot masquerade as a pinned
  // reservation even if the inherited numbers happen to match the caller.
  const inherited = structuredClone(checkpoint);
  delete inherited.plan.modelReservation;
  Object.setPrototypeOf(inherited.plan, { modelReservation: checkpoint.plan.modelReservation });
  const inheritedJournal = new CountingJournal();
  inheritedJournal.read = async () => inherited;
  await assert.rejects(
    collect({ ...replay, journal: inheritedJournal }),
    hasCode('model_reservation_mismatch'),
  );
  await assert.rejects(
    collect({ ...replay, journal: inheritedJournal, plannedModelUnits: undefined }),
    hasCode('model_reservation_mismatch'),
  );
  for (const nonDataUnits of ['inherited', 'accessor']) {
    const damaged = structuredClone(checkpoint);
    const route = damaged.plan.candidates[1]!.route;
    delete route.plannedAttemptUnits;
    if (nonDataUnits === 'inherited') Object.setPrototypeOf(route, { plannedAttemptUnits: 2 });
    else Object.defineProperty(route, 'plannedAttemptUnits', { enumerable: true, get: () => 2 });
    const damagedJournal = new CountingJournal();
    damagedJournal.read = async () => damaged;
    await assert.rejects(
      collect({ ...replay, journal: damagedJournal }),
      hasCode('model_reservation_mismatch'),
    );
    assert.equal(damagedJournal.replaces, 0);
  }
  for (const field of ['plan', 'units']) {
    const damaged = structuredClone(checkpoint);
    const savedReservation = damaged.plan.modelReservation!;
    if (field === 'plan')
      Object.defineProperty(damaged.plan, 'modelReservation', {
        enumerable: true,
        get: () => savedReservation,
      });
    else
      Object.defineProperty(savedReservation, 'reservedUnits', { enumerable: true, get: () => 4 });
    const damagedJournal = new CountingJournal();
    damagedJournal.read = async () => damaged;
    await assert.rejects(
      collect({ ...replay, journal: damagedJournal }),
      hasCode('model_reservation_mismatch'),
    );
  }
  const running = new CountingJournal();
  await running.create({ ...checkpoint, status: 'running' });
  await assert.rejects(
    collect({ ...replay, journal: running }),
    hasCode('turn_in_progress_or_interrupted'),
  );
  await assert.rejects(
    collect({ ...replay, journal: running, plannedModelUnits: 5 }),
    hasCode('model_reservation_mismatch'),
  );
  assert.equal(calls, 1);
  assert.equal(restored.creates, 1);
  assert.equal(restored.replaces, 0);
});

test('legacy unbudgeted replay cannot acquire a model reservation retroactively', async () => {
  let calls = 0;
  const journal = new CountingJournal();
  const adapter: ProviderAdapter = {
    id: 'mock',
    async *stream() {
      calls++;
      yield { type: 'finish' };
    },
  };
  const options: RunTurnOptions = {
    input,
    catalog: MOCK_CATALOG,
    policy: LOCAL_POLICY,
    adapters: [adapter],
    journal,
  };
  const events = await collect(options);
  const saved = (await journal.read(input.turnId))!;
  assert(!Object.hasOwn(saved.plan, 'modelReservation'));
  const replay = { ...options, catalog: routes() };
  assert.deepEqual(await collect(replay), events);
  await assert.rejects(
    collect({ ...replay, plannedModelUnits: 3 }),
    hasCode('model_reservation_mismatch'),
  );
  assert.equal(calls, 1);
  assert.equal(journal.creates, 1);
});
