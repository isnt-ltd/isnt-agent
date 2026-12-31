import { AgentWorkspace, type AgentWorkspaceProps } from '@isntltd/react';
import {
  createBrowserSessionStorage,
  createHttpClient,
  type AgentClient,
} from '@isntltd/react/client';
import {
  OperatorConsole,
  ReviewPanel,
  type OperatorClient,
  type ReviewPanelProps,
} from '@isntltd/react/operator';
import { ScopedWorkspace, type ScopedSubmission } from '@isntltd/react/scoped';
import '@isntltd/react/styles.css';
import '@isntltd/react/operator.css';
import '@isntltd/react/scoped.css';

const client: AgentClient = createHttpClient();
const storage = createBrowserSessionStorage();
const submissions: ScopedSubmission[] = [
  {
    workflow: 'document-report',
    module: { id: 'document-check@1', digest: 'a'.repeat(64) },
    sourceId: 'document',
    label: 'Document check',
  },
];
const chatProps: AgentWorkspaceProps = { client, storage };

export function App({ operator, review }: { operator: OperatorClient; review: ReviewPanelProps }) {
  return (
    <>
      <AgentWorkspace {...chatProps} />
      <OperatorConsole client={operator} />
      <ReviewPanel {...review} />
      <ScopedWorkspace builtins={false} submissions={submissions} />
    </>
  );
}
