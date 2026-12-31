# Web tool event boundary

Tool events use the existing per-turn numeric SSE cursor. Supported event payloads:

- tool_requested: {toolCallId, toolName, inputDigest, requiresReview, summary}
- tool_started: {toolCallId, toolName}
- tool_result: {toolCallId, toolName, result}, where result is the tools package's {status:'ok',data,audit} or {status:'error',error,audit?}. Web selects recognized fields and never retains image input or arbitrary payload keys.
- tool_refused: {toolCallId?,toolName?,code,message}. A refusal without a call ID gets a stable per-turn key from its event ID.

Snapshot requirement: GET /api/sessions/:id turns should expose toolEvents?: TurnEvent[] containing ordered persisted tool_* records with id/event/data. Web restores completed and awaiting-review cards from these. Existing snapshots with no tool events still work. Active snapshots without atomic lastEventId/output/toolEvents reset partial output/cards and replay from 0. Optional atomic lastEventId snapshots resume directly.

Commands are exact: /tool demo_lookup, /tool compare_screenshots, /tool ocr_document. The UI sends no image, upload, capture request, URL, SQL or tool arguments. The host generates all fixtures. OCR always requires the existing explicit review decision. toolsEnabled is a UI option defaulting to true; server policy remains authoritative.
