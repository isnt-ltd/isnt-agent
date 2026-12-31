# Isn't Agent for React

Install the workspaces and clients in a React 19.2 or later React 19 application.

```sh
npm install @isntltd/react react@^19.2 react-dom@^19.2
```

Import the CSS for each workspace you mount. A browser build tool such as Vite loads the styles and
copies the scoped workspace’s locally hosted fonts and mark into its output.

## Streaming chat

Mount the teaching-session workspace against a compatible HTTP endpoint. Keep the client and
storage instances stable for the lifetime of the component.

```tsx
import { AgentWorkspace, createBrowserSessionStorage, createHttpClient } from '@isntltd/react';
import '@isntltd/react/styles.css';

const client = createHttpClient({ baseUrl: '/api' });
const storage = createBrowserSessionStorage('my-agent.session.v1');

export function Chat() {
  return (
    <main style={{ height: '100dvh' }}>
      <AgentWorkspace client={client} storage={storage} title="Support agent" reviewEnabled />
    </main>
  );
}
```

The HTTP client expects the teaching session and turn endpoints, including the per-turn SSE route.
The session controller reconnects from its last applied event, and browser storage retains the
session reference and uncertain request IDs. You can supply your own `AgentClient` and
`SessionStorage`. Start a new mount if you replace either. Use `@isntltd/react/client` to import
the controller, HTTP client, SSE utilities and types without loading components. The host owns
authentication and review policy. Setting `reviewEnabled={false}` hides client decision controls
and leaves pending work on hold.

## Operator console and review panel

```tsx
import { OperatorConsole, type OperatorClient } from '@isntltd/react/operator';
import '@isntltd/react/operator.css';

export function Operations({ client }: { client: OperatorClient }) {
  return <OperatorConsole client={client} />;
}
```

Implement `OperatorClient` against your host's operator service. It supplies the workspace snapshot,
lookup results and decision receipts. The host authenticates the reviewer, checks the exact review
revision and authorizes the decision. The operator entry also exports `ReviewPanel`,
`ComparisonViewer`, `FieldEditor`, `LookupInput` and the associated types.

## Scoped runs

```tsx
import { ScopedWorkspace, type ScopedSubmission } from '@isntltd/react/scoped';
import '@isntltd/react/scoped.css';

export function Runs({ submissions }: { submissions: readonly ScopedSubmission[] }) {
  return <ScopedWorkspace builtins={false} submissions={submissions} />;
}
```

Mount the scoped workspace on a dedicated browser page on the same origin as the scoped run API.
In a server-rendered app, use your framework's client-only rendering option for this page. The
workspace reads the URL during its initial render and opens runs using the `run` query parameter.
It connects through the scoped API and keeps the operator's bearer credential in memory.

Supply submission definitions with the registered module or capability `{ id, digest }` pin from
your host configuration. `builtins={false}` shows your submitted form definitions after an
authorized runner connects. The scoped service owns run admission, authorization and durable
execution. The typed scoped HTTP client is available from `@isntltd/contracts/shared-run`.

See the [framework integration guides](https://github.com/isnt-ltd/isnt-agent/tree/main/docs)
for the API and application setup.
