import { useEffect, useRef, useState } from 'react';
import type { VisionReview } from '../../server/vision.ts';
import type { PoolCandidate } from '../../src/discovery.ts';

export type PhotoCheck = VisionReview & { views: ('wide' | 'older')[] };
export const photoLabel = {
  pool: 'Looks like a pool',
  uncertain: 'Needs a closer look',
  not_pool: 'Looks like something else',
};
export function photoPriority(check?: PhotoCheck) {
  return check?.verdict === 'pool' ? 0 : check?.verdict === 'not_pool' ? 2 : 1;
}
export function PhotoChecks({
  jobId,
  digest,
  candidates,
  checks,
  initialFailures,
  onCheck,
}: {
  jobId: string;
  digest: string;
  candidates: PoolCandidate[];
  checks: Record<string, PhotoCheck>;
  initialFailures: string[];
  onCheck: (id: string, check: PhotoCheck) => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [failed, setFailed] = useState<string[]>(initialFailures);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const pending = candidates.filter((c) => !checks[c.id] && !failed.includes(c.id));
  async function check() {
    if (busy) return;
    setBusy(true);
    setError('');
    const queue = [...pending];
    async function worker() {
      while (alive.current && queue.length) {
        const { id } = queue.shift()!;
        try {
          const res = await fetch(
            import.meta.env.BASE_URL +
              'api/discovery/' +
              encodeURIComponent(jobId) +
              '/vision/' +
              encodeURIComponent(id),
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ imageryDigest: digest }),
            },
          );
          const value = await res.json();
          if (!alive.current) return;
          if (!res.ok) {
            if (res.status === 503) setFailed((last) => [...last, id]);
            throw new Error(value.error ?? 'Photo review interrupted.');
          }
          onCheck(id, value);
        } catch (e) {
          queue.length = 0;
          if (alive.current) setError(e instanceof Error ? e.message : 'Photo review interrupted.');
        }
      }
    }
    await Promise.all([worker(), worker()]);
    if (alive.current) setBusy(false);
  }
  return (
    <section className="photo-checks">
      <h2>Which yards look worth a visit?</h2>
      <p>
        Pool Shark can inspect each aerial photo and ask for a wider view or an earlier flight when
        the shape is unclear.
      </p>
      <button type="button" className="outline" disabled={busy || !pending.length} onClick={check}>
        {busy
          ? 'Checking photos…'
          : pending.length
            ? 'Check ' + pending.length + ' photos with vision'
            : failed.length
              ? 'Remaining photos need manual review'
              : 'Photo checks complete'}
      </button>
      <p role="status">
        {Object.keys(checks).length} of {candidates.length} checked
        {failed.length ? ' · ' + failed.length + ' need manual review' : ''}. Likely pools appear
        first.
      </p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
export function PhotoEvidence({ check, base }: { check: PhotoCheck; base: string }) {
  return (
    <div className="photo-explanation">
      <h3>{photoLabel[check.verdict]}</h3>
      <p>{check.reason}</p>
      {check.steps
        .filter((s) => s.action === 'wide' || s.action === 'older')
        .map((step) => (
          <details key={step.action}>
            <summary>
              {step.action === 'wide' ? 'Wider aerial view' : 'Earlier aerial photo'}
            </summary>
            <p>{step.reason}</p>
            {check.views.includes(step.action as 'wide' | 'older') ? (
              <img
                src={base + '/' + step.action}
                width={160}
                alt={
                  step.action === 'wide'
                    ? 'Requested wider photo of the same centered feature'
                    : 'Requested earlier photo of the same centered feature'
                }
              />
            ) : (
              <p>This view was unavailable.</p>
            )}
          </details>
        ))}
    </div>
  );
}
