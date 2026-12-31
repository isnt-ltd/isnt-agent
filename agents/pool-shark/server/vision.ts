export type VisionViewKind = 'initial' | 'wide' | 'older';
export type VisionVerdict = 'pool' | 'not_pool' | 'uncertain';
type ExtraView = Exclude<VisionViewKind, 'initial'>;

export interface VisionView {
  view: VisionViewKind;
  image: Buffer;
}

export interface VisionDecision {
  action: VisionVerdict | ExtraView;
  reason: string;
}

export type VisionDecider = (
  views: readonly VisionView[],
  signal: AbortSignal,
) => Promise<VisionDecision>;

export interface VisionReview {
  verdict: VisionVerdict;
  reason: string;
  steps: VisionDecision[];
  calls: number;
}

const verdicts = ['pool', 'not_pool', 'uncertain'] as const;
const extraViews = ['wide', 'older'] as const;
const actions = [...verdicts, ...extraViews];
const maxCalls = 3;
const maxReason = 240;
const maxImageBytes = 2 * 1024 * 1024;
const maxResponseBytes = 64 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function verifyImage(image: Buffer): void {
  if (
    !Buffer.isBuffer(image) ||
    image.length <= pngSignature.length ||
    image.length > maxImageBytes ||
    !image.subarray(0, pngSignature.length).equals(pngSignature)
  ) {
    throw new Error('Invalid aerial vision crop.');
  }
}

function parseDecision(value: unknown): VisionDecision {
  if (
    !value ||
    typeof value !== 'object' ||
    !('action' in value) ||
    !('reason' in value) ||
    Object.keys(value).length !== 2 ||
    !actions.some((action) => action === value.action) ||
    typeof value.reason !== 'string' ||
    !value.reason.trim() ||
    value.reason.length > maxReason ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value.reason)
  ) {
    throw new Error('Invalid aerial vision decision.');
  }
  return { action: value.action as VisionDecision['action'], reason: value.reason.trim() };
}

export async function reviewPoolCandidate({
  initial,
  readView,
  decide,
  signal,
}: {
  initial: Buffer;
  readView: (view: ExtraView, signal: AbortSignal) => Promise<Buffer | null>;
  decide: VisionDecider;
  signal: AbortSignal;
}): Promise<VisionReview> {
  signal.throwIfAborted();
  verifyImage(initial);
  const views: VisionView[] = [{ view: 'initial', image: initial }];
  const steps: VisionDecision[] = [];

  for (let calls = 1; calls <= maxCalls; calls++) {
    signal.throwIfAborted();
    const decision = parseDecision(await decide(views.slice(), signal));
    signal.throwIfAborted();
    steps.push(decision);
    if (decision.action !== 'wide' && decision.action !== 'older') {
      return { verdict: decision.action, reason: decision.reason, steps, calls };
    }

    if (views.some((entry) => entry.view === decision.action) || calls === maxCalls) {
      throw new Error('Aerial vision requested an unavailable decision step.');
    }
    const image = await readView(decision.action, signal);
    signal.throwIfAborted();
    if (image === null) {
      const reason = `The requested ${decision.action} aerial view is unavailable; evidence is insufficient.`;
      return { verdict: 'uncertain', reason, steps, calls };
    }
    verifyImage(image);
    views.push({ view: decision.action, image });
  }
  throw new Error('Aerial vision decision limit exceeded.');
}

const instructions = `Review one candidate for an outdoor swimming pool using aerial image crops only.
Each image is centered on the same exact candidate: judge the feature at the image center, never a
separate nearby or neighboring pool. Color alone is insufficient; inspect shape, edges, shadows and
surrounding context. Decide pool if the centered feature is visibly consistent with a swimming pool,
not_pool if it is clearly another object or surface, or uncertain if evidence is insufficient.
The initial and wide views are from the same most recent available imagery. The older view is strictly
from an earlier imagery year; it can help interpret ambiguous structures, but a pool visible only in
the older image cannot establish its presence in the recent image. If recent evidence is inconclusive,
call request_wide for a wider crop of the same date or request_older for the same candidate in earlier imagery.
If the decision turns on missing context (a deck, roof or neighboring lot), call request_wide now.
If a cover, shadow, canopy or temporary object could explain the pixels, call request_older to check
for change. A final uncertain decision is appropriate when neither remaining view
would answer the specific question, or the useful views have already been inspected. If so, say why.
A request must be a function tool call with the visual reason. Choose only the single most useful
available function; never request a view that has already been supplied. Provide a JSON verdict only
when you are ready to finish, without making a tool call on the same turn.
If both have been supplied, give a final verdict. State a brief reason using only visual observations
(maximum ${maxReason} characters). Do not infer location, identity, ownership or real-world address.`;

const viewLabels: Record<VisionViewKind, string> = {
  initial: 'Most recent imagery, original crop. The candidate is at the exact image center.',
  wide: 'Same recent imagery, wider crop. The same candidate is at the exact image center.',
  older: 'Earlier imagery year, historical crop. The same candidate is at the exact image center.',
};

async function readResponse(response: Response): Promise<unknown> {
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get('content-length')) > maxResponseBytes
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Aerial vision provider request failed.');
  }
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxResponseBytes)
        throw new Error('Aerial vision response exceeds its size limit.');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function validatedReasoning(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const value = item as Record<string, unknown>;
  return (
    value.type === 'reasoning' &&
    typeof value.id === 'string' &&
    !!value.id &&
    (value.status === undefined || value.status === 'completed') &&
    Array.isArray(value.summary) &&
    value.summary.every((part) => part?.type === 'summary_text' && typeof part.text === 'string') &&
    (value.content === undefined ||
      (Array.isArray(value.content) &&
        value.content.every(
          (part) => part?.type === 'reasoning_text' && typeof part.text === 'string',
        ))) &&
    (value.encrypted_content === undefined ||
      value.encrypted_content === null ||
      typeof value.encrypted_content === 'string')
  );
}

const reasonSchema = { type: 'string', minLength: 1, maxLength: maxReason };
const viewTool = (view: ExtraView) => ({
  type: 'function',
  name: `request_${view}`,
  description:
    view === 'wide'
      ? 'Read a wider recent crop of the exact candidate, to resolve surrounding structures or context.'
      : 'Read an older crop at the same candidate center, to resolve historical changes or obstructions.',
  strict: true,
  parameters: {
    type: 'object',
    properties: { reason: reasonSchema },
    required: ['reason'],
    additionalProperties: false,
  },
});

function responseDecision(response: unknown, offered: readonly ExtraView[]): VisionDecision {
  if (
    !response ||
    typeof response !== 'object' ||
    !('status' in response) ||
    response.status !== 'completed' ||
    !('output' in response) ||
    !Array.isArray(response.output)
  ) {
    throw new Error('Aerial vision response was incomplete.');
  }
  const items = response.output.filter((item) => !validatedReasoning(item));
  const [message] = items;
  if (items.length === 1 && message?.type === 'function_call') {
    const action = offered.find((view) => message.name === `request_${view}`);
    if (
      !action ||
      (message.status !== undefined && message.status !== 'completed') ||
      typeof message.call_id !== 'string' ||
      !message.call_id ||
      typeof message.arguments !== 'string'
    ) {
      throw new Error('Aerial vision response had an invalid view request.');
    }
    const args: unknown = JSON.parse(message.arguments);
    if (
      !args ||
      typeof args !== 'object' ||
      !('reason' in args) ||
      Object.keys(args).length !== 1
    ) {
      throw new Error('Aerial vision response had invalid view arguments.');
    }
    return parseDecision({ action, reason: args.reason });
  }
  if (
    items.length !== 1 ||
    message?.type !== 'message' ||
    message.role !== 'assistant' ||
    message.status !== 'completed' ||
    !Array.isArray(message.content) ||
    message.content.length !== 1 ||
    message.content[0]?.type !== 'output_text' ||
    typeof message.content[0].text !== 'string'
  ) {
    throw new Error('Aerial vision response had no completed decision.');
  }
  const decision = parseDecision(JSON.parse(message.content[0].text));
  if (decision.action === 'wide' || decision.action === 'older')
    throw new Error('Aerial vision response had an invalid final verdict.');
  return decision;
}

/** Only receives anonymous, host-generated PNG crops; no location or parcel records. */
export function openAiVisionDecider(apiKey: string): VisionDecider {
  if (!apiKey.trim()) throw new Error('Aerial vision API credential is missing.');
  return async (views, signal) => {
    signal.throwIfAborted();
    if (
      !views.length ||
      views.length > maxCalls ||
      views[0].view !== 'initial' ||
      new Set(views.map(({ view }) => view)).size !== views.length ||
      views.some(({ view }) => !Object.hasOwn(viewLabels, view))
    ) {
      throw new Error('Invalid aerial vision view sequence.');
    }
    for (const { image } of views) verifyImage(image);
    const offered = extraViews.filter((view) => !views.some((entry) => entry.view === view));
    try {
      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.4-mini-2026-03-17',
          store: false,
          reasoning: { effort: 'none' },
          max_output_tokens: 300,
          tools: offered.map(viewTool),
          tool_choice: offered.length ? 'auto' : 'none',
          parallel_tool_calls: false,
          instructions,
          input: [
            {
              role: 'user',
              content: views.flatMap(({ view, image }) => [
                { type: 'input_text', text: viewLabels[view] },
                {
                  type: 'input_image',
                  image_url: `data:image/png;base64,${image.toString('base64')}`,
                  detail: 'high',
                },
              ]),
            },
          ],
          text: {
            format: {
              type: 'json_schema',
              name: 'pool_candidate_review',
              strict: true,
              schema: {
                type: 'object',
                properties: {
                  action: { type: 'string', enum: verdicts },
                  reason: reasonSchema,
                },
                required: ['action', 'reason'],
                additionalProperties: false,
              },
            },
          },
        }),
      });
      const decision = responseDecision(await readResponse(response), offered);
      signal.throwIfAborted();
      return decision;
    } catch {
      signal.throwIfAborted();
      // Provider responses and exception messages may include private request material.
      throw new Error('Aerial vision provider failed to return a valid decision.');
    }
  };
}
