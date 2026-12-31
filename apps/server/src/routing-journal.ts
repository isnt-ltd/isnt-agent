import type pg from 'pg';
import type { RoutedEvent, RoutingCheckpoint, RoutingJournal } from '@isnt/routing';
import type { EventType, Turn, TurnStatus } from './types.js';
import { persistedResult } from './routed-result.js';
/** PostgreSQL CAS pins route inputs/plan and each event before the router yields it. */
export class PostgresRoutingJournal implements RoutingJournal {
  constructor(private pool: pg.Pool) {}
  async read(turnId: string): Promise<RoutingCheckpoint | undefined> {
    const result = await this.pool.query('SELECT checkpoint FROM routing_checkpoints WHERE turn_id=$1', [turnId]);
    return result.rows[0]?.checkpoint;
  }
  async create(checkpoint: RoutingCheckpoint) {
    const result = await this.pool.query('INSERT INTO routing_checkpoints(turn_id,revision,checkpoint) VALUES($1,$2,$3) ON CONFLICT(turn_id) DO NOTHING', [checkpoint.plan.turnId, checkpoint.revision, checkpoint]);
    return result.rowCount === 1;
  }
  async replace(turnId: string, expectedRevision: number, checkpoint: RoutingCheckpoint) {
    if (checkpoint.plan.turnId !== turnId || checkpoint.revision !== expectedRevision + 1) return false;
    const result = await this.pool.query('UPDATE routing_checkpoints SET revision=$3,checkpoint=$4,updated_at=now() WHERE turn_id=$1 AND revision=$2', [turnId, expectedRevision, checkpoint.revision, checkpoint]);
    return result.rowCount === 1;
  }
}
// Only host-defined categories may enter the durable client-facing error event.
// Unknown provider codes can contain arbitrary text.
const publicRoutingErrors = new Map([
  ['provider_deadline', 'The provider request exceeded its time limit.'],
  ['provider_connection', 'The provider connection failed.'],
  ['provider_model_mismatch', 'The provider returned an unexpected model identifier.'],
  ['provider_rejected_request', 'The provider rejected the request.'],
  ['response_schema_mismatch', 'The provider response did not match the required schema.'],
  ['invalid_json_result', 'The provider returned an invalid JSON result.']
]);

export function routingWire(event: RoutedEvent, turn: Turn): {event: EventType; data: Record<string, unknown>; status?: TurnStatus; route?: Turn['route']; result?: Turn['result']} {
  switch (event.type) {
    case 'route': {
      const route = {routeId: event.routeId, provider: event.provider, model: event.model, policyVersion: event.policyVersion};
      return {event: 'route_selected', data: {...route, attempt: event.attempt}, route};
    }
    case 'text-delta': return {event: 'delta', data: {text: event.text}};
    case 'usage': return {event: 'usage', data: {inputTokens: event.inputTokens, outputTokens: event.outputTokens}};
    case 'completed': {
      const result=event.result===undefined?undefined:persistedResult(event.result);
      return {event:'completed',data:{turnId:turn.id,status:'completed',output:turn.output,...(result===undefined?{}:{result})},status:'completed',...(result===undefined?{}:{result})};
    }
    case 'failed': {
      const message = publicRoutingErrors.get(event.code);
      const data = message ? {code: event.code, message} : {
        code: 'runner_failed', message: 'The local runner failed. Start a new turn to retry.'
      };
      return {event: 'error', data, status: 'failed'};
    }
    case 'side-effect-started': throw new Error('External effects are disabled in the local routing runtime.');
    default: throw new Error('This server supports only v1 text routing events.');
  }
}
