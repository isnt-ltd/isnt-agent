import { useEffect, useId, useRef, useState } from 'react';
import {
  runClient,
  type ScopedRunClient,
  type ScopedRunSnapshot,
  type ScopedRunEventData,
  type RunReceipt,
  type ReportReceipt,
  type DocumentReportResult,
  type CommandReceipt,
  type CommandResult,
  type ReconciliationResult,
  type EffectReceipt,
  type JsonObject,
  type EvidenceCitation,
} from '@isnt/contracts/shared-run';
import { parseEventStream } from '../client/sse.ts';
import { refusalLabel, replayLabel, validRunId } from './model.ts';
import {
  applicationSubmission,
  configuredTaskTitle,
  submissionOptions,
  type ScopedWorkspaceProps,
} from './submissions.ts';
export type { ScopedWorkspaceProps, ScopedSubmission } from './submissions.ts';
export { Scoped as ScopedWorkspace };
type Session = Awaited<ReturnType<ScopedRunClient['session']>>;
type Client = ScopedRunClient;
type RunList = Awaited<ReturnType<ScopedRunClient['list']>>;
type Event = { id?: string; event: string; data: string };
function taskName(run: Pick<ScopedRunSnapshot, 'definition' | 'module'>) {
  const name = run.module?.id ?? run.definition;
  if (name === 'synthetic-update@1') return 'Record change';
  if (name === 'document-report@1') return 'Supplier notice check';
  if (name === 'reviewed-capability@1') return 'Proposed change';
  return name
    .split('@')[0]
    .replace(/[-_]/g, ' ')
    .replace(/^./, (letter) => letter.toUpperCase());
}
function taskStatus(status: string) {
  switch (status) {
    case 'awaiting_review':
      return 'Ready for review';
    case 'succeeded':
      return 'Completed';
    case 'approved':
      return 'Approved';
    case 'unknown':
    case 'unknown_external_result':
    case 'failed':
      return 'Needs follow-up';
    case 'refused':
      return 'Declined';
    case 'queued':
    case 'admitted':
      return 'Queued';
    default:
      return status.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase());
  }
}

function fieldLabel(key: string) {
  return key
    .replace(/([a-z])([A-Z])/g, (_, lower, upper) => lower + ' ' + upper.toLowerCase())
    .replaceAll('_', ' ')
    .replace(/^./, (letter) => letter.toUpperCase());
}
function Fields({ values }: { values: Record<string, unknown> }) {
  return (
    <dl>
      {Object.entries(values).map(([key, value]) => (
        <div key={key}>
          <dt>{fieldLabel(key)}</dt>
          <dd className="sr-evidence-text">
            {typeof value === 'boolean'
              ? value
                ? 'Yes'
                : 'No'
              : typeof value === 'string' && value.trim()
                ? value
                : JSON.stringify(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
function Sources({ citations }: { citations?: EvidenceCitation[] }) {
  if (!citations?.length) return null;
  return (
    <section aria-label="Sources">
      <h3>Sources</h3>
      <ul>
        {citations.map(({ field, reference }, index) => (
          <li key={index}>
            {fieldLabel(field)} · {reference.sourceId}, version {reference.revision}
          </li>
        ))}
      </ul>
    </section>
  );
}
function ReceiptSummary({ receipt }: { receipt: EffectReceipt }) {
  return receipt.kind === 'capability-receipt' ? (
    <Fields values={receipt.evidence} />
  ) : (
    <dl className="sr-confirmed">
      <div>
        <dt>Approved value</dt>
        <dd className="sr-evidence-text">{receipt.value}</dd>
      </div>
      <div>
        <dt>Record</dt>
        <dd>{receipt.recordId}</dd>
      </div>
    </dl>
  );
}

const receiptLabels: Record<string, string> = {
  operationId: 'Operation ID',
  tenantId: 'Tenant',
  recordId: 'Record',
  value: 'Approved value',
  receiptId: 'Receipt ID',
};
const reconciliationLabels: Record<ReconciliationResult['status'], string> = {
  receipt_found: 'Destination receipt verified',
  receipt_missing: 'No receipt found. The effect remains unknown.',
  lookup_unavailable: 'Destination unavailable. The effect remains unknown.',
  receipt_invalid: 'Receipt invalid or does not match this operation. The effect remains unknown.',
  lookup_expired: 'Receipt lookup expired. The effect remains unknown.',
};
const reportLabels: Record<DocumentReportResult['status'], string> = {
  matched: 'Matched',
  difference: 'Difference',
  needs_evidence: 'Needs evidence',
  record_unavailable: 'Record unavailable',
};
function ReportOutcome({
  report,
  proposeValue,
}: {
  report: DocumentReportResult;
  proposeValue?: (value: string) => void;
}) {
  return (
    <section className="sr-report-outcome" aria-label="Document report">
      <h3>Here’s what I found</h3>
      {report.sourceEvidence && 'recordEvidence' in report && (
        <div className="sr-comparison">
          <strong>{report.status === 'matched' ? 'These match' : 'There’s a difference'}</strong>
          <dl>
            <div>
              <dt>The supplier notice says</dt>
              <dd>{report.sourceEvidence.observedValue}</dd>
            </div>
            <div>
              <dt>Your record says</dt>
              <dd>{report.recordEvidence.value}</dd>
            </div>
          </dl>
          {report.status === 'difference' && proposeValue && (
            <button type="button" onClick={() => proposeValue(report.sourceEvidence.observedValue)}>
              Prepare a correction
            </button>
          )}
        </div>
      )}
      {report.status === 'needs_evidence' && (
        <p>I need a little more information before I can compare this notice with your record.</p>
      )}
      {report.status === 'record_unavailable' && (
        <p>I couldn’t read your saved record. The comparison is still unresolved.</p>
      )}
      <details className="sr-notice-details">
        <summary>See the notice and saved record</summary>
        <dl>
          <div>
            <dt>Comparison status</dt>
            <dd>{reportLabels[report.status]}</dd>
          </div>
          <div>
            <dt>Notice</dt>
            <dd>{report.sourceId}</dd>
          </div>
        </dl>
        {report.sourceEvidence ? (
          <>
            <h3>Notice details</h3>
            <pre role="group" aria-label="Source evidence">
              {report.sourceEvidence.recordLine + '\n' + report.sourceEvidence.observedLine}
            </pre>
          </>
        ) : (
          <p>
            The source did not contain an unambiguous record and observed value. No record lookup
            was required.
          </p>
        )}
        {'recordEvidence' in report ? (
          <>
            <h3>Saved record details</h3>
            <dl aria-label="Record evidence">
              <div>
                <dt>Record</dt>
                <dd>{report.recordEvidence.recordId}</dd>
              </div>
              <div>
                <dt>Recorded value</dt>
                <dd className="sr-evidence-text">{report.recordEvidence.value}</dd>
              </div>
            </dl>
          </>
        ) : (
          report.status === 'record_unavailable' && (
            <p>No valid record observation was available. A comparison could not be made.</p>
          )
        )}
      </details>
    </section>
  );
}
function ReceiptFields({ receipt, label }: { receipt: EffectReceipt; label: string }) {
  if (receipt.kind !== 'capability-receipt')
    return (
      <dl aria-label={label}>
        {Object.entries(receipt).map(([name, value]) => (
          <div key={name}>
            <dt>{receiptLabels[name] ?? name}</dt>
            <dd>{String(value)}</dd>
          </div>
        ))}
      </dl>
    );
  return (
    <section aria-label={label} className="sr-report-outcome">
      <dl>
        <div>
          <dt>Operation ID</dt>
          <dd className="sr-id">{receipt.operationId}</dd>
        </div>
        <div>
          <dt>Tenant</dt>
          <dd>{receipt.tenantId}</dd>
        </div>
        <div>
          <dt>Capability</dt>
          <dd>{receipt.capability.id}</dd>
        </div>
        <div className="sr-wide">
          <dt>Capability digest</dt>
          <dd className="sr-id">{receipt.capability.digest}</dd>
        </div>
        <div className="sr-wide">
          <dt>Proposal digest</dt>
          <dd className="sr-id">{receipt.proposalDigest}</dd>
        </div>
      </dl>
      <h3>Receipt evidence</h3>
      <pre role="group" aria-label="Receipt evidence">
        {JSON.stringify(receipt.evidence, null, 2)}
      </pre>
    </section>
  );
}
function parseRevision(input: string): JsonObject | undefined {
  try {
    const result: unknown = JSON.parse(input);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return;
    const serialized = JSON.stringify(result);
    if (new TextEncoder().encode(serialized).length > 8192) return;
    // JSON.parse can produce an infinite value from an out-of-range numeric literal.
    const finite = (value: unknown): boolean =>
      typeof value === 'number'
        ? Number.isFinite(value)
        : value !== null && typeof value === 'object'
          ? Object.values(value).every(finite)
          : true;
    if (!finite(result)) return;
    return result as JsonObject;
  } catch {
    return;
  }
}
function parseCitations(input: string): EvidenceCitation[] | undefined {
  if (input.length > 65_536) return;
  try {
    const value: unknown = JSON.parse(input);
    const object = (item: unknown, keys: string[]): item is Record<string, unknown> =>
      !!item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      Object.keys(item).length === keys.length &&
      keys.every((key) => Object.hasOwn(item, key));
    const hash = (v: unknown) =>
      typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) && v.length === 64;
    const range = (v: unknown, minimum: number): v is number =>
      typeof v === 'number' && Number.isSafeInteger(v) && v >= minimum && v <= 16384;
    if (!Array.isArray(value) || !value.length || value.length > 16) return;
    if (
      !value.every((citation) => {
        if (!object(citation, ['field', 'reference', 'startByte', 'endByte', 'sha256']))
          return false;
        const ref = citation.reference;
        return (
          typeof citation.field === 'string' &&
          /^[A-Za-z][A-Za-z0-9_-]{0,79}$(?![\s\S])/.test(citation.field) &&
          object(ref, ['version', 'sourceId', 'revision', 'mediaType', 'sha256']) &&
          ref.version === 1 &&
          typeof ref.sourceId === 'string' &&
          /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$(?![\s\S])/.test(ref.sourceId) &&
          typeof ref.revision === 'number' &&
          Number.isSafeInteger(ref.revision) &&
          ref.revision > 0 &&
          (ref.mediaType === 'text/plain' || ref.mediaType === 'application/json') &&
          hash(ref.sha256) &&
          range(citation.startByte, 0) &&
          range(citation.endByte, 1) &&
          citation.startByte < citation.endByte &&
          hash(citation.sha256)
        );
      })
    )
      return;
    return value as EvidenceCitation[];
  } catch {
    return;
  }
}
function runId(input: string) {
  input = input.trim();
  if (validRunId(input)) return input.toLowerCase();
  try {
    const id = new URL(input, location.href).searchParams.get('run') || '';
    return validRunId(id) ? id.toLowerCase() : '';
  } catch {
    return '';
  }
}
function describe(error: unknown) {
  const e = error as { status?: number; message?: string };
  if (e?.status === 401) return 'Session expired or unauthorized. Connect again.';
  if (e?.status === 409)
    return (
      'Request conflicted (' +
      (e.message || 'stale snapshot') +
      '). Refresh task before another action.'
    );
  if (e?.status === 403) return 'Action is not permitted (' + (e.message || 'access denied') + ').';
  if (e?.status === 404) return 'Task or receipt not found for this account.';
  return e?.status
    ? 'Request failed (' + (e.message || e.status) + ').'
    : 'The response was not received. Retry the same action safely.';
}
function rememberRun(id: string) {
  history.replaceState(null, '', location.pathname + '?mode=scoped&run=' + encodeURIComponent(id));
}
function replayPresentation(raw: string) {
  try {
    const data = JSON.parse(raw) as ScopedRunEventData;
    const label = replayLabel(data, raw);
    const traceId =
      typeof data.traceId === 'string' && /^[a-f0-9]{32}$/.test(data.traceId)
        ? data.traceId
        : undefined;
    const date = data.occurredAt ? new Date(data.occurredAt) : undefined;
    const occurredAt = date && Number.isFinite(date.getTime()) ? date : undefined;
    return { label, traceId, occurredAt };
  } catch {
    return { label: raw };
  }
}
export function Scoped({ builtins = true, submissions = [] }: ScopedWorkspaceProps = {}) {
  const options = submissionOptions(submissions);
  const submissionHeadingId = useId();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [token, setToken] = useState(''),
    [client, setClient] = useState<Client | null>(null),
    [session, setSession] = useState<Session | null>(null);
  const [input, setInput] = useState(() => new URLSearchParams(location.search).get('run') || ''),
    [snapshot, setSnapshot] = useState<ScopedRunSnapshot | null>(null);
  const [proposed, setProposed] = useState(''),
    [revised, setRevised] = useState(''),
    [revisedArgs, setRevisedArgs] = useState(''),
    [revisedCitations, setRevisedCitations] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [sourceId, setSourceId] = useState(''),
    [sourceText, setSourceText] = useState('');
  const [actionLocked, setActionLocked] = useState(false),
    [submittedValue, setSubmittedValue] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<RunReceipt | ReportReceipt | null>(null),
    [commandReceipt, setCommandReceipt] = useState<CommandReceipt | null>(null),
    [result, setResult] = useState<CommandResult | null>(null),
    [events, setEvents] = useState<Event[]>([]);
  const [runs, setRuns] = useState<RunList['runs']>([]),
    [nextCursor, setNextCursor] = useState<string | undefined>(),
    [listBusy, setListBusy] = useState(false),
    [listMessage, setListMessage] = useState('');
  const [, setDeadlineClock] = useState(Date.now);
  const tokenField = useRef<HTMLInputElement>(null),
    runField = useRef<HTMLInputElement>(null),
    proposedField = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const pending = useRef<{ key: string; id: string } | null>(null),
    pendingReconciliation = useRef<{ key: string; id: string } | null>(null),
    pendingCancellation = useRef<{ key: string; id: string } | null>(null),
    generation = useRef(0),
    listGeneration = useRef(0),
    stream = useRef<AbortController | null>(null);
  function clearRun() {
    stream.current?.abort();
    setSnapshot(null);
    setEvents([]);
    setCommandReceipt(null);
    setResult(null);
  }
  function disconnect(notice = 'Disconnected. Connect again to continue.') {
    generation.current++;
    listGeneration.current++;
    inFlight.current = false;
    clearRun();
    setClient(null);
    setSession(null);
    setRuns([]);
    setNextCursor(undefined);
    setListBusy(false);
    setListMessage('');
    setToken('');
    pending.current = null;
    pendingReconciliation.current = null;
    pendingCancellation.current = null;
    setReceipt(null);
    setProposed('');
    setRevised('');
    setRevisedArgs('');
    setRevisedCitations('');
    setSourceId('');
    setSourceText('');
    setDrafts({});
    setActionLocked(false);
    setSubmittedValue(null);
    setBusy(false);
    setMessage(notice);
  }
  useEffect(() => {
    (session ? runField : tokenField).current?.focus({ preventScroll: true });
  }, [session]);
  useEffect(() => {
    if (!session) return;
    const timer = window.setTimeout(
      () => disconnect('Session expired. Connect again to continue.'),
      Math.max(0, Math.min(session.expiresAt - Date.now(), 2147483647)),
    );
    return () => window.clearTimeout(timer);
  }, [session]);
  useEffect(
    () => () => {
      generation.current++;
      listGeneration.current++;
      stream.current?.abort();
    },
    [],
  );
  const reconciliation =
    snapshot?.terminal && snapshot.status === 'unknown' ? snapshot.reconciliation : undefined;
  const attempt = reconciliation?.attempt;
  const pendingUntil = attempt && !attempt.result ? attempt.expiresAt : undefined;
  const lookupPending = pendingUntil !== undefined && pendingUntil > Date.now();
  useEffect(() => {
    if (pendingUntil === undefined || pendingUntil <= Date.now()) return;
    const timer = window.setTimeout(
      () => setDeadlineClock(Date.now()),
      Math.max(1, pendingUntil - Date.now() + 1),
    );
    return () => window.clearTimeout(timer);
  }, [pendingUntil]);
  function fail(error: unknown) {
    if ((error as { status?: number })?.status === 401) disconnect(describe(error));
    else setMessage(describe(error));
  }
  async function listRuns(active: Client, after?: string) {
    const current = ++listGeneration.current;
    setListBusy(true);
    setListMessage('Loading tasks…');
    try {
      const page = await active.list(after ? { after } : {});
      if (current !== listGeneration.current) return;
      setRuns((previous) => (after ? [...previous, ...page.runs] : page.runs));
      setNextCursor(page.nextCursor);
      setListMessage(page.runs.length === 0 && !after ? 'No tasks available.' : '');
    } catch (error) {
      if (current !== listGeneration.current) return;
      if ((error as { status?: number })?.status === 401) disconnect(describe(error));
      else setListMessage(describe(error));
    } finally {
      if (current === listGeneration.current) setListBusy(false);
    }
  }
  async function connect() {
    const current = ++generation.current;
    setBusy(true);
    try {
      const origin = location.origin;
      const next = runClient(origin, {
        bearerToken: token,
        ...(location.protocol === 'https:' && window.isSecureContext
          ? { trustedHttpsOrigin: origin }
          : {}),
      }) as Client;
      const identity = await next.session();
      if (current !== generation.current) return;
      if (
        identity.version !== 1 ||
        !identity.principal ||
        !['runner', 'reviewer'].includes(identity.principal.role) ||
        !Number.isFinite(identity.expiresAt) ||
        identity.expiresAt <= Date.now()
      )
        throw new Error('invalid_session');
      setClient(next);
      setSession(identity);
      setToken('');
      setMessage('');
      void listRuns(next);
      const linked = runId(input);
      if (linked) await read(linked, next);
    } catch (error) {
      if (current === generation.current) fail(error);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  async function read(id: string, active = client) {
    if (!active) return;
    const previousCommand = snapshot?.id === id ? commandReceipt : null;
    const current = ++generation.current;
    clearRun();
    setBusy(true);
    setMessage('Opening task…');
    try {
      const value = await active.get(id);
      if (current !== generation.current) return;
      setSnapshot(value);
      setRevisedArgs(
        value.review?.kind === 'capability-review'
          ? JSON.stringify(value.review.args, null, 2)
          : '',
      );
      setRevisedCitations(
        value.review?.kind === 'capability-review' && value.review.citations !== undefined
          ? JSON.stringify(value.review.citations, null, 2)
          : '',
      );
      setActionLocked(false);
      setInput(id);
      rememberRun(id);
      setMessage('');
      if (previousCommand) {
        setCommandReceipt(previousCommand);
        void active
          .commandResult(id, previousCommand.commandId)
          .then((saved) => {
            if (current === generation.current) setResult(saved);
          })
          .catch((error) => {
            if (current === generation.current && (error as { status?: number })?.status === 401)
              disconnect(describe(error));
          });
      }
      const controller = new AbortController();
      stream.current = controller;
      void (async () => {
        try {
          const response = await active.events(id, {
            after: 0,
            signal: controller.signal,
          });
          if (!response.ok)
            throw Object.assign(new Error('events_failed'), {
              status: response.status,
            });
          if (
            !response.body ||
            !response.headers.get('content-type')?.includes('text/event-stream')
          )
            throw new Error('invalid_events');
          for await (const event of parseEventStream(response.body)) {
            if (current !== generation.current) break;
            if (event.data)
              setEvents((previous) => [
                ...previous,
                { id: event.id, event: event.event, data: event.data },
              ]);
          }
        } catch (error) {
          if (!controller.signal.aborted && current === generation.current) {
            if ((error as { status?: number })?.status === 401) disconnect(describe(error));
            else
              setMessage(
                'Task opened, but the event history could not be read. Refresh task to retry.',
              );
          }
        }
      })();
    } catch (error) {
      if (current === generation.current) {
        pending.current = null;
        fail(error);
      }
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  function requestId(key: string, reference = pending) {
    if (reference.current?.key !== key) reference.current = { key, id: crypto.randomUUID() };
    return reference.current.id;
  }
  const validReportSource =
    /^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/.test(sourceId) &&
    sourceId.length <= 80 &&
    sourceText.length > 0 &&
    sourceText.length <= 4096 &&
    !/\u0000|[\uD800-\uDFFF]/u.test(sourceText);
  async function submit(
    selection: 'synthetic-update' | 'document-report' | (typeof options)[number],
  ) {
    if (!client || !session || session.principal.role !== 'runner' || inFlight.current) return;
    const custom = typeof selection === 'object' ? selection : undefined;
    if (
      !custom &&
      (!builtins || (selection === 'document-report' ? !validReportSource : !proposed.trim()))
    )
      return;
    inFlight.current = true;
    const current = generation.current;
    setBusy(true);
    let storageKey = '';
    try {
      let application: ReturnType<typeof applicationSubmission> | undefined;
      if (custom) {
        try {
          // Snapshot the bounded wire input once, before asynchronous fingerprinting.
          const body = JSON.stringify(applicationSubmission(custom.form, drafts[custom.key] ?? ''));
          if (new TextEncoder().encode(body).length > 26 * 1024 - 128) throw Error();
          application = JSON.parse(body);
        } catch {
          setMessage('Check the application input and try again.');
          return;
        }
      }
      const bytes = new TextEncoder().encode(
        JSON.stringify(
          application
            ? [session.principal, application.workflow, application.input]
            : selection === 'document-report'
              ? [session.principal, 'document-report', { sourceId, text: sourceText }]
              : [session.principal, proposed, 'normal'],
        ),
      );
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      if (current !== generation.current) return;
      const fingerprint = Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      storageKey = 'isnt-scoped-admission-' + fingerprint;
      const existing = sessionStorage.getItem(storageKey);
      const id = existing && validRunId(existing) ? existing : crypto.randomUUID();
      sessionStorage.setItem(storageKey, id);
      const base = { version: 1 as const, requestId: id };
      const value =
        application?.workflow === 'reviewed-capability'
          ? await client.submit({ ...base, ...application })
          : selection === 'document-report' || application
            ? await client.submit({
                ...base,
                workflow: 'document-report',
                input: application?.input ?? { sourceId, text: sourceText },
              })
            : await client.submit({
                ...base,
                workflow: 'synthetic-update',
                input: { value: proposed, scenario: 'normal' },
              });
      if (current !== generation.current) return;
      // The admission receipt is authoritative even if the subsequent GET fails.
      rememberRun(value.id);
      setInput(value.id);
      sessionStorage.removeItem(storageKey);
      if (custom) setDrafts((prev) => ({ ...prev, [custom.key]: '' }));
      else if (selection === 'document-report') {
        setSourceId('');
        setSourceText('');
      } else setSubmittedValue(proposed);
      setReceipt(value);
      inFlight.current = false;
      void listRuns(client);
      await read(value.id, client);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (storageKey && status && status < 500 && ![408, 429].includes(status))
        sessionStorage.removeItem(storageKey);
      if (current === generation.current) fail(error);
    } finally {
      if (current === generation.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }
  const cancelDigest =
    session?.principal.role === 'runner' && snapshot && !snapshot.terminal && snapshot.canCancel
      ? snapshot.cancelDigest
      : undefined;
  async function act(action: 'approve' | 'reject' | 'revise' | 'reconcile' | 'cancel') {
    const capabilityRevision = snapshot?.review?.kind === 'capability-review';
    const parsedArgs = capabilityRevision ? parseRevision(revisedArgs) : undefined;
    const citedRevision =
      snapshot?.review?.kind === 'capability-review' && snapshot.review.citations !== undefined;
    const parsedCitations = citedRevision ? parseCitations(revisedCitations) : undefined;
    if (
      !client ||
      !snapshot ||
      inFlight.current ||
      (action === 'reconcile'
        ? !reconciliation ||
          session?.principal.role !== 'reviewer' ||
          lookupPending ||
          attempt?.result?.status === 'receipt_found'
        : action === 'cancel'
          ? !cancelDigest
          : snapshot.terminal || !snapshot.review) ||
      (action === 'revise' &&
        (capabilityRevision ? !parsedArgs || (citedRevision && !parsedCitations) : !revised.trim()))
    )
      return;
    inFlight.current = true;
    const current = generation.current;
    const pendingAction =
      action === 'reconcile'
        ? pendingReconciliation
        : action === 'cancel'
          ? pendingCancellation
          : pending;
    const id = snapshot.id,
      digest =
        action === 'reconcile'
          ? reconciliation!.proposalDigest
          : action === 'cancel'
            ? cancelDigest!
            : snapshot.review!.proposalDigest,
      request = requestId(
        JSON.stringify([
          action,
          id,
          digest,
          action === 'revise'
            ? capabilityRevision
              ? citedRevision
                ? [parsedArgs, parsedCitations]
                : parsedArgs
              : revised
            : action === 'reconcile'
              ? [reconciliation!.operationId, attempt?.commandId ?? null]
              : '',
        ]),
        pendingAction,
      );
    setBusy(true);
    try {
      const command =
        action === 'cancel'
          ? {
              version: 1 as const,
              requestId: request,
              type: 'run.cancel' as const,
              expectedDigest: digest,
            }
          : action === 'reconcile'
            ? {
                version: 1 as const,
                requestId: request,
                type: 'effect.reconcile' as const,
                proposalDigest: digest,
                operationId: reconciliation!.operationId,
              }
            : action !== 'revise'
              ? {
                  version: 1 as const,
                  requestId: request,
                  type: 'review.decide' as const,
                  proposalDigest: digest,
                  decision: action,
                }
              : capabilityRevision
                ? {
                    version: 1 as const,
                    requestId: request,
                    type: 'proposal.revise-capability' as const,
                    expectedDigest: digest,
                    args: parsedArgs!,
                    ...(parsedCitations !== undefined ? { citations: parsedCitations } : {}),
                  }
                : {
                    version: 1 as const,
                    requestId: request,
                    type: 'proposal.revise' as const,
                    expectedDigest: digest,
                    nextValue: revised,
                  };
      const value = await client.command(id, command);
      if (current !== generation.current) return;
      pendingAction.current = null;
      setCommandReceipt(value);
      setResult(null);
      setActionLocked(true);
      setMessage('Request accepted. Refresh task to check the result.');
      try {
        const saved = await client.commandResult(id, value.commandId);
        if (current === generation.current) setResult(saved);
      } catch (error) {
        if (current !== generation.current) return;
        if ((error as { status?: number })?.status === 401) disconnect(describe(error));
        else setMessage('Request accepted. Refresh task to check for a receipt.');
      }
    } catch (error) {
      if (current !== generation.current) return;
      if (
        (error as { status?: number })?.status &&
        (error as { status: number }).status < 500 &&
        ![408, 429].includes((error as { status: number }).status)
      )
        pendingAction.current = null;
      if ([403, 404, 409].includes((error as { status?: number })?.status || 0)) {
        clearRun();
        setActionLocked(true);
      }
      fail(error);
    } finally {
      if (current === generation.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }
  const review =
    snapshot?.terminal || snapshot?.definition === 'document-report@1'
      ? undefined
      : snapshot?.review;
  const reviewer = session?.principal.role === 'reviewer';
  const confirmed =
    snapshot?.outcome?.kind === 'effect-receipt' ? snapshot.outcome.receipt : undefined;
  const replay = events.map((event) => ({ ...event, ...replayPresentation(event.data) }));
  const traceId = replay.find((event) => event.traceId)?.traceId;
  return (
    <main className="sr-shell sr-scoped">
      <header>
        <a
          href={
            options.length || !builtins ? location.pathname + '?mode=scoped' : '/shared-run.html'
          }
        >
          isn<span className="sr-brand-apostrophe">’</span>t{' '}
          <span className="sr-brand-product">agent</span>
        </a>
        <span className="sr-header-label">Workspace</span>
      </header>
      <section className="sr-intro">
        <h1>
          {!session
            ? 'Welcome to your workspace'
            : reviewer
              ? 'Changes to review'
              : 'What would you like to do?'}
        </h1>
        <p>
          {!session
            ? 'Welcome. Connect to start work or help a colleague review a change.'
            : reviewer
              ? snapshot?.terminal
                ? 'Check the outcome below or choose another task to review.'
                : 'Open a task to check what will change. Only approve a revision you have reviewed.'
              : builtins
                ? 'Check a supplier notice against your records, or ask a colleague to approve a change.'
                : options.length
                  ? 'Choose a task below. You can return to a saved task to check its progress.'
                  : 'Open a saved task to check its progress.'}
        </p>
      </section>
      <p role="status" aria-live="polite">
        {message}
      </p>
      {!session ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <label htmlFor="access-token">Access token</label>
          <div className="sr-input">
            <input
              id="access-token"
              ref={tokenField}
              type="password"
              value={token}
              autoComplete="off"
              onChange={(e) => setToken(e.target.value)}
            />
            <button disabled={busy || !token} type="submit">
              Connect
            </button>
          </div>
          <p>Reloading this page requires you to connect again.</p>
        </form>
      ) : (
        <>
          <div className="sr-session">
            <div>
              <strong>{session.principal.actorId}</strong>
              <span>{reviewer ? 'Reviewing changes' : 'Starting tasks'}</span>
              <details>
                <summary>Account details</summary>
                <small>
                  {session.principal.tenantId} · {session.principal.role}
                </small>
              </details>
            </div>
            <button type="button" onClick={() => disconnect()}>
              Disconnect
            </button>
          </div>
          <div className="sr-workspace">
            <div className="sr-current">
              {!snapshot && actionLocked && runId(input) && (
                <button disabled={busy} type="button" onClick={() => void read(runId(input))}>
                  Refresh task
                </button>
              )}
              {snapshot && (
                <article className="sr-result">
                  <div className="sr-title">
                    <div>
                      <span className="sr-pill" data-status={snapshot.status}>
                        {taskStatus(snapshot.status)}
                      </span>
                      <h2>{configuredTaskTitle(submissions, snapshot) ?? taskName(snapshot)}</h2>
                    </div>
                    <button
                      disabled={busy}
                      type="button"
                      onClick={() => {
                        pending.current = null;
                        void read(snapshot.id);
                      }}
                    >
                      Refresh task
                    </button>
                  </div>
                  {review ? (
                    <p>
                      {reviewer
                        ? 'Check the proposed change below, then approve or reject this revision.'
                        : 'Waiting for another person to review this change. You can still revise it.'}
                    </p>
                  ) : !snapshot.terminal ? (
                    <p>Refresh task to check for the next step.</p>
                  ) : null}
                  <dl>
                    {review && (
                      <>
                        <div>
                          <dt>Revision</dt>
                          <dd>#{review.proposalRevision}</dd>
                        </div>
                        {review.kind === 'capability-review' ? (
                          <>
                            <div>
                              <dt>Action</dt>
                              <dd>
                                {configuredTaskTitle(submissions, snapshot) ??
                                  taskName({ definition: review.capability.id })}
                              </dd>
                            </div>
                            <div>
                              <dt>Tenant</dt>
                              <dd>{review.tenantId}</dd>
                            </div>
                            <div className="sr-wide">
                              <dt>What will change</dt>
                              <dd>
                                <Fields values={review.resource} />
                              </dd>
                            </div>
                            <div className="sr-wide">
                              <dt>Proposed changes</dt>
                              <dd>
                                <Fields values={review.args} />
                                <Sources citations={review.citations} />
                              </dd>
                            </div>
                          </>
                        ) : (
                          <>
                            <div>
                              <dt>Proposed value</dt>
                              <dd>{review.value}</dd>
                            </div>
                            <div>
                              <dt>Tenant / record</dt>
                              <dd>
                                {review.tenantId} / {review.recordId}
                              </dd>
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </dl>
                  {review?.kind === 'capability-review' && session.principal.role === 'runner' && (
                    <form
                      className="sr-report-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void act('revise');
                      }}
                    >
                      <label htmlFor="revised-args">Revised arguments (JSON object)</label>
                      <p>
                        {review.citations !== undefined
                          ? 'Arguments and their citation locators can be revised.'
                          : 'Only arguments can be revised.'}{' '}
                        The capability, resource and destination stay fixed.
                      </p>
                      <textarea
                        id="revised-args"
                        rows={6}
                        value={revisedArgs}
                        onChange={(e) => setRevisedArgs(e.target.value)}
                        aria-describedby="revision-args-status"
                        aria-invalid={!parseRevision(revisedArgs)}
                        disabled={busy || actionLocked}
                      />
                      <p id="revision-args-status">
                        {parseRevision(revisedArgs)
                          ? 'Arguments will be validated by the host.'
                          : 'Enter a valid JSON object of at most 8 KiB.'}
                      </p>
                      {review.citations !== undefined && (
                        <>
                          <label htmlFor="revised-citations">Revised citations (JSON array)</label>
                          <textarea
                            id="revised-citations"
                            rows={8}
                            value={revisedCitations}
                            onChange={(e) => setRevisedCitations(e.target.value)}
                            disabled={busy || actionLocked}
                            aria-describedby="revision-citations-status"
                            aria-invalid={!parseCitations(revisedCitations)}
                          />
                          <p id="revision-citations-status">
                            {parseCitations(revisedCitations)
                              ? 'Citation locators will be validated against pinned evidence by the host.'
                              : 'Enter 1–16 valid citation locators with a field, pinned reference, byte range and SHA-256.'}
                          </p>
                        </>
                      )}
                      <button
                        disabled={
                          busy ||
                          actionLocked ||
                          !parseRevision(revisedArgs) ||
                          (review.citations !== undefined && !parseCitations(revisedCitations))
                        }
                        type="submit"
                      >
                        Save revision
                      </button>
                    </form>
                  )}
                  {review?.kind === 'review' && session.principal.role === 'runner' && (
                    <form
                      className="sr-action"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void act('revise');
                      }}
                    >
                      <label htmlFor="revised">Revised value</label>
                      <div className="sr-input">
                        <input
                          id="revised"
                          maxLength={80}
                          value={revised}
                          onChange={(e) => setRevised(e.target.value)}
                        />
                        <button disabled={busy || actionLocked || !revised.trim()} type="submit">
                          Save revision
                        </button>
                      </div>
                    </form>
                  )}
                  {review && session.principal.role === 'reviewer' && (
                    <div className="sr-action">
                      <p>Your decision applies only to revision #{review.proposalRevision}.</p>
                      <div className="sr-review-actions">
                        <button
                          disabled={busy || actionLocked}
                          type="button"
                          onClick={() => void act('approve')}
                        >
                          Approve revision
                        </button>
                        <button
                          disabled={busy || actionLocked}
                          type="button"
                          className="sr-reject"
                          onClick={() => void act('reject')}
                        >
                          Reject revision
                        </button>
                      </div>
                    </div>
                  )}
                  {cancelDigest && (
                    <div className="sr-action sr-cancel">
                      <button
                        type="button"
                        className="sr-reject"
                        disabled={busy || actionLocked}
                        onClick={() => void act('cancel')}
                      >
                        Cancel task
                      </button>
                    </div>
                  )}
                  {snapshot.contentRetired && (
                    <p role="status">
                      Report content retired. Run status and audit history remain available.
                    </p>
                  )}
                  {snapshot.outcome?.kind === 'module-report' ? (
                    <section className="sr-report-outcome" aria-label="Report results">
                      <h3>Report results</h3>
                      <Fields values={snapshot.outcome.report.output} />
                      <Sources citations={snapshot.outcome.report.citations} />
                    </section>
                  ) : snapshot.outcome?.kind === 'document-report' ? (
                    <ReportOutcome
                      report={snapshot.outcome.report}
                      proposeValue={
                        builtins && session.principal.role === 'runner' && !busy
                          ? (value) => {
                              setProposed(value);
                              setSubmittedValue(null);
                              proposedField.current?.focus();
                            }
                          : undefined
                      }
                    />
                  ) : (
                    snapshot.outcome && (
                      <>
                        <h3>
                          {snapshot.outcome.kind === 'unknown'
                            ? 'Original workflow outcome'
                            : 'What happened'}
                        </h3>
                        <p>
                          {snapshot.outcome.kind === 'effect-receipt'
                            ? confirmed
                              ? 'The approved change has been confirmed.'
                              : 'No receipt is available.'
                            : snapshot.outcome.kind === 'unknown'
                              ? 'Unknown'
                              : snapshot.outcome.reason === 'review_rejected'
                                ? 'The reviewer declined this change.'
                                : refusalLabel(snapshot.outcome.reason)}
                        </p>
                        {confirmed && <ReceiptSummary receipt={confirmed} />}
                      </>
                    )
                  )}
                  {reconciliation && (
                    <section className="sr-reconciliation" aria-label="Receipt reconciliation">
                      <h3>Check for a receipt</h3>
                      <p>
                        Check whether the destination saved this change without sending it again.
                        The original outcome will stay unknown.
                      </p>
                      <p aria-live="polite">
                        {attempt?.result
                          ? reconciliationLabels[attempt.result.status]
                          : attempt
                            ? lookupPending
                              ? 'Receipt lookup pending.'
                              : 'Lookup deadline passed without a recorded result.'
                            : 'No receipt lookup recorded.'}
                      </p>
                      {attempt?.result?.status === 'receipt_found' && (
                        <ReceiptSummary receipt={attempt.result.receipt} />
                      )}
                      <div className="sr-review-actions">
                        {session.principal.role === 'reviewer' &&
                          attempt?.result?.status !== 'receipt_found' && (
                            <button
                              type="button"
                              disabled={busy || actionLocked || lookupPending}
                              onClick={() => void act('reconcile')}
                            >
                              {attempt ? 'Retry receipt lookup' : 'Look up destination receipt'}
                            </button>
                          )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void read(snapshot.id)}
                        >
                          Refresh reconciliation
                        </button>
                      </div>
                    </section>
                  )}
                  <p>
                    <a
                      href={
                        location.pathname + '?mode=scoped&run=' + encodeURIComponent(snapshot.id)
                      }
                    >
                      Link to this task
                    </a>
                  </p>
                </article>
              )}
              {(snapshot || receipt || commandReceipt) && (
                <details key={snapshot?.id} className="sr-technical">
                  <summary>
                    Technical details
                    {snapshot
                      ? ' · ' + events.length + (events.length === 1 ? ' event' : ' events')
                      : ''}
                  </summary>
                  {snapshot && (
                    <section className="sr-result">
                      <h2>Run snapshot</h2>
                      <dl>
                        <div>
                          <dt>Status</dt>
                          <dd>{snapshot.status}</dd>
                        </div>
                        {snapshot.recovery && (
                          <div>
                            <dt>Workflow recovery</dt>
                            <dd>
                              {snapshot.recovery.status.replaceAll('_', ' ')} ·{' '}
                              {snapshot.recovery.attempts} checks
                            </dd>
                            {snapshot.recovery.reason && (
                              <p>{snapshot.recovery.reason.replaceAll('_', ' ').toLowerCase()}</p>
                            )}
                          </div>
                        )}
                        <div>
                          <dt>Run</dt>
                          <dd className="sr-id">{snapshot.id}</dd>
                        </div>
                        {snapshot.operationId && (
                          <div>
                            <dt>Operation</dt>
                            <dd className="sr-id">{snapshot.operationId}</dd>
                          </div>
                        )}
                        {review && (
                          <div className="sr-wide">
                            <dt>Snapshot digest</dt>
                            <dd className="sr-id">{review.proposalDigest}</dd>
                          </div>
                        )}
                        {review?.kind === 'capability-review' && (
                          <>
                            <div className="sr-wide">
                              <dt>Capability</dt>
                              <dd>{review.capability.id}</dd>
                            </div>
                            <div className="sr-wide">
                              <dt>Capability digest</dt>
                              <dd className="sr-id">{review.capability.digest}</dd>
                            </div>
                            <div className="sr-wide">
                              <dt>Destination binding digest</dt>
                              <dd className="sr-id">{review.destinationBindingDigest}</dd>
                            </div>
                            <div className="sr-wide">
                              <dt>Resource</dt>
                              <dd>
                                <pre role="group" aria-label="Reviewed resource">
                                  {JSON.stringify(review.resource, null, 2)}
                                </pre>
                              </dd>
                            </div>
                            <div className="sr-wide">
                              <dt>Arguments</dt>
                              <dd>
                                <pre role="group" aria-label="Reviewed arguments">
                                  {JSON.stringify(review.args, null, 2)}
                                </pre>
                              </dd>
                            </div>
                            {review.citations && (
                              <div className="sr-wide">
                                <dt>Reviewed argument citations</dt>
                                <dd>
                                  <section aria-label="Reviewed argument citations">
                                    <ul>
                                      {review.citations.map((citation, index) => (
                                        <li key={index}>
                                          <strong>{citation.field}</strong>
                                          <dl>
                                            <div>
                                              <dt>Source version</dt>
                                              <dd>
                                                {citation.reference.sourceId} ·{' '}
                                                {citation.reference.revision}
                                              </dd>
                                            </div>
                                            <div>
                                              <dt>UTF-8 byte range</dt>
                                              <dd>
                                                {citation.startByte}–{citation.endByte} (end
                                                exclusive)
                                              </dd>
                                            </div>
                                            <div className="sr-wide">
                                              <dt>Range SHA-256</dt>
                                              <dd className="sr-id">{citation.sha256}</dd>
                                            </div>
                                          </dl>
                                        </li>
                                      ))}
                                    </ul>
                                  </section>
                                </dd>
                              </div>
                            )}
                            {review.evidence && (
                              <>
                                <div className="sr-wide">
                                  <dt>Evidence context digest</dt>
                                  <dd className="sr-id">{review.contextDigest}</dd>
                                </div>
                                <div className="sr-wide">
                                  <dt>Evidence references</dt>
                                  <dd>
                                    <pre role="group" aria-label="Reviewed evidence references">
                                      {JSON.stringify(review.evidence, null, 2)}
                                    </pre>
                                  </dd>
                                </div>
                              </>
                            )}
                          </>
                        )}
                        {snapshot.outcome?.kind === 'document-report' && (
                          <>
                            <div className="sr-wide">
                              <dt>Source digest</dt>
                              <dd className="sr-id">{snapshot.outcome.report.sourceDigest}</dd>
                            </div>
                            {'recordEvidence' in snapshot.outcome.report && (
                              <div className="sr-wide">
                                <dt>Record evidence digest</dt>
                                <dd className="sr-id">
                                  {snapshot.outcome.report.recordEvidence.digest}
                                </dd>
                              </div>
                            )}
                          </>
                        )}
                      </dl>
                      {snapshot.outcome?.kind === 'module-report' && (
                        <section className="sr-report-outcome" aria-label="Module report">
                          <h3 className="sr-evidence-text">{snapshot.outcome.report.module.id}</h3>
                          <dl>
                            <div className="sr-wide">
                              <dt>Source digest</dt>
                              <dd className="sr-id">{snapshot.outcome.report.sourceDigest}</dd>
                            </div>
                            {snapshot.outcome.report.contextDigest && (
                              <div className="sr-wide">
                                <dt>Evidence context digest</dt>
                                <dd className="sr-id">{snapshot.outcome.report.contextDigest}</dd>
                              </div>
                            )}
                          </dl>
                          {snapshot.outcome.report.evidence && (
                            <pre role="group" aria-label="Versioned evidence references">
                              {JSON.stringify(snapshot.outcome.report.evidence, null, 2)}
                            </pre>
                          )}
                          <pre role="group" aria-label="Validated module result">
                            {JSON.stringify(snapshot.outcome.report.output, null, 2)}
                          </pre>
                          {snapshot.outcome.report.citations && (
                            <section aria-label="Evidence citations">
                              <h3>Evidence citations</h3>
                              <p>Verified source locations for report fields.</p>
                              <dl>
                                <div className="sr-wide">
                                  <dt>Citations digest</dt>
                                  <dd className="sr-id">
                                    {snapshot.outcome.report.citationsDigest}
                                  </dd>
                                </div>
                              </dl>
                              <ul>
                                {snapshot.outcome.report.citations.map((citation, index) => (
                                  <li key={index}>
                                    <strong>{citation.field}</strong>
                                    <dl>
                                      <div>
                                        <dt>Source version</dt>
                                        <dd>
                                          {citation.reference.sourceId} ·{' '}
                                          {citation.reference.revision}
                                        </dd>
                                      </div>
                                      <div>
                                        <dt>UTF-8 byte range</dt>
                                        <dd>
                                          {citation.startByte}–{citation.endByte} (end exclusive)
                                        </dd>
                                      </div>
                                      <div className="sr-wide">
                                        <dt>Range SHA-256</dt>
                                        <dd className="sr-id">{citation.sha256}</dd>
                                      </div>
                                    </dl>
                                  </li>
                                ))}
                              </ul>
                            </section>
                          )}
                        </section>
                      )}
                      {reconciliation && (
                        <dl>
                          <div className="sr-wide">
                            <dt>Proposal digest</dt>
                            <dd className="sr-id">{reconciliation.proposalDigest}</dd>
                          </div>
                          {attempt && (
                            <>
                              <div className="sr-wide">
                                <dt>Lookup command</dt>
                                <dd className="sr-id">{attempt.commandId}</dd>
                              </div>
                              <div>
                                <dt>Lookup deadline</dt>
                                <dd>
                                  {new Date(attempt.expiresAt).toLocaleString(undefined, {
                                    year: 'numeric',
                                    month: 'short',
                                    day: 'numeric',
                                    hour: 'numeric',
                                    minute: '2-digit',
                                    second: '2-digit',
                                    timeZoneName: 'short',
                                  })}
                                </dd>
                              </div>
                            </>
                          )}
                        </dl>
                      )}
                      {attempt?.result?.status === 'receipt_found' && (
                        <ReceiptFields
                          receipt={attempt.result.receipt}
                          label="Reconciled destination receipt"
                        />
                      )}
                      {confirmed && (
                        <ReceiptFields receipt={confirmed} label="Destination receipt" />
                      )}
                    </section>
                  )}
                  {receipt && (
                    <section className="sr-result">
                      <h2>Run receipt</h2>
                      <pre>{JSON.stringify(receipt, null, 2)}</pre>
                    </section>
                  )}
                  {commandReceipt && (
                    <section className="sr-result">
                      <h2>Command receipt</h2>
                      <pre>{JSON.stringify(commandReceipt, null, 2)}</pre>
                      {result && (
                        <>
                          <h3>Persisted command result</h3>
                          <pre>{JSON.stringify(result, null, 2)}</pre>
                        </>
                      )}
                    </section>
                  )}
                  {snapshot && (
                    <section className="sr-result">
                      <h2>Persisted replay</h2>
                      {traceId && (
                        <p className="sr-trace">
                          Trace ID <span className="sr-id">{traceId}</span>
                        </p>
                      )}
                      {events.length ? (
                        <ol className="sr-events">
                          {replay.map((event, index) => (
                            <li key={index}>
                              <strong>
                                {event.event}
                                {event.id ? ' #' + event.id : ''}
                              </strong>
                              <p>{event.label}</p>
                              {event.occurredAt && (
                                <time dateTime={event.occurredAt.toISOString()}>
                                  {event.occurredAt.toLocaleString(undefined, {
                                    year: 'numeric',
                                    month: 'short',
                                    day: 'numeric',
                                    hour: 'numeric',
                                    minute: '2-digit',
                                    second: '2-digit',
                                    timeZoneName: 'short',
                                  })}
                                </time>
                              )}
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <p>No persisted events received yet.</p>
                      )}
                    </section>
                  )}
                </details>
              )}
              {builtins && session.principal.role === 'runner' && (
                <form
                  className="sr-report-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit('document-report');
                  }}
                >
                  <h2>Check a supplier notice</h2>
                  <p>
                    See if a supplier’s notice agrees with your record. Enter the notice details
                    below or use an example.
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    className="sr-example-button"
                    onClick={() => {
                      setSourceId('supplier-notice');
                      setSourceText('Record: record-001\nObserved value: 12 boxes');
                    }}
                  >
                    Use an example notice
                  </button>
                  <label htmlFor="source-id">Notice name</label>
                  <input
                    id="source-id"
                    maxLength={80}
                    required
                    disabled={busy}
                    value={sourceId}
                    onChange={(e) => setSourceId(e.target.value)}
                  />
                  <label htmlFor="source-text">What the notice says</label>
                  <textarea
                    id="source-text"
                    rows={4}
                    maxLength={4096}
                    required
                    disabled={busy}
                    value={sourceText}
                    placeholder={'Record: record-001\nObserved value: …'}
                    onChange={(e) => setSourceText(e.target.value)}
                  />
                  <button type="submit" disabled={busy || !validReportSource}>
                    Check notice
                  </button>
                </form>
              )}
              {builtins && session.principal.role === 'runner' && (
                <form
                  className="sr-action sr-report-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit('synthetic-update');
                  }}
                >
                  <h2>Ask for a record change</h2>
                  <p>
                    Send a new value to a colleague for approval. Your record changes after the
                    approved action completes.
                  </p>
                  <label htmlFor="proposed">Proposed value</label>
                  <div className="sr-input">
                    <input
                      id="proposed"
                      ref={proposedField}
                      placeholder="Enter the new value"
                      maxLength={80}
                      value={proposed}
                      onChange={(e) => setProposed(e.target.value)}
                    />
                    <button
                      disabled={busy || !proposed.trim() || proposed === submittedValue}
                      type="submit"
                    >
                      Send for review
                    </button>
                  </div>
                </form>
              )}
              {session.principal.role === 'runner' &&
                options.map((option, index) => (
                  <form
                    className="sr-report-form"
                    key={option.key}
                    aria-labelledby={`${submissionHeadingId}-${index}`}
                    onSubmit={(event) => {
                      event.preventDefault();
                      void submit(option);
                    }}
                  >
                    <h2 id={`${submissionHeadingId}-${index}`}>
                      {option.form.title ??
                        (option.form.workflow === 'document-report'
                          ? taskName({ definition: option.form.module.id })
                          : option.form.label)}
                    </h2>
                    {option.form.description && <p>{option.form.description}</p>}
                    <p>
                      {option.form.workflow === 'document-report'
                        ? 'Submit a read-only report. No records will change.'
                        : 'Another person must approve this change.'}
                    </p>
                    <label>
                      {option.form.label}
                      <input
                        required
                        disabled={busy}
                        maxLength={option.maxLength}
                        value={drafts[option.key] ?? ''}
                        onChange={(event) => {
                          const text = event.currentTarget.value;
                          setDrafts((prev) => ({ ...prev, [option.key]: text }));
                        }}
                      />
                    </label>
                    <button type="submit" disabled={busy || !drafts[option.key]?.trim()}>
                      {option.form.workflow === 'document-report'
                        ? 'Run report'
                        : 'Send for review'}
                    </button>
                  </form>
                ))}
            </div>
            <section className="sr-run-list" aria-label="Available tasks" aria-busy={listBusy}>
              <div className="sr-title">
                <h2>{session.principal.role === 'runner' ? 'Your tasks' : 'Team tasks'}</h2>
                <button
                  type="button"
                  disabled={listBusy || !client}
                  onClick={() => client && void listRuns(client)}
                >
                  Refresh tasks
                </button>
              </div>
              <p aria-live="polite">{listMessage}</p>
              {runs.length === 0 && !listBusy && (
                <p>Work you start or review will appear here, so you can come back to it.</p>
              )}
              {runs.length > 0 && (
                <ul aria-label="Task list">
                  {runs.map((run) => (
                    <li key={run.id}>
                      <button
                        type="button"
                        disabled={busy}
                        data-run-id={run.id}
                        aria-current={snapshot?.id === run.id ? 'true' : undefined}
                        onClick={() => {
                          pending.current = null;
                          setReceipt(null);
                          void read(run.id);
                        }}
                      >
                        <span>
                          <strong>
                            {configuredTaskTitle(
                              submissions,
                              snapshot?.id === run.id ? snapshot : run,
                            ) ?? taskName(run)}
                          </strong>{' '}
                          · {taskStatus(snapshot?.id === run.id ? snapshot.status : run.status)}
                          {(snapshot?.id === run.id
                            ? snapshot.contentRetired
                            : run.contentRetired) && ' · Content retired'}
                        </span>
                        {snapshot?.id === run.id && <span className="sr-index">Selected</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {nextCursor && (
                <button
                  type="button"
                  disabled={listBusy || !client}
                  onClick={() => client && void listRuns(client, nextCursor)}
                >
                  Load more tasks
                </button>
              )}
              <form
                className="sr-open"
                onSubmit={(e) => {
                  e.preventDefault();
                  const id = runId(input);
                  if (!id) {
                    clearRun();
                    pending.current = null;
                    setMessage('Paste a valid task link or task ID.');
                    return;
                  }
                  pending.current = null;
                  setReceipt(null);
                  void read(id);
                }}
              >
                <label htmlFor="open-run">Task link</label>
                <div className="sr-input">
                  <input
                    id="open-run"
                    ref={runField}
                    value={snapshot?.id === input ? '' : input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="Paste a shared link"
                  />
                  <button disabled={busy} type="submit">
                    Open task
                  </button>
                </div>
              </form>
            </section>
          </div>
        </>
      )}
    </main>
  );
}
