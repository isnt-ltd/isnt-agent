import { randomUUID } from 'node:crypto';
import { createSyntheticToolCalls, previewToolCall, toolCallSchema, type ToolCall, type ToolName, type ToolResult } from '@isnt/tools';
export interface PublicTool {
  toolCallId: string;
  toolName: ToolName;
  inputDigest: string;
  requiresReview: boolean;
  summary: string;
  status: 'requested' | 'started' | 'completed' | 'refused' | 'failed' | 'cancelled';
  result?: ToolResult;
  uncertain?: boolean;
}
/** Private storage representation. Never serialize `call` through HTTP or telemetry. */
export interface ToolProposal extends PublicTool { call: ToolCall }
export function publicTool(proposal: ToolProposal): PublicTool {
  return {toolCallId: proposal.toolCallId, toolName: proposal.toolName, inputDigest: proposal.inputDigest,
    requiresReview: proposal.requiresReview, summary: proposal.summary, status: proposal.status,
    ...(proposal.result === undefined ? {} : {result: structuredClone(proposal.result)}),
    ...(proposal.uncertain ? {uncertain: true} : {})};
}
export function syntheticProposal(name: ToolName, requiresReview: boolean): ToolProposal {
  const calls = createSyntheticToolCalls();
  const call = toolCallSchema.parse(name === 'demo_lookup' ? calls.lookup : name === 'compare_screenshots' ? calls.comparison : calls.ocr);
  const preview = previewToolCall(call);
  if (preview.status !== 'ok') throw new Error('Invalid trusted synthetic fixture.');
  return {toolCallId: randomUUID(), toolName: name, inputDigest: preview.plan.inputDigest, requiresReview,
    summary: name === 'ocr_document' ? 'Extract English text from one generated synthetic LOCAL DEMO image, locally. No uploads.'
      : name === 'compare_screenshots' ? 'Compare two generated synthetic 4×4 PNG fixtures locally.'
      : 'Read ready rows from the fixed in-memory synthetic demo_items table.', status: 'requested', call};
}
export function toolRequested(proposal: ToolProposal) {
  return {toolCallId: proposal.toolCallId, toolName: proposal.toolName, inputDigest: proposal.inputDigest, requiresReview: proposal.requiresReview, summary: proposal.summary};
}
export function toolIdentity(proposal: ToolProposal) { return {toolCallId: proposal.toolCallId, toolName: proposal.toolName}; }
