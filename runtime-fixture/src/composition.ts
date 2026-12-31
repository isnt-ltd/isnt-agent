export type Step = {
  id: string;
  title: string;
  kind: 'action' | 'agent' | 'human' | 'approval' | 'wait' | 'effect';
  needs: string[];
  owner: string;
  output: string;
};

export type Plan = { id: string; version: number; steps: Step[] };

type StepState = {
  status: 'blocked' | 'ready' | 'running' | 'done' | 'failed';
  attempt: number;
  value?: string;
  error?: string;
};

export type State = { revision: number; steps: Record<string, StepState> };

export type Command =
  | { type: 'start' | 'retry'; id: string; revision: number }
  | { type: 'complete' | 'fail'; id: string; revision: number; attempt: number; value: string }
  | { type: 'revise'; id: string; revision: number };

const maxSteps = 64;
const maxValueLength = 16_384;
const kinds = ['action', 'agent', 'human', 'approval', 'wait', 'effect'];

function identifier(value: string): boolean {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$(?![\s\S])/.test(value) &&
    !Object.hasOwn(Object.prototype, value) &&
    value !== 'prototype'
  );
}

function label(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
}

/** Validate a trusted, versioned definition before use and detach it from its authoring input. */
export function defineWorkflow(plan: Plan): Plan {
  if (
    !plan ||
    !identifier(plan.id) ||
    !Number.isSafeInteger(plan.version) ||
    plan.version < 1 ||
    !Array.isArray(plan.steps) ||
    plan.steps.length < 1 ||
    plan.steps.length > maxSteps
  ) {
    throw new Error('Invalid workflow definition');
  }

  const byId = new Map<string, Step>();
  for (const step of plan.steps) {
    if (
      !step ||
      !identifier(step.id) ||
      byId.has(step.id) ||
      !label(step.title) ||
      !label(step.owner) ||
      !label(step.output) ||
      !kinds.includes(step.kind) ||
      !Array.isArray(step.needs) ||
      step.needs.length >= maxSteps ||
      !step.needs.every(identifier) ||
      new Set(step.needs).size !== step.needs.length
    ) {
      throw new Error('Invalid or duplicate workflow step');
    }
    byId.set(step.id, step);
  }

  if (
    plan.steps.filter((step) => step.kind === 'effect').length > 1 ||
    plan.steps.filter((step) => step.kind === 'approval').length > 1
  ) {
    throw new Error('Only one approval and one external effect are supported per workflow');
  }
  for (const step of plan.steps) {
    if (step.needs.some((id) => !byId.has(id))) {
      throw new Error(`Unknown prerequisite for ${step.id}`);
    }
    if (step.kind === 'effect') {
      const approvals = step.needs.filter((id) => byId.get(id)!.kind === 'approval');
      const payload = step.needs.filter((id) => !approvals.includes(id));
      if (
        !approvals.length ||
        !payload.length ||
        !approvals.every((id) => payload.every((input) => byId.get(id)!.needs.includes(input)))
      ) {
        throw new Error(`Effect ${step.id} requires approval covering each payload input`);
      }
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error(`Cyclic prerequisite at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const need of byId.get(id)!.needs) visit(need);
    visiting.delete(id);
    visited.add(id);
  }
  for (const step of plan.steps) visit(step.id);

  return {
    id: plan.id,
    version: plan.version,
    steps: plan.steps.map(({ id, title, kind, needs, owner, output }) => ({
      id,
      title,
      kind,
      needs: [...needs],
      owner,
      output,
    })),
  };
}

export function createState(plan: Plan): State {
  const definition = defineWorkflow(plan);
  return {
    revision: 1,
    steps: Object.fromEntries(
      definition.steps.map((step) => [
        step.id,
        { status: step.needs.length ? 'blocked' : 'ready', attempt: 0 },
      ]),
    ),
  };
}

function refreshReadiness(plan: Plan, state: State): void {
  for (const step of plan.steps) {
    const entry = state.steps[step.id]!;
    if (entry.status === 'blocked' || entry.status === 'ready') {
      entry.status = step.needs.every((id) => state.steps[id]?.status === 'done')
        ? 'ready'
        : 'blocked';
    }
  }
}

/** Deterministic transition over workflow-owned state. The host owns authorization and I/O. */
export function transition(plan: Plan, state: State, command: Command): State {
  const step = plan.steps.find((candidate) => candidate.id === command.id);
  const entry = step && state.steps[step.id];
  if (!step || !entry) throw new Error('Unknown workflow step');
  if (command.revision !== state.revision) throw new Error('Stale workflow revision');

  const next: State = {
    revision: state.revision,
    steps: Object.fromEntries(Object.entries(state.steps).map(([id, value]) => [id, { ...value }])),
  };

  switch (command.type) {
    case 'start':
    case 'retry': {
      if (command.type === 'retry' && step.kind === 'effect') {
        throw new Error('Effect retry requires external reconciliation');
      }
      const expected = command.type === 'start' ? 'ready' : 'failed';
      if (entry.status !== expected) throw new Error(`Cannot ${command.type} ${entry.status} step`);
      if (!Number.isSafeInteger(entry.attempt + 1)) throw new Error('Step attempt limit reached');
      next.steps[step.id] = { status: 'running', attempt: entry.attempt + 1 };
      break;
    }
    case 'complete':
    case 'fail': {
      if (entry.status !== 'running' || entry.attempt !== command.attempt) {
        throw new Error('Stale or inactive step attempt');
      }
      if (typeof command.value !== 'string' || command.value.length > maxValueLength) {
        throw new Error('Invalid step result');
      }
      next.steps[step.id] =
        command.type === 'complete'
          ? { status: 'done', attempt: entry.attempt, value: command.value }
          : { status: 'failed', attempt: entry.attempt, error: command.value };
      break;
    }
    case 'revise': {
      if (
        plan.steps.some(
          (candidate) =>
            candidate.kind === 'effect' &&
            ['running', 'done', 'failed'].includes(state.steps[candidate.id]!.status),
        )
      ) {
        throw new Error('Cannot revise after an effect has started');
      }
      if (!Number.isSafeInteger(state.revision + 1))
        throw new Error('Workflow revision limit reached');
      next.revision++;
      // Approvals bind to the revision. Reset their downstream branches along with the correction.
      const invalidated = new Set([
        step.id,
        ...plan.steps.filter((candidate) => candidate.kind === 'approval').map(({ id }) => id),
      ]);
      let previousSize: number;
      do {
        previousSize = invalidated.size;
        for (const candidate of plan.steps) {
          if (candidate.needs.some((id) => invalidated.has(id))) invalidated.add(candidate.id);
        }
      } while (invalidated.size !== previousSize);
      for (const id of invalidated) {
        // A running activity's result is stale even if its caller supplies the new revision.
        next.steps[id] = { status: 'blocked', attempt: state.steps[id]!.attempt };
      }
      break;
    }
    default:
      throw new Error('Unknown workflow command');
  }
  refreshReadiness(plan, next);
  return next;
}
