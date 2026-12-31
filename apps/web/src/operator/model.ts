import type { FieldDecisionInput, FieldValue, FeedbackMetrics, OperatorSnapshot, ReviewCase, ReviewFeedback, ReviewField, SubmitReviewDecision, ValueValidatorRegistry } from './types.ts';

export function formatValue(value: FieldValue): string {
  switch (value.kind) {
    case 'text': case 'date': case 'enum': return value.value || 'Not set';
    case 'number': return `${new Intl.NumberFormat('en', { maximumFractionDigits: 6 }).format(value.value)}${value.unit ? ` ${value.unit}` : ''}`;
    case 'boolean': return value.value ? 'Yes' : 'No';
    case 'lookup': return value.value ? `${value.value.label} (${value.value.id})` : 'Not selected';
    case 'custom': return JSON.stringify(value.value);
  }
}
export function sameValue(a: FieldValue, b: FieldValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'lookup' && b.kind === 'lookup') return a.value?.id === b.value?.id && a.value?.provenance.version === b.value?.provenance.version;
  return JSON.stringify(a) === JSON.stringify(b);
}
export function validateValue(field: ReviewField, value: FieldValue | undefined, validators?: ValueValidatorRegistry): string | undefined {
  if (!value || value.kind !== field.kind) return 'Choose a value of the expected type.';
  if (value.kind === 'custom') return validators?.[value.schemaId] ? validators[value.schemaId](value.value) : 'This field needs a registered editor and validator. Escalate it to the host.';
  if (value.kind === 'text' && ((field.required && !value.value.trim()) || value.value.length > 2000)) return 'Enter 1–2000 characters.';
  if (value.kind === 'number' && (!Number.isFinite(value.value) || (field.min !== undefined && value.value < field.min) || (field.max !== undefined && value.value > field.max))) return `Enter a valid number${field.min !== undefined ? ` from ${field.min}` : ''}${field.max !== undefined ? ` to ${field.max}` : ''}.`;
  if (value.kind === 'number' && field.step && Math.abs((value.value - (field.min ?? 0)) / field.step - Math.round((value.value - (field.min ?? 0)) / field.step)) > 1e-8) return `Use increments of ${field.step}.`;
  if (value.kind === 'date') {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value.value) ? new Date(`${value.value}T00:00:00.000Z`) : undefined;
    if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.value) return 'Enter a real calendar date.';
  }
  if (value.kind === 'enum' && !field.choices?.some(choice => choice.value === value.value)) return 'Select one of the available choices.';
  if (value.kind === 'lookup' && (!value.value || value.value.serviceId !== field.lookupServiceId)) return 'Select a record from the configured lookup service.';
  return undefined;
}
export function fieldError(review: ReviewCase, field: ReviewField, decision: FieldDecisionInput | undefined, validators?: ValueValidatorRegistry): string | undefined {
  if (decision && !['accept', 'correct', 'reject', 'defer'].includes(decision.action)) return 'Choose a supported field decision.';
  if (!decision || decision.action === 'defer') return 'Choose a decision, or escalate the review.';
  if (field.kind === 'custom' && field.suggested.kind === 'custom' && !validators?.[field.suggested.schemaId]) return 'This value type needs a host editor and validator. Escalate the review.';
  if (decision.reason && decision.reason.length > 2000) return 'Keep the reason under 2000 characters.';
  const artifacts = review.comparisons.flatMap(comparison => [comparison.before, comparison.suggested]);
  if (decision.evidenceIds.some(id => !artifacts.some(artifact => artifact.id === id))) return 'The selected evidence is no longer in this review.';
  if (decision.action !== 'reject' && field.evidenceRequired && !field.evidence.some(reference => artifacts.some(artifact => artifact.id === reference.artifactId && artifact.available))) return 'Required source evidence is unavailable. Reject or escalate this field.';
  if (decision.action === 'accept') {
    const error = validateValue(field, field.suggested, validators);
    if (error) return `The suggestion is invalid: ${error}`;
  }
  if (decision.action === 'correct') {
    const error = validateValue(field, decision.correctedValue, validators);
    if (error) return error;
    if (sameValue(decision.correctedValue!, field.suggested)) return 'This matches the suggestion. Choose Accept suggestion or change the value.';
  }
  return undefined;
}
export function validateDecision(review: ReviewCase, request: SubmitReviewDecision, validators?: ValueValidatorRegistry): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!['resolve', 'escalate'].includes(request.disposition)) errors.form = 'Choose a supported review disposition.';
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(request.requestId)) errors.form = 'A bounded idempotency request ID is required.';
  if (request.reviewId !== review.id || request.expectedRevision !== review.revision) errors.form = 'This review changed. Reload it before recording a decision.';
  if (review.status === 'completed') errors.form = 'A decision has already been recorded for this review.';
  if (request.reason && request.reason.length > 2000) errors.form = 'Keep the review reason under 2000 characters.';
  if (request.fields.length !== review.fields.length || new Set(request.fields.map(field => field.fieldId)).size !== review.fields.length) errors.form = 'Each field must appear exactly once.';
  for (const field of review.fields) {
    const decision = request.fields.find(item => item.fieldId === field.id);
    const artifactIds = new Set(review.comparisons.flatMap(comparison => [comparison.before.id, comparison.suggested.id]));
    if (decision?.evidenceIds.some(id => !artifactIds.has(id))) errors[field.id] = 'The selected evidence is no longer in this review.';
    if (decision?.reason && decision.reason.length > 2000) errors[field.id] = 'Keep the reason under 2000 characters.';
    if (request.disposition === 'escalate' && decision?.action === 'defer') continue;
    const error = fieldError(review, field, decision, validators);
    if (error) errors[field.id] = error;
  }
  if (request.fields.some(item => !review.fields.some(field => field.id === item.fieldId))) errors.form = 'The decision includes an unknown field.';
  return errors;
}
export function metrics(snapshot: OperatorSnapshot): FeedbackMetrics {
  const completed = snapshot.feedback.filter(feedback => feedback.outcome !== 'escalated');
  const fields = completed.flatMap(feedback => feedback.fields);
  const acceptedFields = fields.filter(field => field.action === 'accept').length;
  const correctedFields = fields.filter(field => field.action === 'correct').length;
  const rejectedFields = fields.filter(field => field.action === 'reject').length;
  const adjudicatedFields = acceptedFields + correctedFields;
  const assertions = snapshot.evaluations[0]?.assertions ?? [];
  const evaluationEligible = assertions.filter(assertion => assertion.status !== 'skipped').length;
  const evaluationPassed = assertions.filter(assertion => assertion.status === 'pass').length;
  return {
    queueSize: snapshot.reviews.filter(review => review.status !== 'completed').length,
    escalated: snapshot.reviews.filter(review => review.status === 'escalated').length,
    completedReviews: new Set(completed.map(feedback => feedback.reviewId)).size,
    correctedFields, acceptedFields, rejectedFields, adjudicatedFields,
    agreement: adjudicatedFields ? acceptedFields / adjudicatedFields : null,
    evaluationPassed, evaluationEligible, evaluationSkipped: assertions.length - evaluationEligible,
    evaluationAccuracy: evaluationEligible ? evaluationPassed / evaluationEligible : null,
  };
}
export function outcome(fields: ReviewFeedback['fields'], escalated: boolean): ReviewFeedback['outcome'] {
  if (escalated) return 'escalated';
  if (fields.every(field => field.action === 'accept')) return 'accepted';
  if (fields.every(field => field.action === 'reject')) return 'rejected';
  if (fields.some(field => field.action === 'correct')) return 'corrected';
  return 'mixed';
}
