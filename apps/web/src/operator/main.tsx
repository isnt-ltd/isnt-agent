import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OperatorConsole, createMockOperatorClient } from '@isnt/web/operator';
import '@isnt/web/operator.css';
import './demo.css';
let storage: Storage | undefined;
try { storage = localStorage; } catch { /* The demo works in memory; feedback cannot survive reload. */ }
function DemoOperator() {
  const [role, setRole] = useState<'reviewer' | 'observer'>('reviewer');
  const client = useMemo(() => createMockOperatorClient({ storage, role }), [role]);
  return <>{!storage && <p role="status">Browser storage is unavailable. This synthetic demo is temporary.</p>}<OperatorConsole key={role} client={client} headerActions={<div className="io-demo-role"><label htmlFor="io-demo-role">Demo role</label><select id="io-demo-role" value={role} onChange={event => setRole(event.target.value as 'reviewer' | 'observer')}><option value="reviewer">Reviewer (synthetic)</option><option value="observer">Observer (read-only)</option></select></div>} /></>;
}
createRoot(document.getElementById('operator-root')!).render(<StrictMode><DemoOperator /></StrictMode>);
