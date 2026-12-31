# Isn’t Agent web workspace

Portable React components and a small Vite application. No Next.js, provider SDK, external font request, or model call exists in this package. The default page talks to the local Node API. `/?demo=mock` uses a synthetic fetch adapter with the same JSON and SSE boundary, so it also works when the server is absent.

## Run and verify

Use the root workspace install and lockfile; this workstream does not maintain another lockfile.

```sh
npm run dev --workspace @isnt/web
npm run typecheck --workspace @isnt/web
npm test --workspace @isnt/web
npm run build --workspace @isnt/web
```

Vite binds to `127.0.0.1:5173` and proxies `/api` to `127.0.0.1:3001`. Override the target with `VITE_API_PROXY_TARGET`. The repository root owns Dockerfile, compose and nginx. Its web target serves this package’s `dist`, and nginx forwards `/api` to `server:3001` with buffering disabled. Use the root compose web port (currently 8088); there is no second web Docker configuration here.

`VITE_CHAT_ENABLED=false` removes the chat workspace before the session hook mounts. `VITE_REVIEW_ENABLED=false` hides review decisions in this client while leaving a required review visible and on hold. These are build-time Vite flags. Backend `REVIEW_ENABLED` is authoritative for whether review is required/enabled; hiding client controls never approves anything. The synthetic demo exposes checkboxes for testing both UI boundaries.

Synthetic inputs: `[disconnect]` forces one stream drop after event 2, `[review]` asks for a human decision, and `[fail]` returns a terminal error. These markers belong to the demo adapter; server-specific synthetic scenarios are documented by the server package.

## Embed in another React app

```tsx
import { AgentWorkspace, createHttpClient, createBrowserSessionStorage } from '@isnt/web';
import '@isnt/web/styles.css';

// Stable instances. Change the component key when replacing either dependency.
const client = createHttpClient({ baseUrl: '/api' });
const storage = createBrowserSessionStorage('my-agent.session.v1');

export function App() {
  return (
    <div style={{ height: '100dvh' }}>
      <AgentWorkspace client={client} storage={storage} chatEnabled reviewEnabled />
    </div>
  );
}
```

`src/index.ts` also exports the HTTP client, framework-independent session controller, parser, storage adapter, types, and `useAgentSession`. This is a source workspace export; the host must compile TypeScript/TSX. `dist` is the demo application build, not a published component library bundle. Component styles are scoped to `ia-` classes; page/root resets are in the demo-only stylesheet.

The controller is initialized once per mount and tolerates React Strict Mode effect cleanup/remount. Keep injected client and storage references stable. A host can inject a different `AgentClient` or `SessionStorage` without using Vite. Optional `cancelTurn` and `resolveReview` capabilities determine which actions are offered. The HTTP client implements the current server endpoints; a host with an external reviewer can omit `resolveReview` and still display blocked work.

## Session and stream contract

- `POST /api/sessions` sends `{}` and receives `{id}`.
- `GET /api/sessions/:id` returns `{id, turns:[{id, requestId, message, status, output, review?}]}`. A review has `{id,status}`. The boundary normalizes server `awaiting_review` to client `review_required` and `failed` to `error`.
- `POST /api/sessions/:id/turns` sends `{message,requestId}` and receives `{id}`. The same request ID and message must return the original turn. The UI caps messages at 3000 UTF-16 code units to remain below the server’s 16 KiB JSON body limit, including multibyte text.
- `GET /api/turns/:id/events?after=N` returns `text/event-stream` with monotonic, per-turn numeric `id`, named `event`, and JSON object `data` fields. Supported events are `delta {text}`, `completed {status,output?}`, `error {message}`, and `review_required {reviewId,summary}`. The client also accepts the original proposed review payload `{id,reason}`.
- `POST /api/turns/:id/cancel` sends `{}`. The UI refreshes server history before showing a confirmed cancellation. A racing completed response remains completed.
- `POST /api/turns/:id/review` sends `{decision:'approve'|'reject',requestId}`. Review IDs equal their turn ID in this server. After a confirmed decision, history is refreshed and a queued/running turn resumes streaming.

A browser saves a session reference, an uncertain message submission, and an uncertain review decision. Transcript history lives on the server. This is local session restoration, with no authentication or identity claim. The storage key is isolated from the mock demo, and the demo’s synthetic database has a separate key. Browser-storage failures are visible and fall back to the current in-memory session; reload persistence is then unavailable.

A request ID is saved before POST. An uncertain send can be retried with the same ID. After reload, a matching persisted turn clears the pending send without creating another turn. Review retries also persist and reuse their original request ID, including after reload. Pending review blocks another turn.

Within a mounted view, each applied SSE event advances the cursor only after its payload is applied. Reconnect issues another GET with `after=lastAppliedId`; replayed IDs are ignored. A connection drop never repeats POST. On full reload, the current server snapshot has no atomic output/cursor pair, so active turns deliberately clear their partial snapshot output and replay from zero. This avoids appending old deltas twice. Hosts may supply `lastEventId` alongside output in an atomic snapshot to skip that reconstruction.

Historical review events can precede new approved response deltas during replay. They therefore end a stream only when the stream closes at review, while completed/error events terminate immediately. UTF-8 chunk boundaries, CR/LF/CRLF, multiline data, comments, BOM, and retry-only controls are handled. Incomplete EOF frames are discarded for replay. Event frames have a 1 MB guard. Retry is bounded to six reconnects, with exponential backoff capped at 30 seconds, then the user can resume manually. HTTP 4xx (except 408/429), malformed JSON, invalid IDs and malformed known payloads fail visibly.

Pause updates closes only this browser’s stream. The interface says that the server may keep working, and Resume catches up from the cursor. Cancel turn invokes the server capability and confirms its persisted state. Content is rendered as text rather than raw HTML. Live response text does not imply permission to execute an action.

## Why React and Vite

The selection is a fit judgment for this starter kit, not a benchmark. The user asked for portable React components and excluded Next.js. The app currently needs one interactive surface, a separate Node API, and static local serving. [React documents Vite as a build-from-scratch option](https://react.dev/learn/build-a-react-app-from-scratch), while explicitly noting that the app then owns framework concerns such as data fetching, routing and server rendering. That ownership is acceptable here because session/stream behavior must be a portable client module. [Vite’s official guide](https://vite.dev/guide/) provides a React TypeScript template and static build workflow.

| Option                                                         | Fit for this project                                                                                                                                  | Revisit when                                                                 |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| React + Vite (selected)                                        | Direct React component exports and a small local demo; the Node API remains separate.                                                                 | The app grows beyond a single workspace.                                     |
| [React Router](https://reactrouter.com/start/modes)            | Data/framework modes can add routing, loaders and actions while retaining React. Extra structure for the current single screen.                       | Sessions/review queues need URL navigation and route-level data loading.     |
| [Vue](https://vuejs.org/guide/introduction.html)               | A progressive component framework; suitable for a Vue host, but would change the requested component interface.                                       | The embedding application already uses Vue.                                  |
| [Svelte](https://svelte.dev/docs/svelte/overview)              | A compiler-based component approach; would require a different host integration and authoring model.                                                  | A Svelte host or independently packaged custom element becomes the priority. |
| [Preact](https://preactjs.com/guide/v10/differences-to-react/) | A smaller React-like alternative with compatibility differences to validate. We have no measured size problem justifying another compatibility layer. | A measured embedded-widget budget warrants testing `preact/compat`.          |

Fetch-based SSE was chosen because the client explicitly owns abort, replay cursors, status errors and bounded reconnect. It follows the [MDN stream framing reference](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events). Native EventSource is a good simpler alternative when its built-in reconnect and request options fit the host. WebSockets would add a two-way channel that this POST + server-to-client event protocol does not need.

## Validation record

- 14 tests pass via `npm test --workspace @isnt/web`.
- TypeScript and `vite build` pass; the production bundle is generated locally.
- Browser entry-point tests used normal text entry and buttons, both `/?demo=mock` and `/` through Vite’s proxy to the real local server.
- Synthetic stream drop/replay completed with one copy of the response, and reloading restored the same session/history.
- A real local-server message survived reload. A real pending review survived reload, then continued to a completed response after Approve.
- Pause/resume and confirmed cancellation also passed through visible browser controls.
- Review controls off kept work blocked; chat off removed the conversation and composer, then chat on restored history.
- Desktop (1234×1055) and mobile (390×844) views were inspected. At mobile size the composer bottom equaled viewport height (844), and document width equaled viewport width (390). Transcript scroll, visible focus, wrapping, error text and review actions were checked without horizontal overflow or overlapping controls.

Pending broader verification: alternate browser engines, assistive-technology testing with a screen reader, and reconnect during a real database/server restart. No remote, deployment, provider call, secret, or real client record was used. Root integration owns compose lifecycle and its full-stack test record.

## Embed the scoped run workspace

Mount one workspace on a dedicated browser page served from the same origin as the scoped API. The host compiles TypeScript and React. The component reads the `run` query parameter and writes `?mode=scoped&run=…` when opening a run. Use a loopback origin for local development or a trusted HTTPS origin for the installed application.

```tsx
import { ScopedWorkspace, type ScopedSubmission } from '@isnt/web/scoped';
import '@isnt/web/scoped.css';

const submissions: ScopedSubmission[] = [
  {
    label: 'Region',
    title: 'Check the recorded region',
    description: 'Enter a region to see whether it matches the saved region.',
    workflow: 'document-report',
    module: regionPin,
    sourceId: 'region',
    maxLength: 32,
  },
  {
    label: 'Inventory note',
    title: 'Update the inventory note',
    description: 'Enter a new note for this asset.',
    workflow: 'reviewed-capability',
    capability: inventoryPin,
    maxLength: 80,
    buildInput: (note) => ({ resource: { assetId: 'asset-1' }, args: { note } }),
  },
];

export function RunsPage() {
  return <ScopedWorkspace builtins={false} submissions={submissions} />;
}
```

Supply the public `{ id, digest }` references from the [application SDK](../../docs/developers/application-sdk.md) through trusted host configuration. Adapt the resource and argument shapes to the registered capability. Keep secrets, connection settings and worker adapters out of the browser. The browser displays up to 16 uniquely labeled runner forms. Each takes one bounded text value (default 4,096 UTF-16 code units). Use an optional `title` (up to 80 characters) and `description` (up to 400 characters) to describe the action in users' language. These fields affect display only and never go on the wire. The workspace carries an unambiguous title over to persisted report tasks when the exact registered module pin matches, and to reviewed tasks when the snapshot includes the exact capability pin. Multiple forms for the same pin with different titles, or a task without the matching pin, use the existing task name. A report can include fixed evidence references. A deterministic, synchronous capability builder can also supply `evidence` and `citations` or throw on invalid input. Only the configured capability pin goes on the wire.

Without props, the stock update and document forms remain available. `builtins={false}` hides those forms. The service must authorize every submission, revision and review independently. A lost admission response retains the request ID for an identical retry in the same tab. The workspace stores the retry ID under a fingerprint of the principal and input. It keeps the bearer token in memory. An accepted submission opens the persisted run. Use **Refresh task** to see an updated snapshot and replay. The existing review, cancellation and receipt controls apply to application jobs.

The example launcher can set `VITE_ISNT_EXAMPLE_REGION_PIN` at build time to the JSON reference for `region-check@1`. An absent or empty value retains the stock page. The example accepts no URL-supplied module pins.

Run `npm run test:scoped-workspace -w @isnt/web` with the installed Playwright Chromium browser to exercise the public imports, forms, retries, denials and reviewer view against intercepted HTTP responses. The full disposable service journey remains `npm run test:scoped-browser`.
