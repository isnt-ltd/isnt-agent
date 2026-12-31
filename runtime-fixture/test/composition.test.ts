import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createState,
  defineWorkflow,
  transition,
  type Plan,
  type State,
  type Step,
} from '../src/composition';

function step(id: string, kind: Step['kind'], needs: string[] = []): Step {
  return { id, title: id, kind, needs, owner: 'fixture-owner', output: 'result' };
}

const plan = defineWorkflow({
  id: 'example',
  version: 1,
  steps: [
    step('input', 'human'),
    step('independent', 'action'),
    step('draft', 'agent', ['input']),
    step('review', 'approval', ['draft']),
    step('join', 'action', ['draft', 'independent']),
    step('publish', 'effect', ['review', 'draft']),
    step('after', 'wait', ['publish']),
  ],
});

function start(state: State, id: string): State {
  return transition(plan, state, { type: 'start', id, revision: state.revision });
}

function complete(state: State, id: string, value = 'done'): State {
  return transition(plan, state, {
    type: 'complete',
    id,
    revision: state.revision,
    attempt: state.steps[id]!.attempt,
    value,
  });
}

function revise(state: State, id: string): State {
  return transition(plan, state, { type: 'revise', id, revision: state.revision });
}

test('definition rejects malformed, cyclic and unsafe graphs and copies author input', () => {
  const make = (steps: Step[]): Plan => ({ id: 'workflow', version: 1, steps });
  const invalid = [
    [],
    Array.from({ length: 65 }, (_, i) => step(`step-${i}`, 'action')),
    [step('constructor', 'action')],
    [step('__proto__', 'action')],
    [step('prototype', 'action')],
    [step('a\n', 'action')],
    [step('a', 'agent'), step('a', 'action')],
    [step('a', 'action', ['missing'])],
    [step('a', 'action', ['a'])],
    [step('a', 'action', ['b']), step('b', 'action', ['a'])],
    [step('a', 'action'), step('b', 'action', ['a', 'a'])],
    [step('effect', 'effect')],
    [step('review', 'approval'), step('another', 'approval')],
    [...plan.steps, step('second', 'effect', ['review', 'draft'])],
    [
      step('review', 'approval'),
      step('payload', 'action'),
      step('effect', 'effect', ['review', 'payload']),
    ],
    [
      step('review', 'approval'),
      step('task', 'action', ['review']),
      step('effect', 'effect', ['task']),
    ],
    [{ ...step('a', 'action'), owner: '' }],
    [{ ...step('a', 'action'), title: 'a'.repeat(513) }],
  ];
  for (const steps of invalid) assert.throws(() => defineWorkflow(make(steps)));
  assert.throws(() => defineWorkflow({ ...plan, version: 0 }));
  const original = make([step('a', 'action'), step('b', 'agent', ['a'])]);
  const copied = defineWorkflow(original);
  original.steps[1]!.needs.length = 0;
  original.steps[0]!.title = 'changed';
  assert.deepEqual(copied.steps, [step('a', 'action'), step('b', 'agent', ['a'])]);
});

test('independent steps run together and join only after all prerequisites settle', () => {
  const initial = createState(plan);
  const before = JSON.stringify(initial);
  assert.equal(initial.steps.input!.status, 'ready');
  assert.equal(initial.steps.independent!.status, 'ready');
  assert.equal(initial.steps.join!.status, 'blocked');
  assert.throws(() => start(initial, 'join'));
  let state = start(start(initial, 'input'), 'independent');
  assert.equal(state.steps.input!.status, 'running');
  assert.equal(state.steps.independent!.status, 'running');
  state = complete(state, 'input');
  state = complete(start(state, 'draft'), 'draft', 'draft content');
  assert.equal(state.steps.review!.status, 'ready');
  assert.equal(state.steps.join!.status, 'blocked');
  assert.equal(state.steps.publish!.status, 'blocked');
  state = complete(state, 'independent');
  assert.equal(state.steps.join!.status, 'ready');
  state = complete(start(state, 'join'), 'join');
  assert.throws(() => start(state, 'publish'));
  state = complete(start(state, 'review'), 'review');
  assert.equal(state.steps.publish!.status, 'ready');
  state = complete(start(state, 'publish'), 'publish', 'receipt');
  assert.equal(state.steps.after!.status, 'ready');
  assert.equal(JSON.stringify(initial), before);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
});

test('revision resets the corrected branch, expires approvals and preserves unrelated running work', () => {
  let state = start(createState(plan), 'independent');
  state = complete(start(state, 'input'), 'input');
  state = complete(start(state, 'draft'), 'draft', 'original');
  state = complete(start(state, 'review'), 'review', 'approved');
  const original = state;
  state = revise(state, 'draft');
  assert.equal(state.revision, 2);
  assert.deepEqual(state.steps.input, original.steps.input);
  assert.deepEqual(state.steps.independent, original.steps.independent);
  assert.deepEqual(state.steps.draft, { status: 'ready', attempt: 1 });
  assert.deepEqual(state.steps.review, { status: 'blocked', attempt: 1 });
  assert.equal(state.steps.join!.status, 'blocked');
  assert.equal(state.steps.publish!.status, 'blocked');
  assert.throws(() => transition(plan, state, { type: 'revise', id: 'draft', revision: 1 }));
  state = complete(state, 'independent');
  state = complete(start(state, 'draft'), 'draft', 'corrected');
  assert.equal(state.steps.draft!.attempt, 2);
  assert.equal(state.steps.review!.status, 'ready');
  assert.equal(state.steps.join!.status, 'ready');
  assert.equal(state.steps.publish!.status, 'blocked');
  assert.equal(original.steps.draft!.value, 'original');
});

test('revision expires even previously independent approvals', () => {
  let state = complete(start(createState(plan), 'input'), 'input');
  state = complete(start(state, 'draft'), 'draft');
  state = complete(start(state, 'review'), 'review');
  state = revise(state, 'independent');
  assert.equal(state.steps.draft!.status, 'done');
  assert.deepEqual(state.steps.review, { status: 'ready', attempt: 1 });
  assert.equal(state.steps.publish!.status, 'blocked');
});

test('stale and duplicate commands cannot settle or repeat current attempts', () => {
  let state = start(createState(plan), 'input');
  assert.throws(() => start(state, 'input'));
  state = revise(state, 'input');
  state = start(state, 'input');
  assert.throws(() =>
    transition(plan, state, {
      type: 'complete',
      id: 'input',
      revision: 1,
      attempt: 1,
      value: 'old',
    }),
  );
  assert.throws(() =>
    transition(plan, state, {
      type: 'complete',
      id: 'input',
      revision: 2,
      attempt: 1,
      value: 'old',
    }),
  );
  state = complete(state, 'input');
  assert.throws(() => complete(state, 'input'));
  assert.equal(state.steps.input!.attempt, 2);
});

test('failures block dependents until a new pure-step attempt succeeds', () => {
  let state = start(createState(plan), 'input');
  state = transition(plan, state, {
    type: 'fail',
    id: 'input',
    revision: 1,
    attempt: 1,
    value: 'failed',
  });
  assert.deepEqual(state.steps.input, { status: 'failed', attempt: 1, error: 'failed' });
  assert.equal(state.steps.draft!.status, 'blocked');
  assert.throws(() => start(state, 'input'));
  state = transition(plan, state, { type: 'retry', id: 'input', revision: 1 });
  assert.deepEqual(state.steps.input, { status: 'running', attempt: 2 });
  assert.throws(() => transition(plan, state, { type: 'retry', id: 'input', revision: 1 }));
  assert.throws(() =>
    transition(plan, state, { type: 'fail', id: 'input', revision: 1, attempt: 1, value: 'late' }),
  );
  state = complete(state, 'input');
  assert.equal(state.steps.draft!.status, 'ready');
});

test('effects prohibit revision and retry once dispatched, including ambiguous failure', () => {
  let state = complete(start(createState(plan), 'input'), 'input');
  state = complete(start(state, 'independent'), 'independent');
  state = complete(start(state, 'draft'), 'draft');
  state = complete(start(state, 'review'), 'review');
  state = complete(start(state, 'join'), 'join');
  state = start(state, 'publish');
  assert.throws(() => revise(state, 'draft'));
  assert.throws(() => revise(complete(state, 'publish'), 'draft'));
  state = transition(plan, state, {
    type: 'fail',
    id: 'publish',
    revision: 1,
    attempt: 1,
    value: 'unknown outcome',
  });
  assert.throws(() => revise(state, 'draft'));
  assert.throws(() => transition(plan, state, { type: 'retry', id: 'publish', revision: 1 }));
  assert.equal(state.steps.after!.status, 'blocked');
});
