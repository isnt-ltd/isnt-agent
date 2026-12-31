import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { ToolCards } from './ToolCards.tsx';
import { AgentSessionController } from '../client/controller.ts';
import type { AgentClient, AgentTurn, SessionStorage } from '../client/types.ts';

export interface AgentWorkspaceProps {
  client: AgentClient;
  storage: SessionStorage;
  chatEnabled?: boolean;
  reviewEnabled?: boolean;
  toolsEnabled?: boolean;
  title?: string;
}
/** The off boundary never mounts the hook and performs no API calls. Keep client/storage stable. */
export function AgentWorkspace(props: AgentWorkspaceProps) {
  if (props.chatEnabled === false)
    return (
      <section className="ia-disabled" aria-label="Chat disabled">
        <h2>Chat is turned off</h2>
        <p>This agent can run through another interface. Chat stays inactive in this view.</p>
      </section>
    );
  return <SessionWorkbench {...props} />;
}
export function useAgentSession(client: AgentClient, storage: SessionStorage) {
  const [controller] = useState(() => new AgentSessionController(client, storage));
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useEffect(() => {
    void controller.start();
    return () => controller.disconnect();
  }, [controller]);
  return { state, controller };
}
function SessionWorkbench({
  client,
  storage,
  reviewEnabled = true,
  toolsEnabled = true,
  title = 'Isn’t Agent',
}: AgentWorkspaceProps) {
  const { state, controller } = useAgentSession(client, storage);
  const [draft, setDraft] = useState('');
  const messageId = useId();
  const end = useRef<HTMLDivElement>(null);
  const active = state.turns.some((turn) => turn.status === 'running' || turn.status === 'queued');
  const busy = ['loading', 'submitting'].includes(state.phase);
  const canStartTurn = Boolean(
    state.sessionId &&
    !state.pending &&
    !active &&
    !state.turns.some((turn) => turn.status === 'review_required') &&
    !busy,
  );
  const canSend = Boolean(draft.trim() && canStartTurn);
  const phaseText = state.turns.some((turn) => turn.status === 'review_required')
    ? 'Review required'
    : {
        loading: 'Restoring session',
        idle: 'Ready',
        submitting: 'Sending request',
        streaming: 'Receiving response',
        reconnecting: 'Reconnecting',
        paused: 'Updates paused',
        error: 'Needs attention',
      }[state.phase];
  useEffect(() => {
    end.current?.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
      block: 'end',
    });
  }, [
    state.turns.at(-1)?.output,
    state.turns.at(-1)?.status,
    state.turns.at(-1)?.lastEventId,
    state.turns.length,
  ]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    const message = draft;
    setDraft('');
    await controller.send(message);
  }
  return (
    <div className="ia-workbench">
      <aside className="ia-session-rail">
        <div className="ia-wordmark">
          <span aria-hidden="true" className="ia-mark">
            i.
          </span>
          <span>{title}</span>
        </div>
        <p className="ia-rail-description">A small workspace for useful, accountable agents.</p>
        <button
          className="ia-secondary"
          onClick={() => void controller.newSession()}
          disabled={busy || active}
        >
          New session
        </button>
        <div className="ia-session-meta">
          <span>Current session</span>
          <code>{state.sessionId ? state.sessionId.slice(0, 12) : 'Connecting…'}</code>
          <p>
            Saved for this browser.
            <br />
            No account or sign-in.
          </p>
        </div>
        <div className="ia-rail-footer">
          <span className="ia-local-dot" aria-hidden="true" />
          Local workbench
        </div>
      </aside>
      <main className="ia-main">
        <header className="ia-toolbar">
          <div>
            <h1>Agent workspace</h1>
            <p>Start with a question. Keep the evidence close.</p>
          </div>
          <span
            className={`ia-status ia-status-${state.turns.some((turn) => turn.status === 'review_required') ? 'review' : state.phase}`}
            role="status"
          >
            <span aria-hidden="true" />
            {phaseText}
          </span>
        </header>
        {state.notice && (
          <div className="ia-notice" role="status">
            {state.notice}
          </div>
        )}
        {state.error && (
          <div className="ia-error" role="alert">
            <p>{state.error}</p>
            <div className="ia-actions">
              {state.pending && (
                <button
                  className="ia-secondary"
                  onClick={() => void controller.retrySend()}
                  disabled={busy}
                >
                  Retry sending
                </button>
              )}
              {state.reviewDecision && (
                <button className="ia-secondary" onClick={() => void controller.retryReview()}>
                  Retry review decision
                </button>
              )}
              {!state.sessionId && (
                <>
                  <button
                    className="ia-secondary"
                    onClick={() => void controller.retryRestore()}
                    disabled={busy}
                  >
                    Retry restoring
                  </button>
                  <button
                    className="ia-secondary"
                    onClick={() => void controller.newSession()}
                    disabled={busy}
                  >
                    Start new session
                  </button>
                </>
              )}
            </div>
          </div>
        )}
        <section
          className="ia-transcript"
          aria-label="Conversation"
          aria-busy={state.phase === 'submitting'}
        >
          {state.turns.length === 0 && (
            <div className="ia-empty">
              <div className="ia-empty-symbol" aria-hidden="true">
                ∴
              </div>
              <h2>
                Make room for
                <br />a better first draft.
              </h2>
              <p>Ask a question, inspect the response, and decide what needs a human eye.</p>
              <div className="ia-starters">
                <button onClick={() => setDraft('Summarize the synthetic project notes.')}>
                  Summarize project notes
                </button>
                <button onClick={() => setDraft('Check the evidence before suggesting an action.')}>
                  Check the evidence
                </button>
              </div>
            </div>
          )}
          {state.turns.map((turn) => (
            <Turn
              key={turn.id}
              turn={turn}
              reviewEnabled={reviewEnabled}
              canReview={Boolean(client.resolveReview)}
              reviewPending={Boolean(state.reviewDecision)}
              onReview={(id, decision) => controller.resolveReview(id, decision)}
            />
          ))}
          {state.pending && (
            <article className="ia-turn ia-pending">
              <p className="ia-speaker">
                You <span>{state.phase === 'submitting' ? 'Sending…' : 'Send not confirmed'}</span>
              </p>
              <p className="ia-message">{state.pending.message}</p>
            </article>
          )}
          <div ref={end} />
        </section>
        {active && (
          <div className="ia-stream-actions">
            {['paused', 'error'].includes(state.phase) ? (
              <button className="ia-secondary" onClick={() => controller.resume()}>
                Resume updates
              </button>
            ) : (
              <>
                <button className="ia-secondary" onClick={() => controller.pause()}>
                  Pause updates
                </button>
                {client.cancelTurn && (
                  <button className="ia-secondary" onClick={() => void controller.cancel()}>
                    Cancel turn
                  </button>
                )}
              </>
            )}
            <span>
              {state.phase === 'reconnecting'
                ? 'Catching up from the last received update…'
                : 'Pause stops updates on this browser. The server can keep working.'}
            </span>
          </div>
        )}
        <form className="ia-composer" onSubmit={(event) => void submit(event)}>
          {toolsEnabled && (
            <section className="ia-tool-examples" aria-label="Synthetic tool examples">
              <div className="ia-tool-example-heading">
                <strong>Try a local tool</strong>
                <span>Built-in synthetic fixtures. No upload or screen capture.</span>
              </div>
              <div className="ia-tool-example-buttons">
                <button
                  type="button"
                  disabled={!canStartTurn}
                  onClick={() => void controller.send('/tool demo_lookup')}
                >
                  Demo lookup
                </button>
                <button
                  type="button"
                  disabled={!canStartTurn}
                  onClick={() => void controller.send('/tool compare_screenshots')}
                >
                  Compare screenshots
                </button>
                <button
                  type="button"
                  disabled={!canStartTurn}
                  onClick={() => void controller.send('/tool ocr_document')}
                >
                  Read document <span>Review first</span>
                </button>
              </div>
            </section>
          )}
          <label htmlFor={messageId}>Message the agent</label>
          <div className="ia-input-row">
            <textarea
              id={messageId}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="What would you like to work through?"
              rows={2}
              maxLength={3000}
              disabled={
                !state.sessionId ||
                busy ||
                Boolean(state.pending) ||
                active ||
                state.turns.some((turn) => turn.status === 'review_required')
              }
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (canSend) void submit(event);
                }
              }}
            />
            <button className="ia-primary" type="submit" disabled={!canSend}>
              Send
              <span aria-hidden="true">
                <svg
                  aria-hidden="true"
                  focusable="false"
                  width="0.9em"
                  height="0.9em"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M3 13 13 3M5 3h8v8" />
                </svg>
              </span>
            </button>
          </div>
          <p>Enter to send. Shift + Enter for a new line. Use synthetic data in this local demo.</p>
        </form>
      </main>
    </div>
  );
}
export function Turn({
  turn,
  reviewEnabled,
  canReview,
  reviewPending,
  onReview,
}: {
  turn: AgentTurn;
  reviewEnabled: boolean;
  canReview: boolean;
  reviewPending: boolean;
  onReview: (id: string, decision: 'approve' | 'reject') => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const repeatedRefusal =
    Boolean(turn.output.trim()) &&
    turn.tools?.some((tool) => tool.refusal?.message.trim() === turn.output.trim());
  async function decide(decision: 'approve' | 'reject') {
    if (!turn.review || pending) return;
    setPending(true);
    try {
      await onReview(turn.review.id, decision);
    } finally {
      setPending(false);
    }
  }
  return (
    <article className="ia-turn">
      <div className="ia-user-message">
        <p className="ia-speaker">You</p>
        <p className="ia-message">{turn.message}</p>
      </div>
      <div className="ia-agent-message">
        <p className="ia-speaker">
          <span className="ia-agent-icon" aria-hidden="true">
            i.
          </span>
          Agent{' '}
          <span>{turn.status === 'completed' ? 'Complete' : turn.status.replace('_', ' ')}</span>
        </p>
        <ToolCards
          tools={turn.tools ?? []}
          awaitingReview={turn.status === 'review_required'}
          cancelled={turn.status === 'cancelled'}
        />
        {!turn.result && !repeatedRefusal && (turn.output || !turn.tools?.length) && (
          <div className="ia-output">
            {turn.output ||
              (turn.status === 'queued' || turn.status === 'running'
                ? 'Working through your request…'
                : turn.status === 'review_required'
                  ? 'The response is on hold for review.'
                  : 'No response text.')}
          </div>
        )}
        {turn.result?.kind === 'structured' && (
          <section>
            <h3>Structured response</h3>
            <pre className="ia-output">{JSON.stringify(turn.result.value, null, 2)}</pre>
          </section>
        )}
        {turn.result?.kind === 'refusal' && (
          <section>
            <h3>Request declined</h3>
            <p className="ia-output">{turn.result.reason}</p>
          </section>
        )}
        {turn.result?.kind === 'tool-calls' && (
          <section>
            <h3>Proposed tool calls</h3>
            <p>These proposals have not been executed.</p>
            <ul>
              {turn.result.calls.map((call) => (
                <li key={call.id}>
                  <strong>{call.name}</strong>
                  <pre className="ia-output">{call.arguments}</pre>
                </li>
              ))}
            </ul>
          </section>
        )}
        {turn.error && (
          <p className="ia-turn-error" role="alert">
            {turn.error}
          </p>
        )}
        {turn.status === 'cancelled' && (
          <p className="ia-turn-note">The server confirmed this turn was cancelled.</p>
        )}
        {turn.status === 'review_required' && (
          <section className="ia-review" aria-label="Human review required">
            <h3>A human decision is needed</h3>
            <p>{turn.review?.reason ?? 'This turn requires review before it can continue.'}</p>
            {reviewPending ? (
              <p className="ia-turn-note">
                A review decision is waiting for confirmation. Use Retry review decision.
              </p>
            ) : reviewEnabled && canReview && turn.review ? (
              <div className="ia-actions">
                <button
                  className="ia-primary"
                  disabled={pending}
                  onClick={() => void decide('approve')}
                >
                  Approve
                </button>
                <button
                  className="ia-secondary"
                  disabled={pending}
                  onClick={() => void decide('reject')}
                >
                  Reject
                </button>
              </div>
            ) : (
              <p className="ia-turn-note">
                {reviewEnabled
                  ? 'Open this request in your connected review workflow. A review handler has not been configured here.'
                  : 'Review is handled outside this chat. This request remains on hold.'}
              </p>
            )}
          </section>
        )}
      </div>
    </article>
  );
}
