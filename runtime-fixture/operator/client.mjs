export function operatorClient(base=''){
  async function request(path,body,who='reviewer-a'){
    const response=await fetch(base+path,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-fixture-identity':who},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(10000)});
    const value=await response.json();if(!response.ok)throw new Error(value.error??'request_failed');return value;
  }
  return {
    inbox:batch=>request('/operator/inbox'+(batch?'?batch='+encodeURIComponent(batch):'')),
    create:(batchId,fixture,requestId=crypto.randomUUID())=>request('/operator/cases',{version:1,requestId,batchId,fixture},'runner-a'),
    async command(row,action,options={}){
      const body={version:1,requestId:options.requestId??crypto.randomUUID(),action,expected:{...row.expected},...(options.observedForMs===undefined?{}:{observedForMs:options.observedForMs})};
      const who=['revise_document','supply_evidence'].includes(action)?'runner-a':'reviewer-a';
      const accepted=await request(`/operator/items/${row.id}/commands`,body,who);
      for(let i=0;i<240;i++){const result=await request('/operator/commands/'+accepted.commandId,undefined,who);if(result.result)return {...result.result,commandId:accepted.commandId};await new Promise(r=>setTimeout(r,250));}
      throw new Error('command_pending_reconnect_to_check');
    },
  };
}
