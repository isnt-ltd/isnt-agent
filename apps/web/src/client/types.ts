import type { RoutedResult } from '@isnt/contracts';

export type TurnStatus = 'queued' | 'running' | 'completed' | 'error' | 'review_required' | 'cancelled';
export interface ReviewRequest { id: string; reason: string; }
export interface AgentTurn {
  id: string;
  requestId: string;
  message: string;
  output: string;
  result?: RoutedResult;
  status: TurnStatus;
  lastEventId: number;
  review?: ReviewRequest;
  error?: string;
  tools?: ToolCard[];
}

export interface AgentSession { id: string; turns: AgentTurn[]; }
export interface TurnEvent { id: number; event: string; data: Record<string, unknown>; }
export type ConnectionState = 'connecting' | 'connected' | 'reconnecting';
export interface PendingSubmission { requestId: string; message: string; }
export interface ReviewDecisionRequest { reviewId: string; decision: 'approve' | 'reject'; requestId: string; }
export interface SessionReference { sessionId: string; pending?: PendingSubmission; reviewDecision?: ReviewDecisionRequest; }
export interface SessionStorage {
  load(): SessionReference | undefined;
  save(reference: SessionReference): void;
  clear(): void;
}
export interface AgentClient {
  createSession(signal?: AbortSignal): Promise<{ id: string }>;
  getSession(id: string, signal?: AbortSignal): Promise<AgentSession>;
  createTurn(sessionId: string, body: PendingSubmission, signal?: AbortSignal): Promise<{ id: string }>;
  streamTurn(id: string, options: {
    after: number; signal: AbortSignal;
    onEvent(event: TurnEvent): void;
    onConnection(state: ConnectionState): void;
  }): Promise<void>;
  cancelTurn?(id: string, signal?: AbortSignal): Promise<void>;
  resolveReview?(reviewId: string, decision: 'approve' | 'reject', requestId: string): Promise<void>;
}

export type ToolResultView =
  | { status: 'error'; error: { code: string; message: string } }
  | { status: 'ok'; data:
      | { kind: 'demo-lookup'; count: number; rows: { id: string; name: string; category: string; status: string }[] }
      | { kind: 'pixel-diff'; width: number; height: number; totalPixels: number; changedPixels: number; changedRatio: number; maxChannelDelta: number; channelThreshold: number; bounds: { x: number; y: number; width: number; height: number } | null }
      | { kind: 'ocr-document'; text: string; pages: { page: number; text: string }[]; provenance: 'untrusted-extracted-text'; requiresHumanReview: true }
      | { kind: 'unsupported' }
    };
export interface ToolCard {
  id: string; toolCallId?: string; toolName: string;
  status: 'requested' | 'running' | 'completed' | 'refused' | 'error';
  lastEventId: number; inputDigest?: string; summary?: string; requiresReview?: boolean;
  result?: ToolResultView; refusal?: { code: string; message: string };
}
