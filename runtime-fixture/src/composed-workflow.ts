import {
  condition,
  defineQuery,
  defineUpdate,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import {
  createState,
  defineWorkflow,
  transition,
  type Plan,
  type State,
  type Step,
} from './composition';

export type Work = {
  workflowId: string;
  revision: number;
  attempt: number;
  step: Step;
  inputs: Record<string, string>;
};
export type Response = {
  type: 'complete' | 'revise' | 'cancel' | 'retry' | 'reject';
  id: string;
  revision: number;
  actor: string;
  value: string;
  attempt?: number;
  basis?: string;
};
export type View = {
  state: State;
  history: string[];
  finished: boolean;
  result: string;
};

export const getProgress = defineQuery<View>('progress');
export const respond = defineUpdate<boolean, [Response]>('respond');
function activities() {
  return proxyActivities<{ performStep(task: Work): Promise<string> }>({
    startToCloseTimeout: '90s',
    scheduleToCloseTimeout: '2m',
    // Never repeat a possibly committed external action. Its trusted adapter owns reconciliation.
    retry: { maximumAttempts: 1 },
  });
}

/**
 * Called inside an application's Temporal workflow. The application supplies trusted definitions
 * and an authorization function. It must authenticate callers before forwarding updates.
 */
export async function executeComposition(
  definition: Plan,
  authorize: (response: Response, step: Step | undefined, state: State) => boolean,
): Promise<View> {
  const work = activities();
  const plan = defineWorkflow(definition);
  const workflowId = workflowInfo().workflowId;
  let state = createState(plan);
  let result = '';
  let change = 0;
  const history: string[] = [];
  function record(event: string) {
    history.push('v' + state.revision + ' · ' + event);
    change++;
  }
  const view = () => ({ state, history, finished: Boolean(result), result });
  setHandler(getProgress, view);

  function launch(step: Step, retry = false) {
    const { id } = step;
    const revision = state.revision;
    state = transition(plan, state, { type: retry ? 'retry' : 'start', id, revision });
    const attempt = state.steps[id]!.attempt;
    const inputs = Object.fromEntries(step.needs.map((key) => [key, state.steps[key]!.value!]));
    record(step.title + ' started');
    function settle(type: 'complete' | 'fail', value: string) {
      // A replacement may have invalidated this work while the activity was in flight.
      const current = state.steps[id]!;
      if (result || current.status !== 'running' || current.attempt !== attempt) return;
      state = transition(plan, state, { type, id, revision: state.revision, attempt, value });
      record(step.title + (type === 'complete' ? ' completed' : ' failed'));
      if (type === 'fail' && step.kind === 'effect')
        result = 'Delivery unresolved. Check the destination receipt.';
    }
    void work
      .performStep({ workflowId, revision, attempt, step, inputs })
      .then((value) => settle('complete', value))
      .catch(() =>
        settle('fail', step.kind === 'effect' ? 'Delivery unresolved' : 'Activity failed'),
      );
  }

  setHandler(respond, (command) => {
    const { revision, id, type, value } = command;
    const step = plan.steps.find((candidate) => candidate.id === id);
    if (result || revision !== state.revision || !authorize(command, step, state)) return false;
    const committed = plan.steps.some(
      (item) =>
        (item.kind === 'effect' && !['blocked', 'ready'].includes(state.steps[item.id]!.status)) ||
        (item.kind === 'approval' && state.steps[item.id]!.status === 'done'),
    );
    if (type === 'cancel' || type === 'reject') {
      if (
        committed ||
        (type === 'reject' && (step?.kind !== 'approval' || state.steps[id]!.status !== 'ready'))
      )
        return false;
      result = type === 'cancel' ? 'Cancelled' : 'Rejected';
      record(result);
      return true;
    }
    if (!step) return false;
    const entry = state.steps[id]!;
    if (type === 'revise') {
      if (committed) return false;
      state = transition(plan, state, { type, id, revision });
      record(step.title + ' replaced. Dependent work reopened.');
      return true;
    }
    if (type === 'retry') {
      if (entry.status !== 'failed' || command.attempt !== entry.attempt || step.kind === 'effect')
        return false;
      launch(step, true);
      return true;
    }
    if (
      type !== 'complete' ||
      !['human', 'approval', 'wait'].includes(step.kind) ||
      entry.status !== 'ready'
    )
      return false;
    const started = transition(plan, state, { type: 'start', id, revision });
    state = transition(plan, started, {
      type,
      id,
      revision,
      attempt: started.steps[id]!.attempt,
      value,
    });
    record(step.title + ' completed by ' + command.actor);
    return true;
  });

  while (!result) {
    for (const step of plan.steps) {
      if (
        state.steps[step.id]!.status === 'ready' &&
        ['action', 'agent', 'effect'].includes(step.kind)
      )
        launch(step);
    }
    if (plan.steps.every((step) => state.steps[step.id]!.status === 'done')) {
      result = 'Completed';
      record(result);
      break;
    }
    const observed = change;
    await condition(() => observed !== change);
  }
  return view();
}
