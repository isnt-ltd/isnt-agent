/// <reference types="vite/client" />
import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createRunLoader, readRun, type InspectorState, type RunSnapshot } from './model.ts';
import './page.css';
import './shared-run.css';
import { ScopedWorkspace } from './scoped.tsx';
import { regionExample } from './submissions.ts';

export function Snapshot({ run }: { run: RunSnapshot }) {
  return (
    <article className="sr-result" aria-labelledby="run-heading">
      <h2 id="run-heading">{run.definition}</h2>
      <dl>
        <div>
          <dt>Status</dt>
          <dd>{run.status}</dd>
        </div>
        <div>
          <dt>Lifecycle</dt>
          <dd>{run.terminal ? 'Terminal' : 'In progress'}</dd>
        </div>
        <div>
          <dt>Run</dt>
          <dd className="sr-id">{run.id}</dd>
        </div>
        <div>
          <dt>Operation</dt>
          <dd className="sr-id">{run.operationId}</dd>
        </div>
        {run.operatorState && (
          <div>
            <dt>Operator state</dt>
            <dd>{run.operatorState}</dd>
          </div>
        )}
      </dl>
      <h3>Outcome</h3>
      <p>{run.outcome?.kind ?? 'No final outcome recorded.'}</p>
      {run.review !== undefined && (
        <p>
          This run exposes a review request. Decisions are handled by its existing review workflow.
        </p>
      )}
      <h3>Recorded snapshot</h3>
      <pre tabIndex={0}>{JSON.stringify(run, null, 2)}</pre>
    </article>
  );
}
function Inspector() {
  const [id, setId] = useState(''),
    [state, setState] = useState<InspectorState>({ status: 'idle' });
  const loader = useMemo(() => createRunLoader(readRun, setState), []);
  useEffect(() => () => loader.invalidate(), [loader]);
  return (
    <main className="sr-shell">
      <header>
        <a href="/shared-run.html">Isn’t Agent / Shared runs</a>
        <span>Read only</span>
      </header>
      <section className="sr-intro">
        <h1>Inspect a shared run</h1>
        <p>
          Read the recorded lifecycle and outcome for a known run. This page uses the fixed runner-a
          fixture identity.
        </p>
      </section>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void loader.load(id);
        }}
      >
        <label htmlFor="run-id">Run UUID</label>
        <div className="sr-input">
          <input
            id="run-id"
            value={id}
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste a run UUID"
            onChange={(event) => {
              loader.invalidate();
              setId(event.target.value);
              setState({ status: 'idle' });
            }}
          />
          <button type="submit">{state.status === 'loading' ? 'Read again' : 'Read run'}</button>
        </div>
      </form>
      <p role="status" aria-live="polite">
        {state.status === 'loading'
          ? `Reading ${state.id}…`
          : state.status === 'error'
            ? state.message
            : state.status === 'ready'
              ? 'Snapshot loaded. Read again to refresh.'
              : 'Enter a run UUID to read its snapshot.'}
      </p>
      {state.snapshot && <Snapshot run={state.snapshot} />}
    </main>
  );
}
createRoot(document.getElementById('shared-run-root')!).render(
  <StrictMode>
    {new URLSearchParams(location.search).get('mode') === 'scoped' ? (
      <ScopedWorkspace {...regionExample(import.meta.env.VITE_ISNT_EXAMPLE_REGION_PIN)} />
    ) : (
      <Inspector />
    )}
  </StrictMode>,
);
