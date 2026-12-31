import { parseReviewedPublicNotice } from '@isnt/contracts';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserSessionStorage, createHttpClient, useAgentSession } from './index.ts';
import type { AgentClient, SessionStorage } from './client/types.ts';
import './summary.css';
import { SummaryTurn } from './summary-turn.tsx';
import { publicSummarySessionKey } from './public-summary-policy.ts';

type Connection = { client: AgentClient; storage: SessionStorage; reviewedExcerpt: boolean; sourceExtract: boolean };

function Report({ client, storage, reviewedExcerpt, sourceExtract }: Connection) {
  const { state, controller } = useAgentSession(client, storage);
  const [source, setSource] = useState('');
  const [reference, setReference] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const encoded = JSON.stringify({ kind: 'reviewed-public-notice-v1', notice: source, sourceReference: reference, reviewed: true });
  const fitsEnvelope = !!parseReviewedPublicNotice(encoded);
  const canSubmit = !!source.trim() && (!reviewedExcerpt || (!!reference.trim() && reviewed));
  const active = state.turns.some((turn) => turn.status === 'running' || turn.status === 'queued');
  const ready = !!state.sessionId && !state.pending && !active && state.phase === 'idle';
  return (
    <>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (!ready || !canSubmit) return;
          const document = reviewedExcerpt ? encoded : source;
          // JSON escaping counts toward the existing 4000-character wire limit.
          if (reviewedExcerpt && !parseReviewedPublicNotice(document)) return;
          setSource('');
          setReference('');
          setReviewed(false);
          await controller.send(document);
        }}
      >
        {sourceExtract && <p>This mode automatically selects exact source excerpts. This is an unqualified candidate. A valid selection does not establish source authenticity or semantic completeness, including revisions, negation and attribution. Ambiguous selections may abstain.</p>}
        {reviewedExcerpt && <p>This mode creates a draft that requires human review. Select the notice excerpt yourself and leave out third-party commentary. If you cannot distinguish them, do not submit it; obtain source review first. This service does not fetch or authenticate sources.</p>}
        <label htmlFor="public-source">{reviewedExcerpt ? 'Selected public notice excerpt' : 'Public source text'}</label>
        <textarea
          id="public-source"
          required
          maxLength={reviewedExcerpt ? 3000 : 4000}
          rows={7}
          value={source}
          onChange={(event) => { setSource(event.target.value); setReviewed(false); }}
        />
        {reviewedExcerpt && <>
          <label htmlFor="source-reference">Public source reference (stored with this turn; never fetched)</label>
          <input id="source-reference" value={reference} maxLength={300} required onChange={event => { setReference(event.target.value); setReviewed(false); }} />
          <label className="ia-ack"><input type="checkbox" checked={reviewed} required onChange={event => setReviewed(event.target.checked)} /> I reviewed this selection against the source and separated the notice from commentary. I will check the draft before use.</label>
          {source.trim() && reference.trim() && !fitsEnvelope && <p role="alert">Shorten the excerpt or reference to fit the 4000-character encoded submission limit.</p>}
        </>}
        <button className="ia-primary" disabled={!ready || !canSubmit || (reviewedExcerpt && !fitsEnvelope)}>
          {reviewedExcerpt ? 'Create draft for review' : 'Summarize public text'}
        </button>
      </form>
      {state.error && <p role="alert">{state.error}</p>}
      {state.notice && <p role="status">{state.notice}</p>}
      {!state.sessionId && state.phase === 'error' && (
        <button onClick={() => void controller.retryRestore()}>Retry connection</button>
      )}
      {state.pending && state.phase === 'error' && (
        <button onClick={() => void controller.retrySend()}>Retry submission</button>
      )}
      {active && (
        <div>
          <p role="status">Summary in progress</p>
          {state.phase === 'error' && <button onClick={() => controller.resume()}>Reconnect</button>}{' '}
          <button onClick={() => void controller.cancel()}>Cancel</button>
        </div>
      )}
      {[...state.turns].reverse().map((turn) => {
        return <SummaryTurn key={turn.id} turn={turn} sourceExtract={sourceExtract} reviewedExcerpt={reviewedExcerpt} />;
      })}
    </>
  );
}

function SummaryPage() {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function connect(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const token = new FormData(form).get('token');
    form.reset();
    if (typeof token !== 'string' || !token) return;
    setBusy(true);
    setError('');
    try {
      if (!window.isSecureContext) throw new Error('Open the workspace on loopback or HTTPS.');
      // Keep the bearer in this page's closure. Never send it on a redirect or to an external origin.
      const request: typeof fetch = (input, init) => {
        const url = new URL(String(input), location.origin);
        if (url.origin !== location.origin || !url.pathname.startsWith('/api/'))
          throw new Error('Invalid API destination.');
        const headers = new Headers(init?.headers);
        headers.set('Authorization', 'Bearer ' + token);
        return fetch(url, { ...init, headers, cache: 'no-store', redirect: 'error', credentials: 'omit' });
      };
      const response = await request('/api/config');
      if (!response.ok) throw new Error('Connection refused. Check the access token and API.');
      const config = await response.json();
      if (config.mode !== 'public-local-model')
        throw new Error('This API has no public text summary workload configured.');
      setConnection({
        client: createHttpClient({ fetch: request, dataClass: 'public' }),
        storage: createBrowserSessionStorage(publicSummarySessionKey(config.summaryPolicy), sessionStorage),
        reviewedExcerpt: config.summaryPolicy === 'reviewed-excerpt-v3',
        sourceExtract: config.summaryPolicy === 'source-extract-v4'
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not connect to the API.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="ia-summary">
      <header>
        <h1>Public text summary</h1>
        {connection && <button onClick={() => setConnection(undefined)}>Disconnect</button>}
      </header>
      {connection ? (
        <Report {...connection} />
      ) : (
        <form onSubmit={connect}>
          <label htmlFor="api-token">API access token</label>
          <input type="password" name="token" id="api-token" required autoComplete="off" spellCheck={false} />
          <button className="ia-primary" disabled={busy}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<SummaryPage />);
