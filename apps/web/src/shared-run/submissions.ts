import type {
  EvidenceRef,
  ReportModuleReference,
  ReportSubmit,
  ReviewedCapabilitySubmit,
  ScopedRunSnapshot,
} from '@isnt/contracts/shared-run';

type Field = {
  label: string;
  maxLength?: number;
  /** Optional application-owned display name and instructions. Never sent to the API. */
  title?: string;
  description?: string;
};
export type ScopedSubmission = Field &
  (
    | {
        workflow: 'document-report';
        module: ReportModuleReference;
        sourceId: string;
        evidence?: EvidenceRef[];
      }
    | {
        workflow: 'reviewed-capability';
        capability: ReviewedCapabilitySubmit['input']['capability'];
        buildInput(text: string): Omit<ReviewedCapabilitySubmit['input'], 'capability'>;
      }
  );

export interface ScopedWorkspaceProps {
  /** Visibility only. Enforce allowed workflows in the host service. */
  builtins?: boolean;
  submissions?: readonly ScopedSubmission[];
}

function optionalDisplayText(value: string | undefined, maxLength: number) {
  return (
    value === undefined ||
    (typeof value === 'string' && Boolean(value.trim()) && value.length <= maxLength)
  );
}

export function submissionOptions(forms: readonly ScopedSubmission[]) {
  const labels = new Set<string>();
  if (!Array.isArray(forms) || forms.length > 16) throw Error('invalid_submission_options');
  return forms.map((form: ScopedSubmission) => {
    const pin = form.workflow === 'document-report' ? form.module : form.capability;
    const maxLength = form.maxLength ?? 4096;
    if (
      typeof form.label !== 'string' ||
      !form.label.trim() ||
      form.label.length > 80 ||
      labels.has(form.label) ||
      !optionalDisplayText(form.title, 80) ||
      !optionalDisplayText(form.description, 400) ||
      !Number.isInteger(maxLength) ||
      maxLength < 1 ||
      maxLength > 4096 ||
      typeof pin?.id !== 'string' ||
      pin.id.length > 80 ||
      !/^[a-z][a-z0-9_-]*@[1-9][0-9]*$(?![\s\S])/.test(pin.id) ||
      typeof pin.digest !== 'string' ||
      !/^[a-f0-9]{64}$(?![\s\S])/.test(pin.digest) ||
      (form.workflow === 'document-report'
        ? typeof form.sourceId !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$(?![\s\S])/.test(form.sourceId)
        : form.workflow !== 'reviewed-capability' || typeof form.buildInput !== 'function')
    )
      throw Error('invalid_submission_option');
    labels.add(form.label);
    return { form, maxLength, key: JSON.stringify([form.label, pin.id, pin.digest]) };
  });
}

export function configuredTaskTitle(
  forms: readonly ScopedSubmission[],
  run: Pick<ScopedRunSnapshot, 'definition' | 'module' | 'review' | 'outcome'>,
) {
  const capability =
    run.review?.kind === 'capability-review'
      ? run.review.capability
      : run.outcome?.kind === 'effect-receipt' && run.outcome.receipt.kind === 'capability-receipt'
        ? run.outcome.receipt.capability
        : undefined;
  const matching = forms.filter((form) => {
    const pin = form.workflow === 'document-report' ? form.module : form.capability;
    const recorded =
      form.workflow === 'document-report' && run.definition === 'document-report@1'
        ? run.module
        : form.workflow === 'reviewed-capability' && run.definition === 'reviewed-capability@1'
          ? capability
          : undefined;
    return recorded?.id === pin.id && recorded.digest === pin.digest;
  });
  const title = matching[0]?.title;
  // Several forms can submit the same definition. A persisted run cannot identify which form was used.
  return title && matching.every((form) => form.title === title) ? title : undefined;
}

export function applicationSubmission(form: ScopedSubmission, text: string) {
  if (
    !text.trim() ||
    text.length > (form.maxLength ?? 4096) ||
    text.includes('\0') ||
    /[\uD800-\uDFFF]/u.test(text)
  )
    throw Error('invalid_submission_input');
  if (form.workflow === 'document-report') {
    const { id, digest } = form.module;
    const input: ReportSubmit['input'] = {
      module: { id, digest },
      sourceId: form.sourceId,
      text,
      ...(form.evidence && { evidence: form.evidence }),
    };
    return { workflow: form.workflow, input };
  }
  const { id, digest } = form.capability;
  const { resource, args, evidence, citations } = form.buildInput(text);
  const input: ReviewedCapabilitySubmit['input'] = {
    capability: { id, digest },
    resource,
    args,
    ...(evidence && { evidence }),
    ...(citations && { citations }),
  };
  return { workflow: form.workflow, input };
}

export function regionExample(raw: string | undefined): ScopedWorkspaceProps {
  if (raw === undefined || raw === '') return {};
  const module = JSON.parse(raw);
  if (module?.id !== 'region-check@1' || Object.keys(module).length !== 2)
    throw Error('invalid_region_example');
  const submissions: ScopedSubmission[] = [
    {
      workflow: 'document-report',
      module,
      sourceId: 'region',
      label: 'Region',
      title: 'Check the recorded region',
      description: 'Enter a region to see whether it matches the saved region.',
      maxLength: 32,
    },
  ];
  submissionOptions(submissions);
  return { builtins: false, submissions };
}
