import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AgentWorkspace, createBrowserSessionStorage, createHttpClient } from './index.ts';
import { createMockFetch } from './client/mock.ts';
import './styles.css';
import './demo.css';

const env = (import.meta as ImportMeta & { env: Record<string, string | undefined> }).env;
const synthetic = new URLSearchParams(location.search).get('demo') === 'mock';
let browserStorage: Storage | undefined;
try { browserStorage = localStorage; } catch { /* Controller reports unavailable persistence. */ }
const client = createHttpClient(synthetic ? { fetch: createMockFetch({ storage: browserStorage, toolsEnabled: env.VITE_TOOLS_ENABLED !== 'false' }) } : {});
const storage = createBrowserSessionStorage(synthetic ? 'isnt-agent.mock-session.v1' : 'isnt-agent.session.v1');
function Demo() {
  const [chat, setChat] = useState(env.VITE_CHAT_ENABLED !== 'false');
  const [review, setReview] = useState(env.VITE_REVIEW_ENABLED !== 'false');
  return <><div className="ia-demo-controls"><span>{synthetic ? 'Synthetic demo · no network or model calls' : 'Local server · no model key needed'}</span><div>{synthetic && <><label><input type="checkbox" checked={chat} onChange={event => setChat(event.target.checked)} />Chat</label><label><input type="checkbox" checked={review} onChange={event => setReview(event.target.checked)} />Review controls</label></>}<a href="/operator.html">Synthetic operator preview</a><a href={synthetic ? '/' : '/?demo=mock'}>{synthetic ? 'Use local server' : 'Try synthetic demo'}</a></div></div><AgentWorkspace client={client} storage={storage} chatEnabled={chat} reviewEnabled={review} toolsEnabled={env.VITE_TOOLS_ENABLED !== 'false'} /></>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><Demo /></StrictMode>);
