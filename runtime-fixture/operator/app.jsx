import React,{useEffect,useState} from 'react';
import{createRoot}from'react-dom/client';
import{operatorClient}from'./client.mjs';
import './style.css';
const client=operatorClient(),params=new URLSearchParams(location.search),batch=params.get('batch');
const names={ready:'Ready for review',needs_evidence:'Needs evidence',outcome_unknown:'Outcome unknown',completed:'Completed',reconciled:'Reconciled',rejected:'Stopped',processing:'Processing'};
const seconds=ms=>`${Math.max(0,Math.round(ms/1000))}s`;
function App(){
  const[data,setData]=useState({items:[],metrics:{}}),[selected,setSelected]=useState(null),[connected,setConnected]=useState(true),[pending,setPending]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState(''),[opened,setOpened]=useState(0);
  async function refresh(){try{const next=await client.inbox(batch);setData(next);setError('');setSelected(old=>old??next.items.find(x=>x.id===params.get('item'))??null);}catch{setError('Connection unavailable. Reconnect to check the saved case.');}}
  useEffect(()=>{if(!connected)return;refresh();const timer=setInterval(refresh,1500);return()=>clearInterval(timer);},[connected]);
  const latest=data.items.find(x=>x.id===selected?.id),stale=selected&&latest&&JSON.stringify(selected.expected)!==JSON.stringify(latest.expected);
  function select(row){setSelected(row);setOpened(performance.now());setNotice('');const url=new URL(location);url.searchParams.set('item',row.id);history.replaceState(null,'',url);}
  async function act(action){setPending(true);setNotice('Decision recorded; checking the saved outcome…');try{const result=await client.command(selected,action,{observedForMs:Math.max(0,performance.now()-opened)});setNotice(result.status==='rejected'?'This decision was stopped ('+result.reason.replaceAll('_',' ')+'). Review the latest version.':result.reason.replaceAll('_',' ')+'.');await refresh();}catch(e){setNotice(e.message.replaceAll('_',' ')+'. Refresh before trying again.');}finally{setPending(false);}}
  const metrics=data.metrics??{};
  return <><header><div className="brand">Isn't Agent</div><span className="sample">Synthetic operator exercise</span><button className="connection" onClick={()=>setConnected(v=>!v)}>{connected?'Disconnect':'Reconnect'}</button></header>
  <main><div className="intro"><h1>Operator inbox</h1><p>See the evidence. Take the next safe action.</p><span className="live">{connected?'Connected · changes refresh automatically':'Disconnected · actions paused'}</span></div>
  {error&&<p role="alert" className="warning">{error}</p>}
  <div className="workspace"><nav aria-label="Cases"><h2>Cases <span>{data.items.length}</span></h2>{!data.items.length&&<p className="empty">No synthetic cases loaded. Use the documented local seed command.</p>}{data.items.map(row=><button key={row.id} className={'row '+(selected?.id===row.id?'selected':'')} onClick={()=>select(row)}><span className={'status '+row.state}>{names[row.state]??row.state}</span><strong>{row.title}</strong><span>{row.owner}</span><small>{row.nextAction}</small></button>)}</nav>
  <section className="detail" aria-label="Case detail">{!selected?<div className="empty"><h2>Select a case</h2><p>Its evidence, owner and next action will appear here.</p></div>:<>
    <span className={'status '+selected.state}>{names[selected.state]??selected.state}</span><h2>{selected.title}</h2><p className="owner">Owner: <strong>{selected.owner}</strong></p>
    {stale&&<div role="status" className="warning"><strong>This case changed.</strong><p>Review the latest version before deciding.</p><button onClick={()=>select(latest)}>Review latest version</button></div>}
    <h3>Evidence</h3><ul className="evidence">{selected.evidence.map((e,i)=><li key={i}>{e}</li>)}</ul><p className="revision">Document revision {selected.inputRevision} · Proposal revision {selected.proposalRevision}</p>
    <h3>Proposed update</h3><blockquote>{selected.proposedValue}</blockquote><div className="next"><h3>Next safe action</h3><p>{selected.nextAction}</p></div>
    <div className="actions">{selected.state==='ready'&&<><button disabled={pending||stale||!connected} onClick={()=>act('approve')}>Approve this version</button><button className="secondary" disabled={pending||stale||!connected} onClick={()=>act('revise_document')}>Revise synthetic document</button><button className="secondary" disabled={pending||stale||!connected} onClick={()=>act('reject')}>Stop this update</button></>}{selected.state==='needs_evidence'&&<button disabled={pending||stale||!connected} onClick={()=>act('supply_evidence')}>Add synthetic comparison note</button>}{selected.state==='outcome_unknown'&&<button disabled={pending||stale||!connected} onClick={()=>act('reconcile')}>Check receipt without resending</button>}</div>
    {notice&&<p role="status" className="notice">{notice}</p>}<div className="timing"><span>Review wait {seconds(latest?.reviewWaitAgeMs??selected.reviewWaitAgeMs)}</span><span>Processing {Math.round(latest?.processingMs??selected.processingMs)} ms</span></div></> }</section></div>
  <footer><span>{metrics.completions??0} completed</span><span>{metrics.safeStops??0} safe stops / waiting</span><span>{metrics.reconciled??0} reconciled</span><p>Entirely synthetic data. Unknown outcomes never trigger an automatic resend.</p></footer></main></>;
}
createRoot(document.getElementById('root')).render(<App/>);
