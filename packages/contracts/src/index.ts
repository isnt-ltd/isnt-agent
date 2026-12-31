/** Public deterministic-demo wire contracts. Values are JSON, no credentials. */
export const CONTRACT_VERSION = 2 as const;
export type TurnStatus = 'queued' | 'running' | 'awaiting_review' | 'completed' | 'cancelled' | 'failed';
export type EventType = 'delta' | 'completed' | 'error' | 'review_required' | 'tool_requested' | 'tool_started' | 'tool_result' | 'tool_refused' | 'route_selected' | 'usage';
export type ReviewDecision = 'approve' | 'reject';
export type BuiltinToolName = 'demo_lookup' | 'compare_screenshots' | 'ocr_document';
export interface PublicTool { toolCallId: string; toolName: BuiltinToolName; inputDigest: string; requiresReview: boolean; summary: string; status: 'requested' | 'started' | 'completed' | 'refused' | 'failed' | 'cancelled'; result?: unknown; uncertain?: boolean }
export interface ToolRequested { toolCallId: string; toolName: BuiltinToolName; inputDigest: string; requiresReview: boolean; summary: string }
export interface ToolStarted { toolCallId: string; toolName: BuiltinToolName }
export interface ToolResultEvent { toolCallId: string; toolName: BuiltinToolName; result: unknown }
export interface ToolRefused { toolCallId?: string; toolName?: string; code: string; message: string }
export interface CreateTurnRequest { message: string; requestId: string }
export interface CreateTurnResponse { id: string }
export interface ResolveReviewRequest { decision: ReviewDecision; requestId: string }
export interface Review { id: string; status: 'pending' | 'approved' | 'rejected'; requestId?: string; inputDigest?: string }
/** Proposed calls have no execution authority. Output text stays provisional until completion. */
export type RoutedResult = {kind:'structured';value:unknown}|{kind:'refusal';reason:string}|{kind:'tool-calls';calls:readonly {id:string;name:string;arguments:string}[]};
export interface Turn { id: string; sessionId: string; message: string; requestId: string; status: TurnStatus; output: string; result?: RoutedResult; createdAt: string; review?: Review; tool?: PublicTool; route?: {routeId: string; provider: string; model: string; policyVersion: string} }
export interface Session { id: string; createdAt: string; turns: Turn[] }
export interface TurnEvent { id: number; event: EventType; data: Record<string, unknown>; createdAt: string }
export interface ApiError { error: { code: string; message: string } }
export type RuntimeConfig = { chatEnabled?: boolean; toolsEnabled?: boolean; reviewEnabled: boolean; mode: 'deterministic'; persistence: 'postgres' } | {chatEnabled?:boolean;toolsEnabled:false;reviewEnabled:false;mode:'public-local-model';persistence:'postgres';workload:'public-text-summary-v1';dataClass:'public';authentication:'single-principal-bearer';model:string;responseModel?:string;reasoningEffort?:'none';summaryPolicy?:'v1'|'notice-facts-v2'|'reviewed-excerpt-v3'|'source-extract-v4';deployment:string};
export interface AgentManifest { schemaVersion: 1; name: string; features: { chat: boolean; review: boolean; tools?: boolean }; runtime: { provider: 'local'; persistence: 'postgres' } }
export function parseCursor(value: string | null | undefined): number {
  if (value == null || value === '') return 0;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid event cursor');
  return Number(value);
}

/** A caller-selected excerpt, never proof of source authenticity or a verified notice. */
export interface ReviewedPublicNotice {
  kind: 'reviewed-public-notice-v1';
  notice: string;
  sourceReference: string;
  reviewed: true;
}
/** Strict opt-in envelope. Unknown fields (including appended commentary) fail closed. */
export function parseReviewedPublicNotice(message: string): ReviewedPublicNotice | undefined {
  if (message.length > 4000) return;
  let value: unknown;
  try { value = JSON.parse(message); } catch { return; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  const keys = ['kind', 'notice', 'sourceReference', 'reviewed'];
  if (Object.keys(v).length !== keys.length || !keys.every(key => Object.hasOwn(v, key)) ||
      v.kind !== 'reviewed-public-notice-v1' || v.reviewed !== true ||
      typeof v.notice !== 'string' || !v.notice.trim() || v.notice.length > 3000 ||
      typeof v.sourceReference !== 'string' || !v.sourceReference.trim() || v.sourceReference.length > 300) return;
  return v as unknown as ReviewedPublicNotice;
}
