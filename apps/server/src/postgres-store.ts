import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { RoutedEvent } from '@isnt/routing';
import type { ToolResult } from '@isnt/tools';
import { PostgresRoutingJournal, routingWire } from './routing-journal.js';
import { persistedResult } from './routed-result.js';
import { publicTool, toolIdentity, toolRequested, type ToolProposal } from './tool-proposal.js';
import { conflict, isFinal, missing, type EventType, type Review, type Session, type Store, type Turn, type TurnEvent, type TurnStatus } from './types.js';
import {admissionLimit,capacityExceeded,hourlyLimit,budgetExceeded,type AdmissionOptions} from './admission.js';
const { Pool } = pg;
type Client = pg.PoolClient;
type Row = Record<string, any>;
const turnFrom = (row: Row): Turn => ({
  id: row.id, sessionId: row.session_id, requestId: row.request_id,
  message: row.message, status: row.status, output: row.output,
  createdAt: new Date(row.created_at).toISOString(), ...(row.review ? {review: row.review as Review} : {}), ...(row.route ? {route: row.route} : {}), ...(row.tool_proposal ? {tool: publicTool(row.tool_proposal)} : {}), ...(row.routed_result==null?{}:{result:persistedResult(row.routed_result)})
});

/** One server process per DB, enforced by a held PostgreSQL advisory lock. */
export class PostgresStore implements Store {
  private readonly maxOutstanding: number | undefined;
  private readonly maxPerHour: number | undefined;
  readonly pool: pg.Pool;
  readonly routingJournal: PostgresRoutingJournal;
  private owner?: Client;
  constructor(config: string | pg.PoolConfig, admission: AdmissionOptions = {}) {
    this.maxOutstanding = admissionLimit(admission);
    this.maxPerHour = hourlyLimit(admission);
    this.pool = new Pool(typeof config === 'string' ? {connectionString: config, max: 8, connectionTimeoutMillis: 5000, query_timeout: 5000} : config);
    this.routingJournal = new PostgresRoutingJournal(this.pool);
    // Idle-client errors must be observable without an unhandled EventEmitter error.
    this.pool.on('error', () => console.error(JSON.stringify({event: 'database_idle_client_error'})));
  }
  async acquireOwnership(onLost?: () => void) {
    if (this.owner) return;
    const client = await this.pool.connect();
    try {
      const result = await client.query('SELECT pg_try_advisory_lock(73819241) AS locked');
      if (!result.rows[0].locked) throw new Error('Another server owns this database; run one server process per database.');
      this.owner = client;
      client.on('error', () => { console.error(JSON.stringify({event: 'database_ownership_lost'})); onLost?.(); });
    } catch (error) { client.release(); throw error; }
  }
  private async tx<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); const result = await fn(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  private async locked(client: Client, id: string) {
    const result = await client.query('SELECT * FROM turns WHERE id=$1 FOR UPDATE', [id]);
    if (!result.rows[0]) throw missing();
    return result.rows[0] as Row;
  }
  private async emit(client: Client, row: Row, event: EventType, data: Record<string, unknown>) {
    await client.query('INSERT INTO turn_events(turn_id,id,event,data) VALUES($1,$2,$3,$4)', [row.id, row.next_event_id, event, data]);
    await client.query('UPDATE turns SET next_event_id=next_event_id+1 WHERE id=$1', [row.id]);
    row.next_event_id += 1;
  }
  async createSession() {
    const id = randomUUID();
    await this.pool.query('INSERT INTO sessions(id) VALUES($1)', [id]);
    return {id};
  }
  async getSession(id: string): Promise<Session> {
    const session = await this.pool.query('SELECT * FROM sessions WHERE id=$1', [id]);
    if (!session.rows[0]) throw missing();
    const turns = await this.pool.query('SELECT * FROM turns WHERE session_id=$1 ORDER BY created_at,id', [id]);
    return {id, createdAt: new Date(session.rows[0].created_at).toISOString(), turns: turns.rows.map(turnFrom)};
  }
  async getTurn(id: string) {
    const result = await this.pool.query('SELECT * FROM turns WHERE id=$1', [id]);
    if (!result.rows[0]) throw missing();
    return turnFrom(result.rows[0]);
  }
  async createTurn(sessionId: string, message: string, requestId: string) {
    return this.tx(async client => {
      // Every bounded admission shares this transaction-scoped lock. Separate
      // sessions/pools cannot observe the same remaining slot and over-admit.
      if (this.maxOutstanding !== undefined || this.maxPerHour !== undefined) await client.query('SELECT pg_advisory_xact_lock(73819244)');
      const session = await client.query('SELECT id FROM sessions WHERE id=$1 FOR UPDATE', [sessionId]);
      if (!session.rows[0]) throw missing();
      const existing = await client.query('SELECT * FROM turns WHERE session_id=$1 AND request_id=$2', [sessionId, requestId]);
      if (existing.rows[0]) {
        if (existing.rows[0].message !== message) throw conflict('requestId was already used with a different message.');
        return {turn: turnFrom(existing.rows[0]), created: false};
      }
      const active = await client.query("SELECT id FROM turns WHERE session_id=$1 AND status IN ('queued','running','awaiting_review')", [sessionId]);
      if (active.rows[0]) throw conflict('Session already has an active turn.');
      const count = await client.query('SELECT count(*)::int AS count FROM turns WHERE session_id=$1', [sessionId]);
      if (count.rows[0].count >= 200) throw conflict('Session reached 200 turns. Create a new session.');
      if (this.maxOutstanding !== undefined) {
        const outstanding = await client.query("SELECT count(*)::int AS count FROM turns WHERE status IN ('queued','running','awaiting_review')");
        if (outstanding.rows[0].count >= this.maxOutstanding) throw capacityExceeded();
      }
      // Read the DB clock after acquiring the admission lock, rather than using
      // transaction-start now(), which can be stale after waiting for the lock.
      // Keep full Postgres timestamp precision across the cutoff and insertion.
      let admittedAt: string | undefined;
      if (this.maxPerHour !== undefined) {
        admittedAt = (await client.query('SELECT clock_timestamp()::text AS admitted_at')).rows[0].admitted_at;
        const recent = await client.query("SELECT count(*) AS count FROM turns WHERE created_at > $1::timestamptz - interval '1 hour'", [admittedAt]);
        if (Number(recent.rows[0].count) >= this.maxPerHour) throw budgetExceeded();
      }
      const result = admittedAt === undefined
        ? await client.query('INSERT INTO turns(id,session_id,request_id,message) VALUES($1,$2,$3,$4) RETURNING *', [randomUUID(), sessionId, requestId, message])
        : await client.query('INSERT INTO turns(id,session_id,request_id,message,created_at) VALUES($1,$2,$3,$4,$5) RETURNING *', [randomUUID(), sessionId, requestId, message, admittedAt]);
      return {turn: turnFrom(result.rows[0]), created: true};
    });
  }
  async getEvents(id: string, after: number, limit = 100): Promise<TurnEvent[]> {
    const result = await this.pool.query('SELECT * FROM turn_events WHERE turn_id=$1 AND id>$2 ORDER BY id LIMIT $3', [id, after, limit]);
    return result.rows.map(row => ({id: row.id, event: row.event, data: row.data, createdAt: new Date(row.created_at).toISOString()}));
  }
  async latestEventId(id: string) {
    const result = await this.pool.query('SELECT next_event_id-1 AS last FROM turns WHERE id=$1', [id]);
    if (!result.rows[0]) throw missing();
    return result.rows[0].last as number;
  }
  async claimTurn(id: string) {
    const result = await this.pool.query("UPDATE turns SET status='running' WHERE id=$1 AND status='queued' RETURNING *", [id]);
    return result.rows[0] ? turnFrom(result.rows[0]) : null;
  }
  async failUnstartedTurn(id: string) {
    await this.tx(async client => {
      const row = await this.locked(client, id);
      if (row.status !== 'queued' && row.status !== 'running') return;
      await this.stopTool(client, row, 'interrupted');
      await client.query("UPDATE turns SET status='failed' WHERE id=$1", [id]);
      await this.emit(client, row, 'error', {code: 'claim_failed', message: 'The local runner could not establish the turn claim. Start a new turn to retry.'});
    });
  }
  async append(id: string, event: EventType, data: Record<string, unknown>, status?: TurnStatus) {
    return this.tx(async client => {
      const row = await this.locked(client, id);
      if (row.status !== 'running') return false;
      const output = event === 'delta' ? row.output + String(data.text) : row.output;
      const review = event === 'review_required' ? {id, status: 'pending', ...(typeof data.inputDigest === 'string' ? {inputDigest: data.inputDigest} : {})} : row.review;
      const proposal = row.tool_proposal as ToolProposal | null;
      if (proposal && event === 'tool_refused') proposal.status = 'refused';
      if (proposal?.status === 'started' && event === 'error') {proposal.status = 'failed'; proposal.uncertain = true;}
      await client.query('UPDATE turns SET status=$2,output=$3,review=$4,tool_proposal=$5 WHERE id=$1', [id, status ?? row.status, output, review, proposal]);
      await this.emit(client, row, event, data);
      return true;
    });
  }
  async setRoute(id: string, route: NonNullable<Turn['route']>) {
    const result = await this.pool.query("UPDATE turns SET route=$2 WHERE id=$1 AND status='running'", [id, route]);
    return result.rowCount === 1;
  }
  async mapRoutingEvent(id: string, event: RoutedEvent) {
    return this.tx(async client => {
      const row = await this.locked(client, id);
      if (row.status !== 'running') return false;
      if (event.sequence <= row.routing_sequence) return true;
      if (event.turnId !== id || event.sequence !== row.routing_sequence + 1) throw conflict('Routing event sequence mismatch.');
      const wire = routingWire(event, turnFrom(row));
      const output = wire.event === 'delta' ? row.output + String(wire.data.text) : row.output;
      await client.query('UPDATE turns SET output=$2,status=$3,route=$4,routing_sequence=$5,routed_result=$6 WHERE id=$1', [id, output, wire.status ?? row.status, wire.route ?? row.route, event.sequence, wire.result ?? row.routed_result]);
      await this.emit(client, row, wire.event, wire.data); return true;
    });
  }
  async getToolProposal(id: string): Promise<ToolProposal | undefined> {
    const result = await this.pool.query('SELECT tool_proposal FROM turns WHERE id=$1', [id]);
    if (!result.rows[0]) throw missing();
    return result.rows[0].tool_proposal ?? undefined;
  }
  async saveToolProposal(id: string, proposal: ToolProposal) {
    return this.tx(async client => {
      const row = await this.locked(client, id);
      if (row.tool_proposal) return row.tool_proposal as ToolProposal;
      if (row.status !== 'running') return undefined;
      await client.query('UPDATE turns SET tool_proposal=$2 WHERE id=$1', [id, proposal]);
      await this.emit(client, row, 'tool_requested', toolRequested(proposal)); return proposal;
    });
  }
  async startTool(id: string, inputDigest: string) {
    return this.tx(async client => {
      const row = await this.locked(client, id), proposal = row.tool_proposal as ToolProposal | null;
      if (row.status !== 'running' || proposal?.status !== 'requested' || proposal.inputDigest !== inputDigest) return false;
      if (proposal.requiresReview && (row.review?.status !== 'approved' || row.review?.inputDigest !== inputDigest)) throw conflict('Tool approval does not match the persisted input.');
      proposal.status = 'started'; await client.query('UPDATE turns SET tool_proposal=$2 WHERE id=$1', [id, proposal]);
      await this.emit(client, row, 'tool_started', toolIdentity(proposal)); return true;
    });
  }
  async finishTool(id: string, inputDigest: string, result: ToolResult) {
    return this.tx(async client => {
      const row = await this.locked(client, id), proposal = row.tool_proposal as ToolProposal | null;
      if (row.status !== 'running' || proposal?.status !== 'started' || proposal.inputDigest !== inputDigest) return false;
      proposal.status = result.status === 'ok' ? 'completed' : 'failed'; proposal.result = result;
      await client.query('UPDATE turns SET tool_proposal=$2 WHERE id=$1', [id, proposal]);
      await this.emit(client, row, 'tool_result', {...toolIdentity(proposal), result}); return true;
    });
  }
  private async stopTool(client: Client, row: Row, code: 'cancelled' | 'review_rejected' | 'interrupted') {
    const proposal = row.tool_proposal as ToolProposal | null;
    if (!proposal || !['requested', 'started'].includes(proposal.status)) return;
    proposal.uncertain = code === 'interrupted' && proposal.status === 'started';
    proposal.status = code === 'interrupted' ? 'failed' : code === 'cancelled' ? 'cancelled' : 'refused';
    await client.query('UPDATE turns SET tool_proposal=$2 WHERE id=$1', [row.id, proposal]);
    await this.emit(client, row, 'tool_refused', {...toolIdentity(proposal), code, message: code === 'interrupted' ? 'Tool execution was interrupted; it will not be repeated.' : code === 'review_rejected' ? 'A human rejected this tool proposal.' : 'Tool execution was cancelled.'});
  }
  async cancel(id: string) {
    return this.tx(async client => {
      const row = await this.locked(client, id);
      if (!isFinal(row.status)) {
        await this.stopTool(client, row, 'cancelled');
        await client.query("UPDATE turns SET status='cancelled' WHERE id=$1", [id]);
        await this.emit(client, row, 'completed', {turnId: id, status: 'cancelled', output: row.output});
        row.status = 'cancelled';
      }
      return turnFrom(row);
    });
  }
  async decideReview(id: string, decision: 'approve' | 'reject', requestId: string) {
    return this.tx(async client => {
      const row = await this.locked(client, id);
      const wanted = decision === 'approve' ? 'approved' : 'rejected';
      if (row.review?.requestId === requestId && row.review?.status === wanted) return turnFrom(row);
      if (row.status !== 'awaiting_review' || row.review?.status !== 'pending') throw conflict('No pending review, or review was already decided.');
      if (row.tool_proposal && row.review.inputDigest !== row.tool_proposal.inputDigest) throw conflict('Review does not match the persisted tool proposal.');
      row.review = {...row.review, id, status: wanted, requestId};
      row.status = decision === 'approve' ? 'queued' : 'cancelled';
      await client.query('UPDATE turns SET status=$2,review=$3 WHERE id=$1', [id, row.status, row.review]);
      if (decision === 'reject') {
        await this.stopTool(client, row, 'review_rejected');
        await this.emit(client, row, 'completed', {turnId: id, status: 'cancelled', output: row.output});
      }
      return turnFrom(row);
    });
  }
  async recover() {
    const running = await this.pool.query("SELECT id FROM turns WHERE status='running'");
    for (const item of running.rows) await this.tx(async client => {
      const row = await this.locked(client, item.id);
      if (row.status !== 'running') return;
      await this.stopTool(client, row, 'interrupted');
      await client.query("UPDATE turns SET status='failed' WHERE id=$1", [row.id]);
      await this.emit(client, row, 'error', {code: 'interrupted', message: 'Server stopped during this turn. Start a new turn to retry.'});
    });
    const queued = await this.pool.query("SELECT id FROM turns WHERE status='queued' ORDER BY created_at,id");
    return queued.rows.map(row => row.id as string);
  }
  async queuedTurnIds(after: string | undefined, limit: number) {
    const result = await this.pool.query("SELECT id FROM turns WHERE status='queued' AND ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2", [after ?? null, limit]);
    return result.rows.map(row => row.id as string);
  }
  async close() {
    if (this.owner) {
      await this.owner.query('SELECT pg_advisory_unlock(73819241)').catch(() => {});
      this.owner.release(); this.owner = undefined;
    }
    await this.pool.end();
  }
}
