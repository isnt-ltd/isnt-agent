import { parseReviewedPublicNotice } from '@isnt/contracts';
import type { AgentTurn } from './client/types.ts';

/** The same receipt is used for live results and restored durable history. */
export function SummaryTurn({ turn, sourceExtract = false, reviewedExcerpt = false }: { turn: AgentTurn; sourceExtract?: boolean; reviewedExcerpt?: boolean }) {
  const selected = reviewedExcerpt ? parseReviewedPublicNotice(turn.message) : undefined;
  const result = turn.result;
  const value = result?.kind === 'structured' ? result.value : null;
  const summary =
    value && typeof value === 'object' && 'summary' in value && typeof value.summary === 'string'
      ? value.summary
      : undefined;
  return (
    <article>
      <h2>
        {turn.status === 'completed' && result?.kind === 'refusal' ? 'Source review required / request declined' : sourceExtract ? 'Source extraction — unqualified candidate' : selected ? 'Draft summary — review required' : 'Summary'}
      </h2>
      <p>
        {turn.status === 'completed'
          ? (summary ??
            (result?.kind === 'refusal' ? result.reason : 'The response did not contain a summary.'))
          : (turn.error ?? turn.status)}
      </p>
      {sourceExtract && <p>Exact source wording selected automatically. Source authenticity and semantic completeness are unverified. This candidate has not passed workload qualification.</p>}
      {selected && <p>Caller-selected source: {selected.sourceReference}. Authenticity is unverified. Check this draft against the original source before use.</p>}
      <details>
        <summary>{selected ? 'Selected excerpt and caller acknowledgement' : 'Source text'}</summary>
        <p>{selected?.notice ?? turn.message}</p>
        {selected && <p>The caller acknowledged reviewing this excerpt separately from commentary. This acknowledgement is not independent verification.</p>}
      </details>
    </article>
  );
}
