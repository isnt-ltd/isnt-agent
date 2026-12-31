import { useId, useRef, useState } from 'react';
import { ComparisonViewer } from './ComparisonViewer.tsx';
import type { ComparisonRendererRegistry } from './ComparisonViewer.tsx';
import { FieldEditor } from './FieldEditor.tsx';
import type { FieldEditorRegistry } from './FieldEditor.tsx';
import { OperatorError } from './mock-client.ts';
import { formatValue, validateDecision } from './model.ts';
import type { FieldAction, FieldDecisionInput, OperatorClient, ReviewCase, ReviewFeedback, ReviewerAuthorization, SubmitReviewDecision, ValueValidatorRegistry } from './types.ts';

export function FeedbackReceipt({ feedback }: { feedback: ReviewFeedback }) {
  return <section className="io-receipt"><h2>Decision record</h2><p><strong>{feedback.outcome}</strong> by {feedback.actor.displayName} • {new Date(feedback.recordedAt).toLocaleString()}</p><p className="io-help">Feedback is scoped to this review. A rule or prompt change needs separate validation.</p><div className="io-receipt-fields">{feedback.fields.map(field => <section key={field.fieldId}><h3>{field.label} <span>{field.action}</span></h3><dl><div><dt>Previous value</dt><dd>{formatValue(field.before.current)}</dd></div><div><dt>Suggested value</dt><dd>{formatValue(field.before.suggested)}</dd></div><div><dt>Decided value</dt><dd>{formatValue(field.after)}</dd></div></dl>{field.reason && <p>Reason: {field.reason}</p>}{field.evidence.map(evidence => <p className="io-help" key={evidence.artifactId}>Evidence: {evidence.artifactId} • {evidence.provenance.version} • {evidence.provenance.digest}</p>)}</section>)}</div>{feedback.reason && <p>Review reason: {feedback.reason}</p>}<details><summary>Decision provenance</summary><dl className="io-provenance-list"><div><dt>Review revision</dt><dd>{feedback.reviewId} / {feedback.reviewRevision}</dd></div><div><dt>Actor</dt><dd>{feedback.actor.id} ({feedback.actor.source})</dd></div><div><dt>Model / proposer</dt><dd>{feedback.proposal.modelVersion}</dd></div><div><dt>Input fingerprint</dt><dd>{feedback.proposal.inputDigest}</dd></div><div><dt>Turn</dt><dd>{feedback.proposal.turnId}</dd></div><div><dt>Request ID</dt><dd>{feedback.requestId}</dd></div><div><dt>Feedback policy</dt><dd>{feedback.scope} / {feedback.ruleStatus}</dd></div></dl></details></section>;
}
export interface ReviewPanelProps {
  review: ReviewCase; client: OperatorClient; authorization: ReviewerAuthorization; feedback?: ReviewFeedback;
  onSaved(result: { review: ReviewCase; feedback: ReviewFeedback }): void; onReload(): void;
  fieldEditors?: FieldEditorRegistry; valueValidators?: ValueValidatorRegistry; comparisonRenderers?: ComparisonRendererRegistry;
}
export function ReviewPanel({ review, client, authorization, feedback, onSaved, onReload, fieldEditors, valueValidators, comparisonRenderers }: ReviewPanelProps) {
  const id = useId(); const alert = useRef<HTMLDivElement>(null);
  const [decisions, setDecisions] = useState<FieldDecisionInput[]>(() => review.fields.map(field => ({ fieldId: field.id, action: 'defer', correctedValue: structuredClone(field.suggested), evidenceIds: [] })));
  const [reason, setReason] = useState(''); const [errors, setErrors] = useState<Record<string, string>>({}); const [message, setMessage] = useState(''); const [processing, setProcessing] = useState(false);
  const [retryRequest, setRetryRequest] = useState<SubmitReviewDecision>(); const [focus, setFocus] = useState<{ artifactId: string; regionId?: string; token: number }>();
  const locked = !authorization.canReview || processing || Boolean(retryRequest);
  const resolved = decisions.filter(decision => decision.action !== 'defer').length;
  const artifacts = review.comparisons.flatMap(comparison => [comparison.before, comparison.suggested]);
  function patch(fieldId: string, value: Partial<FieldDecisionInput>) { setDecisions(previous => previous.map(decision => decision.fieldId === fieldId ? { ...decision, ...value } : decision)); setErrors(previous => { const next = { ...previous }; delete next[fieldId]; return next; }); }
  async function submit(disposition: 'resolve' | 'escalate') {
    if (!authorization.canReview || processing) return;
    const request = retryRequest ?? { requestId: crypto.randomUUID(), reviewId: review.id, expectedRevision: review.revision, disposition, fields: structuredClone(disposition === 'escalate' ? decisions.map(decision => ({ ...decision, action: 'defer' as const, correctedValue: undefined })) : decisions), ...(reason.trim() ? { reason: reason.trim() } : {}) };
    const nextErrors = validateDecision(review, request, valueValidators);
    if (Object.keys(nextErrors).length) { setErrors(nextErrors); setMessage('Resolve the highlighted fields, or escalate without applying changes.'); requestAnimationFrame(() => alert.current?.focus()); return; }
    setProcessing(true); setMessage(''); setErrors({}); setRetryRequest(request);
    try { const result = await client.recordDecision(request); setRetryRequest(undefined); onSaved(result); }
    catch (error) {
      if (error instanceof OperatorError) { setRetryRequest(undefined); setErrors(error.fields ?? {}); setMessage(error.message); }
      else setMessage('The decision outcome is unconfirmed. Retry recording uses the same request ID and values.');
      requestAnimationFrame(() => alert.current?.focus());
    } finally { setProcessing(false); }
  }
  if (review.status === 'completed' && feedback) return <div className="io-review-layout"><FeedbackReceipt feedback={feedback} /><aside className="io-evidence-pane"><ComparisonViewer comparisons={review.comparisons} registry={comparisonRenderers} /></aside></div>;
  return <div className="io-review-layout"><div className="io-review-fields"><div className={`io-authority ${authorization.canReview ? '' : 'is-observer'}`}><strong>{authorization.canReview ? (authorization.source === 'synthetic' ? 'Reviewer permission: synthetic sandbox' : 'Reviewer permission supplied by the host') : 'Read-only review access'}</strong><p>{authorization.reason} Tool service access is a separate permission.</p></div>
    {feedback?.outcome === 'escalated' && <div className="io-banner"><strong>Previously escalated</strong><p>{feedback.reason || 'The prior reviewer left this proposal unresolved.'}</p></div>}
    {message && <div className="io-alert" role="alert" tabIndex={-1} ref={alert}><p>{message}</p>{errors.form && <p>{errors.form}</p>}<button type="button" onClick={onReload}>Reload review</button></div>}
    <div className="io-fields-heading"><h2>Suggested values</h2><span>{resolved} of {review.fields.length} decided</span></div><p className="io-help">Accept the suggestion, correct its value, reject it to keep the previous value, or leave it unresolved for escalation.</p>
    {review.fields.map(field => {
      const decision = decisions.find(item => item.fieldId === field.id)!; const error = errors[field.id]; const fieldId = `${id}-${encodeURIComponent(field.id)}`;
      return <section className="io-review-field" key={field.id} aria-labelledby={`${fieldId}-title`}><header><h3 id={`${fieldId}-title`}>{field.label}</h3><span>{field.kind === 'lookup' ? 'Catalog record' : field.kind}</span></header><div className="io-field-values"><div><span>Previous value</span><p>{formatValue(field.current)}</p></div><div><span>Suggestion</span><p>{formatValue(field.suggested)}</p></div></div><p className="io-field-rationale">{field.rationale}</p>
        <div className="io-evidence-links">{field.evidence.map((reference, index) => <button type="button" key={`${reference.artifactId}-${index}`} onClick={() => setFocus({ artifactId: reference.artifactId, regionId: reference.regionId, token: Date.now() })}>Show {field.label.toLowerCase()} evidence{reference.quote ? <span>“{reference.quote}”</span> : null}</button>)}</div>
        <fieldset disabled={locked} aria-describedby={error ? `${fieldId}-error` : undefined}><legend>Decision for {field.label}</legend><div className="io-field-actions">{([['accept', 'Accept suggestion'], ['correct', 'Correct value'], ['reject', 'Reject suggestion'], ['defer', 'Unresolved']] as [FieldAction, string][]).map(([action, label]) => <label key={action}><input type="radio" name={`${fieldId}-decision`} value={action} checked={decision.action === action} onChange={() => patch(field.id, { action })} />{label}</label>)}</div></fieldset>
        {decision.action === 'correct' && <FieldEditor field={field} value={decision.correctedValue ?? field.suggested} onChange={correctedValue => patch(field.id, { correctedValue })} client={client} disabled={locked} error={error} errorId={`${fieldId}-error`} registry={fieldEditors} />}
        {error && <p id={`${fieldId}-error`} className="io-field-error">{error}</p>}
        <details className="io-field-feedback"><summary>Reason and evidence (optional)</summary><label htmlFor={`${fieldId}-reason`}>Reason for {field.label}</label><textarea id={`${fieldId}-reason`} value={decision.reason ?? ''} maxLength={2000} rows={2} disabled={locked} onChange={event => patch(field.id, { reason: event.target.value })} /><fieldset disabled={locked}><legend>Attach evidence for {field.label}</legend>{artifacts.map(artifact => <label className="io-evidence-check" key={artifact.id}><input type="checkbox" checked={decision.evidenceIds.includes(artifact.id)} disabled={!artifact.available || locked} onChange={event => patch(field.id, { evidenceIds: event.target.checked ? [...decision.evidenceIds, artifact.id] : decision.evidenceIds.filter(id => id !== artifact.id) })} />{artifact.id} ({artifact.revision}){!artifact.available && ' — unavailable'}</label>)}</fieldset></details>
      </section>;
    })}
    <div className="io-review-note"><label htmlFor={`${id}-review-reason`}>Review reason (optional)</label><textarea id={`${id}-review-reason`} value={reason} maxLength={2000} rows={3} disabled={locked} onChange={event => setReason(event.target.value)} /><p className="io-help">Reasons and selected evidence are recorded with this proposal version and the host-verified reviewer identity.</p></div>
    <div className="io-review-submit"><span role="status">{processing ? 'Recording decision…' : retryRequest ? 'Unconfirmed decision ready to retry' : `${resolved}/${review.fields.length} fields decided`}</span><div><button type="button" className="io-secondary" disabled={!authorization.canReview || processing || Boolean(retryRequest)} onClick={() => void submit('escalate')}>Escalate without applying</button><button type="button" className="io-primary" disabled={!authorization.canReview || processing} onClick={() => void submit('resolve')}>{retryRequest ? 'Retry recording' : 'Record decision'}</button></div></div>
  </div><aside className="io-evidence-pane"><ComparisonViewer comparisons={review.comparisons} focus={focus} registry={comparisonRenderers} /></aside></div>;
}
