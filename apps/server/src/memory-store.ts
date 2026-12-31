import { randomUUID } from 'node:crypto';
import { MemoryRoutingJournal, type RoutedEvent } from '@isnt/routing';
import type { ToolResult } from '@isnt/tools';
import { routingWire } from './routing-journal.js';
import { publicTool, toolIdentity, toolRequested, type ToolProposal } from './tool-proposal.js';
import { conflict, isFinal, missing, type EventType, type Session, type Store, type Turn, type TurnEvent, type TurnStatus } from './types.js';
import {admissionLimit,capacityExceeded,hourlyLimit,budgetExceeded,ADMISSION_WINDOW_MS,type AdmissionOptions} from './admission.js';

/** Explicit test adapter. The production entry point always uses PostgreSQL. */
export class MemoryStore implements Store {
  private readonly maxOutstanding: number | undefined;
  private readonly maxPerHour: number | undefined;
  private readonly now: () => number;
  constructor(options: AdmissionOptions & {now?: () => number} = {}) {
    this.maxOutstanding = admissionLimit(options);
    this.maxPerHour = hourlyLimit(options);
    this.now = options.now ?? Date.now;
  }
  readonly routingJournal = new MemoryRoutingJournal();
  private sessions = new Map<string, Session>();
  private turns = new Map<string, Turn>();
  private events = new Map<string, TurnEvent[]>();
  private proposals = new Map<string, ToolProposal>();
  private routingSequence = new Map<string, number>();
  private turn(id: string) { const turn = this.turns.get(id); if (!turn) throw missing(); return turn; }
  private syncTool(turn: Turn) { const proposal = this.proposals.get(turn.id); if (proposal) turn.tool = publicTool(proposal); }
  async createSession() {
    const id = randomUUID(); this.sessions.set(id, {id, createdAt: new Date().toISOString(), turns: []}); return {id};
  }
  async getSession(id: string) { const session = this.sessions.get(id); if (!session) throw missing(); return structuredClone(session); }
  async getTurn(id: string) { return structuredClone(this.turn(id)); }
  async createTurn(sessionId: string, message: string, requestId: string) {
    const session = this.sessions.get(sessionId); if (!session) throw missing();
    const existing = session.turns.find(t => t.requestId === requestId);
    if (existing) {
      if (existing.message !== message) throw conflict('requestId was already used with a different message.');
      return {turn: structuredClone(existing), created: false};
    }
    if (session.turns.length >= 200) throw conflict('Session reached 200 turns. Create a new session.');
    if (session.turns.some(t => !isFinal(t.status))) throw conflict('Session already has an active turn.');
    // No awaits between this check and insertion: concurrent callers execute
    // this admission section atomically in the in-memory test implementation.
    if (this.maxOutstanding !== undefined && [...this.turns.values()].filter(turn => !isFinal(turn.status)).length >= this.maxOutstanding) throw capacityExceeded();
    const admittedAt = this.now();
    if (this.maxPerHour !== undefined && [...this.turns.values()].filter(turn => Date.parse(turn.createdAt) > admittedAt - ADMISSION_WINDOW_MS).length >= this.maxPerHour) throw budgetExceeded();
    const turn: Turn = {id: randomUUID(), sessionId, message, requestId, status: 'queued', output: '', createdAt: new Date(admittedAt).toISOString()};
    session.turns.push(turn); this.turns.set(turn.id, turn); this.events.set(turn.id, []);
    return {turn: structuredClone(turn), created: true};
  }
  async getEvents(id: string, after: number, limit = 100) { this.turn(id); return structuredClone(this.events.get(id)!.filter(e => e.id > after).slice(0, limit)); }
  async latestEventId(id: string) { this.turn(id); return this.events.get(id)!.length; }
  async claimTurn(id: string) {
    const turn = this.turns.get(id); if (!turn || turn.status !== 'queued') return null;
    turn.status = 'running'; return structuredClone(turn);
  }
  async failUnstartedTurn(id: string) {
    const turn = this.turn(id);
    if (turn.status !== 'queued' && turn.status !== 'running') return;
    this.stopTool(turn, 'interrupted');
    turn.status = 'failed';
    this.emit(turn, 'error', {code: 'claim_failed', message: 'The local runner could not establish the turn claim. Start a new turn to retry.'});
  }
  private emit(turn: Turn, event: EventType, data: Record<string, unknown>) {
    const events = this.events.get(turn.id)!;
    events.push({id: events.length + 1, event, data: structuredClone(data), createdAt: new Date().toISOString()});
    if (event === 'delta') turn.output += String(data.text);
  }
  async append(id: string, event: EventType, data: Record<string, unknown>, status?: TurnStatus) {
    const turn = this.turn(id); if (turn.status !== 'running') return false;
    if (status) turn.status = status;
    if (event === 'review_required') turn.review = {id, status: 'pending', ...(typeof data.inputDigest === 'string' ? {inputDigest: data.inputDigest} : {})};
    const proposal = this.proposals.get(id);
    if (proposal && event === 'tool_refused') { proposal.status = 'refused'; this.syncTool(turn); }
    if (proposal?.status === 'started' && event === 'error') { proposal.status = 'failed'; proposal.uncertain = true; this.syncTool(turn); }
    this.emit(turn, event, data); return true;
  }
  async setRoute(id: string, route: NonNullable<Turn['route']>) {
    const turn = this.turn(id); if (turn.status !== 'running') return false;
    turn.route = structuredClone(route); return true;
  }
  async mapRoutingEvent(id: string, event: RoutedEvent) {
    const turn = this.turn(id); if (turn.status !== 'running') return false;
    const sequence = this.routingSequence.get(id) ?? 0;
    if (event.sequence <= sequence) return true;
    if (event.turnId !== id || event.sequence !== sequence + 1) throw conflict('Routing event sequence mismatch.');
    const wire = routingWire(event, turn);
    if (wire.route) turn.route = wire.route;
    if (wire.result !== undefined) turn.result = wire.result;
    if (wire.status) turn.status = wire.status;
    this.routingSequence.set(id, event.sequence); this.emit(turn, wire.event, wire.data); return true;
  }
  async getToolProposal(id: string) { this.turn(id); return structuredClone(this.proposals.get(id)); }
  async saveToolProposal(id: string, proposal: ToolProposal) {
    const turn = this.turn(id), existing = this.proposals.get(id);
    if (existing) return structuredClone(existing);
    if (turn.status !== 'running') return undefined;
    this.proposals.set(id, structuredClone(proposal)); this.syncTool(turn);
    this.emit(turn, 'tool_requested', toolRequested(proposal)); return structuredClone(proposal);
  }
  async startTool(id: string, inputDigest: string) {
    const turn = this.turn(id), proposal = this.proposals.get(id);
    if (turn.status !== 'running' || proposal?.status !== 'requested' || proposal.inputDigest !== inputDigest) return false;
    if (proposal.requiresReview && (turn.review?.status !== 'approved' || turn.review.inputDigest !== inputDigest)) throw conflict('Tool approval does not match the persisted input.');
    proposal.status = 'started'; this.syncTool(turn); this.emit(turn, 'tool_started', toolIdentity(proposal)); return true;
  }
  async finishTool(id: string, inputDigest: string, result: ToolResult) {
    const turn = this.turn(id), proposal = this.proposals.get(id);
    if (turn.status !== 'running' || proposal?.status !== 'started' || proposal.inputDigest !== inputDigest) return false;
    proposal.status = result.status === 'ok' ? 'completed' : 'failed'; proposal.result = structuredClone(result); this.syncTool(turn);
    this.emit(turn, 'tool_result', {...toolIdentity(proposal), result}); return true;
  }
  private stopTool(turn: Turn, code: 'cancelled' | 'review_rejected' | 'interrupted') {
    const proposal = this.proposals.get(turn.id);
    if (!proposal || !['requested', 'started'].includes(proposal.status)) return;
    proposal.uncertain = code === 'interrupted' && proposal.status === 'started';
    proposal.status = code === 'interrupted' ? 'failed' : code === 'cancelled' ? 'cancelled' : 'refused';
    this.syncTool(turn);
    this.emit(turn, 'tool_refused', {...toolIdentity(proposal), code, message: code === 'interrupted' ? 'Tool execution was interrupted; it will not be repeated.' : code === 'review_rejected' ? 'A human rejected this tool proposal.' : 'Tool execution was cancelled.'});
  }
  async cancel(id: string) {
    const turn = this.turn(id);
    if (!isFinal(turn.status)) { this.stopTool(turn, 'cancelled'); turn.status = 'cancelled'; this.emit(turn, 'completed', {turnId: id, status: 'cancelled', output: turn.output}); }
    return structuredClone(turn);
  }
  async decideReview(id: string, decision: 'approve' | 'reject', requestId: string) {
    const turn = this.turn(id), wanted = decision === 'approve' ? 'approved' : 'rejected';
    if (turn.review?.requestId === requestId && turn.review.status === wanted) return structuredClone(turn);
    if (turn.status !== 'awaiting_review' || turn.review?.status !== 'pending') throw conflict('No pending review, or review was already decided.');
    const proposal = this.proposals.get(id);
    if (proposal && turn.review.inputDigest !== proposal.inputDigest) throw conflict('Review does not match the persisted tool proposal.');
    turn.review = {...turn.review, status: wanted, requestId}; turn.status = decision === 'approve' ? 'queued' : 'cancelled';
    if (decision === 'reject') { this.stopTool(turn, 'review_rejected'); this.emit(turn, 'completed', {turnId: id, status: 'cancelled', output: turn.output}); }
    return structuredClone(turn);
  }
  async recover() {
    for (const turn of this.turns.values()) if (turn.status === 'running') {
      this.stopTool(turn, 'interrupted'); turn.status = 'failed';
      this.emit(turn, 'error', {code: 'interrupted', message: 'Server stopped during this turn. Start a new turn to retry.'});
    }
    return [...this.turns.values()].filter(t => t.status === 'queued').map(t => t.id);
  }
  async queuedTurnIds(after: string | undefined, limit: number) {
    return [...this.turns.values()].filter(t => t.status === 'queued' && (after === undefined || t.id > after))
      .map(t => t.id).sort().slice(0, limit);
  }
  async close() {}
}
