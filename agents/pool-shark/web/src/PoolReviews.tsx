import {
  PhotoChecks,
  PhotoEvidence,
  photoLabel,
  photoPriority,
  type PhotoCheck,
} from './PhotoChecks.tsx';
import { EstimateDraft } from './EstimateDraft.tsx';
import { useState } from 'react';
import type { DiscoveryResult, PoolCandidate, ReviewDecision } from '../../src/discovery.ts';

export type ReviewFilter = 'all' | 'pending' | ReviewDecision;
const filters = {
  all: 'All',
  pending: 'To review',
  confirmed: 'Shortlist',
  dismissed: 'Ruled out',
} as const;
const labels = { confirmed: 'On shortlist', dismissed: 'Ruled out' } as const;

export function matchesReview(filter: ReviewFilter, decision?: ReviewDecision) {
  return filter === 'all' || (filter === 'pending' ? !decision : decision === filter);
}

// County situs records sometimes use NA in place of a house number.
function hasMissingStreetNumber(address: string) {
  return /^N\/?A(?:\s|,|$)/i.test(address.trimStart());
}

type Props = {
  jobId: string;
  result: DiscoveryResult;
  reviews: Record<string, ReviewDecision>;
  visionEnabled?: boolean;
  initialChecks?: Record<string, PhotoCheck>;
  failedVision?: string[];
  pricingState?: string;
  filter: ReviewFilter;
  selected: string | null;
  onFilter: (value: ReviewFilter) => void;
  onSelect: (candidate: PoolCandidate) => void;
  onEdit: () => void;
  onReviewed: (id: string, decision: ReviewDecision | null) => void;
};

function CandidatePhoto({
  jobId,
  result,
  candidate,
  decision,
  busy,
  save,
}: {
  jobId: string;
  result: DiscoveryResult;
  candidate: PoolCandidate;
  decision?: ReviewDecision;
  busy: boolean;
  save: (decision: ReviewDecision | null) => void;
}) {
  const [photo, setPhoto] = useState<'loading' | 'ready' | 'failed'>('loading');
  const ready = photo === 'ready' && !busy;
  return (
    <section className="candidate-detail" aria-label="Review property">
      <h2 tabIndex={-1}>{candidate.address}</h2>
      <div className="candidate-evidence">
        <img
          src={
            import.meta.env.BASE_URL +
            'api/discovery/' +
            encodeURIComponent(jobId) +
            '/evidence/' +
            encodeURIComponent(candidate.id)
          }
          alt="Aerial photo centered on the possible pool"
          width={96}
          height={96}
          onLoad={() => setPhoto('ready')}
          onError={() => setPhoto('failed')}
        />
        <p>
          {result.imagerySource}
          {result.imageryYear ? ' (' + result.imageryYear + ')' : ''}. Estimated water surface:{' '}
          {Math.round(candidate.areaSqM * 10.7639)} sq ft. Address from {result.addressSource}.
        </p>
      </div>
      {hasMissingStreetNumber(candidate.address) && (
        <p className="address-note">
          The county record has no street number. Check the address before using it for a visit or
          mailing.
        </p>
      )}
      {photo === 'failed' && (
        <p role="alert">The aerial photo couldn’t load. Refresh to try again.</p>
      )}
      <div className="review-actions" role="group" aria-label="Property decision">
        <button
          type="button"
          data-decision="confirmed"
          disabled={!ready || decision === 'confirmed'}
          onClick={() => save('confirmed')}
        >
          Confirm pool
        </button>
        <button
          type="button"
          data-decision="dismissed"
          disabled={!ready || decision === 'dismissed'}
          onClick={() => save('dismissed')}
        >
          Rule out
        </button>
        {decision && (
          <button type="button" disabled={!ready} onClick={() => save(null)}>
            Undo decision
          </button>
        )}
      </div>
    </section>
  );
}

export function PoolReviews({
  jobId,
  result,
  reviews,
  visionEnabled,
  initialChecks,
  failedVision,
  pricingState,
  filter,
  selected,
  onFilter,
  onSelect,
  onEdit,
  onReviewed,
}: Props) {
  const [checks, setChecks] = useState<Record<string, PhotoCheck>>(initialChecks ?? {});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const counts = { all: result.candidates.length, pending: 0, confirmed: 0, dismissed: 0 };
  for (const candidate of result.candidates) counts[reviews[candidate.id] ?? 'pending']++;
  const visible = result.candidates
    .filter((candidate) => matchesReview(filter, reviews[candidate.id]))
    .sort((a, b) => photoPriority(checks[a.id]) - photoPriority(checks[b.id]));
  const active = visible.find((candidate) => candidate.id === selected);
  async function save(decision: ReviewDecision | null) {
    if (!active || busy) return;
    const { id, address } = active;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const response = await fetch(
        import.meta.env.BASE_URL +
          'api/discovery/' +
          encodeURIComponent(jobId) +
          '/reviews/' +
          encodeURIComponent(id),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageryDigest: result.imageryDigest, decision }),
          signal: AbortSignal.timeout(12000),
        },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save the decision.');
      if (
        data.candidateId !== id ||
        data.imageryDigest !== result.imageryDigest ||
        data.decision !== decision
      )
        throw new Error('Could not verify the saved decision.');
      onReviewed(id, decision);
      const action =
        decision === 'confirmed'
          ? 'Added to your shortlist'
          : decision === 'dismissed'
            ? 'Ruled out'
            : 'Returned to review';
      setNotice(action + ': ' + address + '.');
    } catch (e) {
      setError(
        (e instanceof Error ? e.message : 'Could not verify the decision.') +
          ' Refresh to check the saved review.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="results">
      <div className="intro">
        <h1>
          {counts.all} potential {counts.all === 1 ? 'pool' : 'pools'}
        </h1>
        <p>
          {result.parcelsChecked} property records checked.{' '}
          {counts.all
            ? 'Choose a property and inspect its aerial photo.'
            : 'Try a different block or widen the search area.'}
        </p>
      </div>
      <details className="search-sources">
        <summary>Sources for this search</summary>
        {result.eligibleParcels !== undefined && (
          <p>
            {result.eligibleParcels} of {result.parcelsChecked} parcel records had a street address
            and a matching single-family classification. Only those properties could appear in the
            results.
          </p>
        )}
        <p>{result.addressSource}</p>
        <p>{result.imagerySource}</p>
        {result.catalogItemId && (
          <a
            className="shortlist-download"
            href={'https://www.arcgis.com/home/item.html?id=' + result.catalogItemId}
            target="_blank"
            rel="noreferrer"
          >
            View parcel data and terms
          </a>
        )}
      </details>
      {result.truncated && (
        <p>
          Showing the strongest {counts.all} of {result.detected} possible matches.
        </p>
      )}
      <button type="button" className="outline return-view" disabled={busy} onClick={onEdit}>
        Edit search area
      </button>
      {counts.all > 0 && (
        <>
          {visionEnabled && (
            <PhotoChecks
              jobId={jobId}
              digest={result.imageryDigest}
              candidates={result.candidates}
              checks={checks}
              initialFailures={failedVision ?? []}
              onCheck={(id, check) => setChecks((prev) => ({ ...prev, [id]: check }))}
            />
          )}
          <p className="review-summary">
            {counts.pending} left to review · {counts.confirmed} on your shortlist
          </p>
          <div className="review-filter" role="group" aria-label="Filter properties">
            {(Object.keys(filters) as ReviewFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => onFilter(key)}
              >
                {filters[key]} ({counts[key]})
              </button>
            ))}
          </div>
          {filter === 'confirmed' && counts.confirmed > 0 && (
            <a
              className="shortlist-download"
              download
              href={
                import.meta.env.BASE_URL +
                'api/discovery/' +
                encodeURIComponent(jobId) +
                '/shortlist.csv'
              }
            >
              Download shortlist (CSV)
            </a>
          )}
          {active && (
            <CandidatePhoto
              key={active.id}
              jobId={jobId}
              candidate={active}
              result={result}
              decision={reviews[active.id]}
              busy={busy}
              save={save}
            />
          )}
          {active && checks[active.id] && (
            <PhotoEvidence
              check={checks[active.id]}
              base={
                import.meta.env.BASE_URL +
                'api/discovery/' +
                encodeURIComponent(jobId) +
                '/evidence/' +
                encodeURIComponent(active.id)
              }
            />
          )}
          {active && reviews[active.id] === 'confirmed' && (
            <EstimateDraft
              kind="cleaning"
              jobId={jobId}
              imageryDigest={result.imageryDigest}
              subjectId={active.id}
              address={active.address}
              state={pricingState ?? ''}
            />
          )}
          <div role="status" aria-live="polite">
            {busy ? 'Saving decision…' : notice}
          </div>
          {error && <p role="alert">{error}</p>}
          {visible.length === 0 && (
            <p>
              {filter === 'confirmed'
                ? 'Confirm a pool in its aerial photo to add it here.'
                : filter === 'pending'
                  ? 'Every property has a decision.'
                  : 'Properties you rule out will appear here.'}
            </p>
          )}
          <ul aria-label="Properties on the map">
            {visible.map((candidate) => (
              <li key={candidate.id}>
                <button
                  type="button"
                  aria-pressed={selected === candidate.id}
                  onClick={() => onSelect(candidate)}
                >
                  <strong>{candidate.address}</strong>
                  {checks[candidate.id] && (
                    <small>{photoLabel[checks[candidate.id].verdict]}</small>
                  )}
                  <span className="review-state" data-decision={reviews[candidate.id]}>
                    {reviews[candidate.id] ? labels[reviews[candidate.id]] : 'To review'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
