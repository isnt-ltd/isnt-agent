import { createRoot } from 'react-dom/client';
import { ScopedWorkspace } from '@isnt/web/scoped';
import '@isnt/web/scoped.css';
createRoot(document.getElementById('shared-run-root')!).render(
  <ScopedWorkspace
    builtins={false}
    submissions={[
      {
        label: 'Update',
        title: 'Update the inventory note',
        description: 'Enter a new note for this asset.',
        workflow: 'reviewed-capability',
        capability: { id: 'update@1', digest: 'b'.repeat(64) },
        buildInput(text) {
          return { resource: { id: 'asset' }, args: { note: text } };
        },
      },
    ]}
  />,
);
