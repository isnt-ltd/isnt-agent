import type { ToolCard, ToolResultView, TurnEvent } from './types.ts';

export const toolEventNames = new Set(['tool_requested', 'tool_started', 'tool_result', 'tool_refused']);
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid structured tool payload.');
  return value as Record<string, unknown>;
};
const text = (value: unknown, max = 1024): string => {
  if (typeof value !== 'string' || value.length > max) throw new Error('Invalid tool text field.');
  return value;
};
const number = (value: unknown, max = 8_000_000): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) throw new Error('Invalid tool metric.');
  return value;
};

/** Select known output fields. Input images, arbitrary keys and base64 are never retained. */
export function parseToolResult(value: unknown): ToolResultView {
  const result = object(value);
  if (result.status === 'error') {
    const error = object(result.error);
    return { status: 'error', error: { code: text(error.code, 128), message: text(error.message, 2048) } };
  }
  if (result.status !== 'ok') throw new Error('Invalid tool result status.');
  const data = object(result.data);
  if (data.kind === 'demo-lookup') {
    if (!Array.isArray(data.rows) || data.rows.length > 25) throw new Error('Invalid lookup rows.');
    return { status: 'ok', data: {
      kind: 'demo-lookup', count: number(data.count, 25),
      rows: data.rows.map(value => { const row = object(value); return { id: text(row.id, 128), name: text(row.name, 512), category: text(row.category, 128), status: text(row.status, 128) }; }),
    } };
  }
  if (data.kind === 'pixel-diff') {
    const bounds = data.bounds === null ? null : object(data.bounds);
    return { status: 'ok', data: {
      kind: 'pixel-diff', width: number(data.width, 4096), height: number(data.height, 4096),
      totalPixels: number(data.totalPixels), changedPixels: number(data.changedPixels),
      changedRatio: number(data.changedRatio, 1), maxChannelDelta: number(data.maxChannelDelta, 255),
      channelThreshold: number(data.channelThreshold, 255),
      bounds: bounds ? { x: number(bounds.x, 4096), y: number(bounds.y, 4096), width: number(bounds.width, 4096), height: number(bounds.height, 4096) } : null,
    } };
  }
  if (data.kind === 'ocr-document') {
    if (!Array.isArray(data.pages) || data.pages.length > 5) throw new Error('Invalid OCR page list.');
    return { status: 'ok', data: {
      kind: 'ocr-document', text: text(data.text, 32_000),
      pages: data.pages.map(value => { const page = object(value); return { page: number(page.page, 5), text: text(page.text, 32_000) }; }),
      provenance: 'untrusted-extracted-text', requiresHumanReview: true,
    } };
  }
  return { status: 'ok', data: { kind: 'unsupported' } };
}

/** One normalized card per call, even if a replay repeats request/start/result events. */
export function applyToolEvent(cards: readonly ToolCard[], event: TurnEvent): ToolCard[] {
  if (!toolEventNames.has(event.event)) return [...cards];
  const data = event.data;
  const callId = data.toolCallId === undefined && event.event === 'tool_refused' ? undefined : text(data.toolCallId, 128);
  const toolName = data.toolName === undefined && event.event === 'tool_refused' ? 'Unknown tool' : text(data.toolName, 128);
  const id = callId ?? `refusal:${event.id}`;
  const previous = cards.find(card => card.id === id);
  if (previous && event.id <= previous.lastEventId) return [...cards];
  if (previous && previous.toolName !== toolName) throw new Error('Tool identity changed during replay.');
  const card: ToolCard = { ...previous, id, toolCallId: callId, toolName, status: previous?.status ?? 'requested', lastEventId: event.id };
  if (event.event === 'tool_requested') {
    if (typeof data.requiresReview !== 'boolean') throw new Error('Invalid tool review requirement.');
    if (toolName === 'ocr_document' && data.requiresReview !== true) throw new Error('OCR requires explicit human review.');
    if (previous?.inputDigest && previous.inputDigest !== data.inputDigest) throw new Error('Tool input changed during replay.');
    card.inputDigest = text(data.inputDigest, 128); card.summary = text(data.summary, 2048); card.requiresReview = data.requiresReview;
  } else if (event.event === 'tool_started') {
    if (!['completed', 'refused', 'error'].includes(card.status)) card.status = 'running';
  } else if (event.event === 'tool_result') {
    card.result = parseToolResult(data.result); card.status = card.result.status === 'error' ? 'error' : 'completed';
  } else {
    card.status = 'refused'; card.refusal = { code: text(data.code, 128), message: text(data.message, 2048) };
  }
  return previous ? cards.map(item => item.id === id ? card : item) : [...cards, card];
}

export function restoreToolCards(value: unknown): ToolCard[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 400) throw new Error('Invalid tool event history.');
  let cards: ToolCard[] = [];
  let previousId = 0;
  for (const raw of value) {
    const event = object(raw);
    const id = number(event.id, Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(id) || id < previousId || id === 0) throw new Error('Invalid tool event cursor.');
    previousId = id;
    const name = text(event.event, 128);
    if (toolEventNames.has(name)) cards = applyToolEvent(cards, { id, event: name, data: object(event.data) });
  }
  return cards;
}

/** Current server snapshot: a public proposal, never the private tool inputs. */
export function restorePublicTool(value: unknown): ToolCard[] {
  if (value === undefined) return [];
  const tool = object(value);
  const toolCallId = text(tool.toolCallId, 128);
  const toolName = text(tool.toolName, 128);
  const cards = applyToolEvent([], { id: 1, event: 'tool_requested', data: { toolCallId, toolName, inputDigest: tool.inputDigest, requiresReview: tool.requiresReview, summary: tool.summary } });
  const card = { ...cards[0], lastEventId: 0 };
  const states: Record<string, ToolCard['status']> = { requested: 'requested', started: 'running', completed: 'completed', refused: 'refused', failed: 'error', cancelled: 'refused' };
  const status = states[text(tool.status, 32)];
  if (!status) throw new Error('Invalid tool snapshot status.');
  card.status = status;
  if (tool.result !== undefined) card.result = parseToolResult(tool.result);
  if (status === 'refused') card.refusal = { code: tool.status === 'cancelled' ? 'cancelled' : 'refused', message: tool.status === 'cancelled' ? 'Tool execution was cancelled.' : 'The host refused this tool request. See the turn response for details.' };
  if (tool.uncertain === true) card.result = { status: 'error', error: { code: 'interrupted', message: 'Tool execution was interrupted. It will not be repeated automatically.' } };
  return [card];
}
