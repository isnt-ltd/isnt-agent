import { ProviderFailure } from './types.ts';
import type {
  BackendProfile,
  FunctionCall,
  ModelRoute,
  OutputSchema,
  ProviderAdapter,
  ProviderEvent,
  ProviderResult,
  TurnInput,
} from './types.ts';
import { assertAdapterSupport, parts, textOf } from './capabilities.ts';
import { LOCAL_POLICY, validateTurn } from './policy.ts';
import { validateResult } from './schema.ts';

interface ResponseItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: { type: string; refusal?: string }[];
}
export interface OpenAIStreamEvent {
  type: string;
  delta?: string;
  refusal?: string;
  item?: ResponseItem;
  response?: {
    usage?: { input_tokens?: number; output_tokens?: number } | null;
    output?: ResponseItem[];
  };
}
export type ResponseFormat =
  | { type: 'json_object' }
  | { type: 'json_schema'; name: string; schema: OutputSchema; strict: true };
export interface OpenAIResponseRequest {
  model: string;
  input: {
    role: 'system' | 'user' | 'assistant';
    content:
      | string
      | (
          | { type: 'input_text'; text: string }
          | { type: 'input_image'; image_url: string; detail: 'auto' | 'low' | 'high' }
        )[];
  }[];
  stream: true;
  store: false;
  max_output_tokens: number;
  text?: { format: ResponseFormat };
  tools?: {
    type: 'function';
    name: string;
    description?: string;
    parameters: OutputSchema;
    strict?: true;
  }[];
  tool_choice?: 'auto' | 'required' | 'none' | { type: 'function'; name: string };
  parallel_tool_calls?: false;
}
export interface TransportOptions {
  signal?: AbortSignal;
  maxRetries: 0;
  timeout: number;
  onTiming?: (timing: import('./http.ts').HttpTransportTiming) => void;
}
/** No client creation, ambient credentials, discovery or HTTP implementation. */
export interface OpenAIResponsesTransport {
  create(
    request: OpenAIResponseRequest,
    options: TransportOptions,
  ): Promise<AsyncIterable<OpenAIStreamEvent>>;
}
export function preflight(
  input: TurnInput,
  route: ModelRoute,
  id: string,
  profile?: BackendProfile,
): void {
  validateTurn(input, {
    ...LOCAL_POLICY,
    allowedProviderIds: [id],
    allowNetwork: true,
    ...(profile?.internalText
      ? {
          internalTextProviderId: id,
          allowedDataClasses: [...LOCAL_POLICY.allowedDataClasses, 'internal'],
        }
      : {}),
  });
  if (route.provider !== id || !route.network) throw new ProviderFailure('provider_route_invalid');
  assertAdapterSupport(input, route, profile);
}
export function responseFormat(input: TurnInput): ResponseFormat | undefined {
  return input.responseSchema
    ? {
        type: 'json_schema',
        name: input.responseSchema.name,
        schema: input.responseSchema.schema,
        strict: true,
      }
    : input.output === 'json'
      ? { type: 'json_object' }
      : undefined;
}
export function providerError(error: unknown, started: boolean, signal?: AbortSignal): never {
  if (error instanceof ProviderFailure) throw error;
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
  if (!started && status === 429 && !signal?.aborted)
    throw new ProviderFailure('rate_limited', { retryable: true, safeToFallback: true });
  if (status === 400 || status === 413 || status === 422)
    throw new ProviderFailure('provider_rejected_request');
  throw new ProviderFailure(signal?.aborted ? 'aborted' : 'provider_request_failed');
}
export class OpenAIResponsesAdapter implements ProviderAdapter {
  readonly id: string;
  readonly profile?: BackendProfile;
  private transport: OpenAIResponsesTransport;
  constructor(
    transport: OpenAIResponsesTransport,
    options: { id?: string; profile?: BackendProfile } = {},
  ) {
    this.transport = transport;
    this.id = options.id ?? 'openai';
    this.profile = options.profile ? structuredClone(options.profile) : undefined;
    if (this.profile && this.profile.protocol !== 'openai-responses')
      throw new ProviderFailure('protocol_mismatch');
  }
  async *stream(
    input: TurnInput,
    route: ModelRoute,
    signal?: AbortSignal,
  ): AsyncGenerator<ProviderEvent> {
    preflight(input, route, this.id, this.profile);
    let started = false;
    let text = '',
      refusal = '';
    const calls = new Map<string, FunctionCall>();
    const remember = (item: ResponseItem) => {
      if (item.type === 'function_call') {
        if (
          !item.call_id ||
          item.call_id.length > 64 ||
          typeof item.name !== 'string' ||
          item.name.length > 64 ||
          typeof item.arguments !== 'string' ||
          item.arguments.length > 65_536
        )
          throw new ProviderFailure('invalid_tool_call');
        calls.set(item.call_id, { id: item.call_id, name: item.name, arguments: item.arguments });
        if (calls.size > 16) throw new ProviderFailure('invalid_tool_call');
      } else if (!['message', 'reasoning'].includes(item.type))
        throw new ProviderFailure('unexpected_output_item');
      for (const part of item.content ?? [])
        if (part.type === 'refusal') refusal ||= part.refusal ?? 'provider_refusal';
    };
    try {
      const format = responseFormat(input);
      const stream = await this.transport.create(
        {
          model: route.model,
          input: input.messages.map(({ role, content }) => ({
            role,
            content:
              typeof content === 'string'
                ? content
                : !parts(content).some((p) => p.type === 'image')
                  ? textOf(content)
                  : parts(content).map((p) =>
                      p.type === 'text'
                        ? { type: 'input_text' as const, text: p.text }
                        : {
                            type: 'input_image' as const,
                            image_url: p.dataUrl,
                            detail: p.detail ?? 'auto',
                          },
                    ),
          })),
          stream: true,
          store: false,
          max_output_tokens: input.maxOutputTokens ?? 256,
          ...(format ? { text: { format } } : {}),
          ...(input.tools?.length
            ? {
                tools: input.tools.map((t) => ({
                  type: 'function' as const,
                  name: t.name,
                  parameters: t.parameters,
                  ...(t.description === undefined ? {} : { description: t.description }),
                  ...(this.profile?.toolCalling?.strictSchemas ? { strict: true as const } : {}),
                })),
                tool_choice:
                  typeof input.toolChoice === 'object'
                    ? { type: 'function' as const, name: input.toolChoice.name }
                    : (input.toolChoice ?? 'auto'),
                parallel_tool_calls: false as const,
              }
            : {}),
        },
        { signal, maxRetries: 0, timeout: 30_000 },
      );
      for await (const event of stream) {
        started = true;
        if (signal?.aborted) throw new ProviderFailure('aborted');
        if (event.type === 'response.output_text.delta') {
          if (typeof event.delta !== 'string' || text.length + event.delta.length > 65_536)
            throw new ProviderFailure('output_limit_exceeded');
          text += event.delta;
          yield { type: 'text-delta', text: event.delta };
        } else if (event.type === 'response.refusal.delta') {
          if (typeof event.delta !== 'string' || refusal.length + event.delta.length > 16_384)
            throw new ProviderFailure('invalid_refusal');
          refusal += event.delta;
        } else if (event.type === 'response.refusal.done') {
          if (typeof event.refusal !== 'string' || event.refusal.length > 16_384)
            throw new ProviderFailure('invalid_refusal');
          refusal = event.refusal;
        } else if (event.type === 'response.output_item.done' && event.item) remember(event.item);
        else if (event.type === 'response.completed') {
          for (const item of event.response?.output ?? []) remember(item);
          const result: ProviderResult | undefined = refusal
            ? { kind: 'refusal', reason: refusal }
            : calls.size
              ? { kind: 'tool-calls', calls: [...calls.values()] }
              : undefined;
          const validated = validateResult(input, text, result);
          const usage = event.response?.usage;
          if (
            usage &&
            Number.isInteger(usage.input_tokens) &&
            Number.isInteger(usage.output_tokens) &&
            usage.input_tokens! >= 0 &&
            usage.output_tokens! >= 0
          )
            yield {
              type: 'usage',
              inputTokens: usage.input_tokens!,
              outputTokens: usage.output_tokens!,
            };
          yield { type: 'finish', ...(validated ? { result: validated } : {}) };
          return;
        } else if (['response.failed', 'response.incomplete', 'error'].includes(event.type))
          throw new ProviderFailure('openai_response_incomplete');
        else if (
          /web_search_call|code_interpreter_call|image_generation_call|file_search_call/.test(
            event.type,
          )
        )
          throw new ProviderFailure('unexpected_hosted_tool');
      }
      throw new ProviderFailure('incomplete_stream');
    } catch (error) {
      providerError(error, started, signal);
    }
  }
}
