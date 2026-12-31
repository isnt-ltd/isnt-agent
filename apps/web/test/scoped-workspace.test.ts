import assert from 'node:assert/strict';
import test from 'node:test';
import { ScopedWorkspace, type ScopedSubmission } from '@isnt/web/scoped';
import {
  applicationSubmission,
  configuredTaskTitle,
  regionExample,
  submissionOptions,
} from '../src/shared-run/submissions.ts';

const pin = { id: 'region-check@1', digest: 'a'.repeat(64) };
test('public scoped workspace and stylesheet resolve without mounting the page', () => {
  assert.equal(typeof ScopedWorkspace, 'function');
  assert.match(import.meta.resolve('@isnt/web/scoped.css'), /shared-run\.css$/);
  assert.deepEqual(regionExample(undefined), {});
  assert.deepEqual(regionExample(''), {});
  for (const value of [
    'null',
    'invalid',
    JSON.stringify({ ...pin, id: 'other@1' }),
    JSON.stringify({ ...pin, digest: 'no' }),
    JSON.stringify({ ...pin, extra: true }),
  ])
    assert.throws(() => regionExample(value));
  const options = regionExample(JSON.stringify(pin));
  assert.equal(options.builtins, false);
  const region = options.submissions![0];
  assert.deepEqual(applicationSubmission(region, 'North'), {
    workflow: 'document-report',
    input: { module: pin, sourceId: 'region', text: 'North' },
  });
  for (const text of [' ', 'x'.repeat(33), 'bad\u0000text'])
    assert.throws(() => applicationSubmission(region, text));
  assert.throws(() => submissionOptions([region, region]));
  assert.throws(() => submissionOptions([{ ...region, maxLength: 4097 }]));
  assert.throws(() => submissionOptions([{ ...region, title: ' ' }]));
  assert.throws(() => submissionOptions([{ ...region, title: 'x'.repeat(81) }]));
  assert.throws(() => submissionOptions([{ ...region, description: ' ' }]));
  assert.throws(() => submissionOptions([{ ...region, description: 'x'.repeat(401) }]));
  assert.throws(() =>
    submissionOptions(Array.from({ length: 17 }, (_, i) => ({ ...region, label: String(i) }))),
  );
});
test('the fixed pin and request envelope stay separate from builder input', () => {
  const capability = { id: 'update@1', digest: 'b'.repeat(64) };
  const form: ScopedSubmission = {
    workflow: 'reviewed-capability',
    capability,
    label: 'Update',
    buildInput: (text) => ({
      resource: { id: 'asset' },
      args: { note: text },
      capability: pin,
      requestId: 'ignored',
      extra: true,
    }),
  };
  assert.deepEqual(applicationSubmission(form, 'North'), {
    workflow: form.workflow,
    input: { capability, resource: { id: 'asset' }, args: { note: 'North' } },
  });
});

test('persisted task names use only unambiguous titles for exact known application pins', () => {
  const [report] = regionExample(JSON.stringify(pin)).submissions!;
  const capability = { id: 'update@1', digest: 'b'.repeat(64) };
  const effect: ScopedSubmission = {
    label: 'Update',
    title: 'Update the inventory note',
    description: 'Enter the new note for the asset.',
    workflow: 'reviewed-capability',
    capability,
    buildInput: (note) => ({ resource: { id: 'asset' }, args: { note } }),
  };
  const forms = [report, effect];
  const reportRun = { definition: 'document-report@1', module: pin };
  assert.equal(configuredTaskTitle(forms, reportRun), 'Check the recorded region');
  assert.equal(
    configuredTaskTitle(forms, { ...reportRun, module: { ...pin, digest: 'b'.repeat(64) } }),
    undefined,
  );
  assert.equal(
    configuredTaskTitle(forms, { ...reportRun, module: { ...pin, id: 'region-check@2' } }),
    undefined,
  );
  assert.equal(
    configuredTaskTitle(
      [...forms, { ...report, label: 'Another region', title: 'Another check' }],
      reportRun,
    ),
    undefined,
  );
  assert.equal(configuredTaskTitle([{ ...report, title: undefined }], reportRun), undefined);
  const review = {
    kind: 'capability-review' as const,
    tenantId: 'example',
    operationId: 'operation',
    proposalRevision: 1,
    proposalDigest: 'c'.repeat(64),
    destinationBindingDigest: 'd'.repeat(64),
    capability,
    resource: { id: 'asset' },
    args: { note: 'synthetic' },
  };
  const reviewedRun = { definition: 'reviewed-capability@1', review };
  assert.equal(configuredTaskTitle(forms, reviewedRun), effect.title);
  assert.equal(
    configuredTaskTitle(forms, {
      ...reviewedRun,
      review: { ...review, capability: { ...capability, digest: 'e'.repeat(64) } },
    }),
    undefined,
  );
  assert.equal(configuredTaskTitle(forms, { definition: 'reviewed-capability@1' }), undefined);
  assert.equal(
    configuredTaskTitle(forms, {
      definition: 'reviewed-capability@1',
      outcome: {
        kind: 'effect-receipt',
        receipt: {
          kind: 'capability-receipt',
          operationId: 'operation',
          tenantId: 'example',
          proposalDigest: review.proposalDigest,
          capability,
          evidence: { note: 'synthetic' },
        },
      },
    }),
    effect.title,
  );
});
