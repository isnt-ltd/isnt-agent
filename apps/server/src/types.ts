import type { ProviderResult, RoutedEvent, RoutingJournal } from '@isnt/routing';
import type { ToolResult } from '@isnt/tools';
import type { PublicTool, ToolProposal } from './tool-proposal.js';
export type TurnStatus = 'queued' | 'running' | 'awaiting_review' | 'completed' | 'cancelled' | 'failed';
export type EventType = 'delta' | 'completed' | 'error' | 'review_required' | 'tool_requested' | 'tool_started' | 'tool_result' | 'tool_refused' | 'route_selected' | 'usage';
export interface TurnEvent {
  id: number;
  event: EventType;
  data: Record<string, unknown>;
  createdAt: string;
}
export interface Review {
  id: string;
  status: 'pending' | 'approved' | 'rejected';
  requestId?: string;
  inputDigest?: string;
}
export interface Turn {
  id: string;
  sessionId: string;
  message: string;
  requestId: string;
  status: TurnStatus;
  output: string;
  /** Final validated value/refusal/proposed calls. Proposed calls are never receipts. */
  result?: ProviderResult;
  createdAt: string;
  review?: Review;
  tool?: PublicTool;
  route?: {routeId: string; provider: string; model: string; policyVersion: string};
}
export interface Session { id: string; createdAt: string; turns: Turn[] }
export interface Store {
  readonly routingJournal: RoutingJournal;
  getToolProposal(id: string): Promise<ToolProposal | undefined>;
  saveToolProposal(id: string, proposal: ToolProposal): Promise<ToolProposal | undefined>;
  startTool(id: string, inputDigest: string): Promise<boolean>;
  finishTool(id: string, inputDigest: string, result: ToolResult): Promise<boolean>;
  mapRoutingEvent(id: string, event: RoutedEvent): Promise<boolean>;
  createSession(): Promise<{id: string}>;
  getSession(id: string): Promise<Session>;
  createTurn(sessionId: string, message: string, requestId: string): Promise<{turn: Turn; created: boolean}>;
  getTurn(id: string): Promise<Turn>;
  getEvents(id: string, after: number, limit?: number): Promise<TurnEvent[]>;
  latestEventId(id: string): Promise<number>;
  claimTurn(id: string): Promise<Turn | null>;
  /** Exclusive runner only, after an unresolved claim and before execution begins. */
  failUnstartedTurn(id: string): Promise<void>;
  append(id: string, event: EventType, data: Record<string, unknown>, status?: TurnStatus): Promise<boolean>;
  setRoute(id: string, route: NonNullable<Turn['route']>): Promise<boolean>;
  cancel(id: string): Promise<Turn>;
  decideReview(id: string, decision: 'approve' | 'reject', requestId: string): Promise<Turn>;
  recover(): Promise<string[]>;
  queuedTurnIds(after: string | undefined, limit: number): Promise<string[]>;
  close(): Promise<void>;
}
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export const isFinal = (status: TurnStatus) => ['completed', 'cancelled', 'failed'].includes(status);
export const missing = () => new ApiError(404, 'not_found', 'Resource not found.');
export const conflict = (message: string) => new ApiError(409, 'conflict', message);
