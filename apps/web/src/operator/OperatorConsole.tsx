import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Evaluations, Feedback, Overview, ReviewQueue, Services } from './Panels.tsx';
import type { OperatorPage } from './Panels.tsx';
import { ReviewPanel } from './ReviewPanel.tsx';
import type { ComparisonRendererRegistry } from './ComparisonViewer.tsx';
import type { FieldEditorRegistry } from './FieldEditor.tsx';
import type { OperatorClient, OperatorSnapshot, ReviewCase, ReviewFeedback, ValueValidatorRegistry } from './types.ts';

export interface OperatorConsoleProps {
  client: OperatorClient; headerActions?: ReactNode;
  fieldEditors?: FieldEditorRegistry; valueValidators?: ValueValidatorRegistry; comparisonRenderers?: ComparisonRendererRegistry;
}
export function OperatorConsole({ client, headerActions, fieldEditors, valueValidators, comparisonRenderers }: OperatorConsoleProps) {
  const [snapshot, setSnapshot] = useState<OperatorSnapshot>(); const [error, setError] = useState(''); const [loading, setLoading] = useState(true);
  const [page, setPage] = useState<OperatorPage>('overview'); const [selected, setSelected] = useState<string>(); const [notice, setNotice] = useState(''); const id = useId(); const main = useRef<HTMLElement>(null);
  useEffect(() => { const abort = new AbortController(); setLoading(true); void client.getSnapshot(abort.signal).then(value => { if (!abort.signal.aborted) { setSnapshot(value); setError(''); } }).catch(error => { if (!abort.signal.aborted) setError(error instanceof Error ? error.message : 'Operator data could not load.'); }).finally(() => { if (!abort.signal.aborted) setLoading(false); }); return () => abort.abort(); }, [client]);
  async function reload() { setLoading(true); setError(''); try { setSnapshot(await client.getSnapshot()); } catch (error) { setError(error instanceof Error ? error.message : 'Operator data could not load.'); } finally { setLoading(false); } }
  function navigate(next: OperatorPage) { setPage(next); setSelected(undefined); requestAnimationFrame(() => main.current?.focus()); }
  function openReview(reviewId: string) { setPage('queue'); setSelected(reviewId); requestAnimationFrame(() => main.current?.focus()); }
  function saved(result: { review: ReviewCase; feedback: ReviewFeedback }) {
    setSnapshot(previous => previous ? { ...previous, reviews: previous.reviews.map(review => review.id === result.review.id ? result.review : review), feedback: previous.feedback.some(feedback => feedback.id === result.feedback.id) ? previous.feedback : [...previous.feedback, result.feedback] } : previous);
    setNotice(`Recorded ${result.feedback.outcome} decision for ${result.review.id}. Feedback is scoped to this review.`);
    requestAnimationFrame(() => main.current?.focus());
  }
  const review = snapshot?.reviews.find(review => review.id === selected); const feedback = snapshot?.feedback.filter(feedback => feedback.reviewId === selected).at(-1); const queueSize = snapshot?.reviews.filter(review => review.status !== 'completed').length ?? 0;
  return <div className="io-operator"><a className="io-skip" href={`#${id}-main`}>Skip to operator content</a><header className="io-topbar"><div className="io-brand"><span aria-hidden="true">i.</span><div><strong>Isn’t Agent</strong><span>Operator workspace</span></div></div><div className="io-identity"><span>{snapshot?.authorization.displayName ?? 'Loading reviewer context'}</span>{headerActions}</div></header><nav className="io-navigation" aria-label="Operator navigation">{([['overview', 'Overview'], ['queue', `Review queue (${queueSize})`], ['services', 'Services'], ['feedback', 'Feedback'], ['evaluations', 'Evaluations']] as [OperatorPage, string][]).map(([value, label]) => <button key={value} aria-current={page === value ? 'page' : undefined} onClick={() => navigate(value)}>{label}</button>)}<a href="/">Chat workspace</a></nav>
    <main id={`${id}-main`} ref={main} tabIndex={-1} className="io-main">{notice && <div className="io-notice" role="status"><span>{notice}</span><button aria-label="Dismiss decision notice" onClick={() => setNotice('')}>Dismiss</button></div>}{error && <div className="io-alert" role="alert"><p>{error}</p><button onClick={() => void reload()}>Retry loading</button></div>}{loading && !snapshot && <p role="status">Loading operator workspace…</p>}{snapshot && <>{snapshot.authorization.source === 'synthetic' && <p className="io-sandbox-note">Generated fixtures only. Demo decisions are saved in this browser. The simulated role grants no access to real reviews or services.</p>}
      {review ? <><div className="io-review-heading"><button className="io-back" onClick={() => setSelected(undefined)}>Back to review queue</button><div><span>{review.id} · {review.workflow} · revision {review.revision}</span><h1>{review.title}</h1><p>{review.summary}</p></div></div><ReviewPanel key={`${review.id}-${review.revision}`} review={review} client={client} authorization={snapshot.authorization} feedback={feedback} onSaved={saved} onReload={() => void reload()} fieldEditors={fieldEditors} valueValidators={valueValidators} comparisonRenderers={comparisonRenderers} /></>
        : page === 'overview' ? <Overview snapshot={snapshot} navigate={navigate} openReview={openReview} />
        : page === 'queue' ? <ReviewQueue reviews={snapshot.reviews} openReview={openReview} />
        : page === 'services' ? <Services snapshot={snapshot} client={client} />
        : page === 'feedback' ? <Feedback snapshot={snapshot} /> : <Evaluations runs={snapshot.evaluations} />}
    </>}</main><footer className="io-footer">Operator decisions and evaluations · separate from infrastructure telemetry</footer></div>;
}
