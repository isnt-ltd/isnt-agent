import { createHash } from 'node:crypto';

// Run admission uses randomUUID(). Normalize its spelling without accepting
// arbitrary caller content as correlation context.
export function runTraceId(runId:string):string|undefined {
  if(typeof runId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$(?![\s\S])/i.test(runId))return;
  const traceId=createHash('sha256').update('isnt-runtime/scoped-run-trace/v1\0').update(runId.toLowerCase()).digest('hex').slice(0,32);
  return traceId==='0'.repeat(32)?undefined:traceId;
}

export function validTraceId(value:unknown):value is string {
  return typeof value==='string'&&/^[a-f0-9]{32}$(?![\s\S])/.test(value)&&value!=='0'.repeat(32);
}
