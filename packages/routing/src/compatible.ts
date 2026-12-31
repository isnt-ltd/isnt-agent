import { ProviderFailure } from "./types.ts";
import type { BackendProfile, FunctionCall, ModelRoute, OutputSchema, ProviderAdapter, ProviderEvent, ProviderResult, TurnInput } from "./types.ts";
import { parts } from "./capabilities.ts";
import { preflight, providerError, responseFormat } from "./openai.ts";
import type { TransportOptions } from "./openai.ts";
import { validateResult } from "./schema.ts";

export interface ChatRequest {
  model: string;
  messages: { role: "system" | "user" | "assistant"; content: string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string; detail: "auto" | "low" | "high" } })[] }[];
  stream: true;
  max_tokens: number;
  response_format?: { type: "json_object" } | { type: "json_schema"; json_schema: { name: string; schema: OutputSchema; strict: true } };
  tools?: { type: "function"; function: { name: string; description?: string; parameters: OutputSchema; strict?: true } }[];
  tool_choice?: "auto" | "required" | "none" | { type: "function"; function: { name: string } };
}
export interface ChatChunk {
  choices: { index: number; delta: { content?: string | null; refusal?: string | null;
    tool_calls?: { index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[] };
    finish_reason: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number } | null;
}
export interface CompatibleChatTransport {
  create(request: ChatRequest, options: TransportOptions): Promise<AsyncIterable<ChatChunk>>;
}

/** Configured support for one endpoint/deployment, never inferred from its URL. */
export class OpenAICompatibleChatAdapter implements ProviderAdapter {
  readonly id: string;
  readonly profile: BackendProfile;
  private transport: CompatibleChatTransport;
  constructor(transport: CompatibleChatTransport, options: { id: string; profile: BackendProfile }) {
    this.id = options.id; this.profile = structuredClone(options.profile); this.transport = transport;
    if (this.profile.protocol !== "openai-chat") throw new ProviderFailure("protocol_mismatch");
  }
  async *stream(input: TurnInput, route: ModelRoute, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    preflight(input, route, this.id, this.profile);
    let started = false;
    let text = "", refusal = "", terminal: string | undefined;
    let usage: ChatChunk["usage"];
    const calls = new Map<number, FunctionCall>();
    try {
      const format = responseFormat(input);
      const stream = await this.transport.create({
        model: route.model,
        messages: input.messages.map(({ role, content }) => ({ role, content: typeof content === "string" ? content : parts(content).map(p => p.type === "text" ? { type: "text" as const, text: p.text }
          : { type: "image_url" as const, image_url: { url: p.dataUrl, detail: p.detail ?? "auto" } }) })),
        stream: true, max_tokens: input.maxOutputTokens ?? 256,
        ...(format ? { response_format: format.type === "json_schema" ? { type: "json_schema" as const, json_schema: { name: format.name, schema: format.schema, strict: true as const } } : format } : {}),
        ...(input.tools?.length ? { tools: input.tools.map(t => ({ type: "function" as const, function: { name: t.name, parameters: t.parameters,
          ...(t.description === undefined ? {} : { description: t.description }), ...(this.profile.toolCalling?.strictSchemas ? { strict: true as const } : {}) } })),
          tool_choice: typeof input.toolChoice === "object" ? { type: "function" as const, function: { name: input.toolChoice.name } } : input.toolChoice ?? "auto" } : {}),
      }, { signal, maxRetries: 0, timeout: 30_000 });
      for await (const chunk of stream) {
        started = true;
        if (signal?.aborted) throw new ProviderFailure("aborted");
        if (chunk.usage) usage = chunk.usage;
        for (const choice of chunk.choices) {
          if (choice.index !== 0 || terminal) throw new ProviderFailure("invalid_chat_stream");
          if (choice.delta.refusal) refusal += choice.delta.refusal;
          if (refusal.length > 16_384) throw new ProviderFailure("invalid_refusal");
          if (choice.delta.content) {
            if (text.length + choice.delta.content.length > 65_536) throw new ProviderFailure("output_limit_exceeded");
            text += choice.delta.content; yield { type: "text-delta", text: choice.delta.content };
          }
          for (const delta of choice.delta.tool_calls ?? []) {
            if (!Number.isInteger(delta.index) || delta.index < 0 || delta.index >= 16) throw new ProviderFailure("invalid_tool_call");
            const call = calls.get(delta.index) ?? { id: "", name: "", arguments: "" };
            if (delta.id) { if (call.id && call.id !== delta.id) throw new ProviderFailure("invalid_tool_call"); call.id = delta.id; }
            call.name += delta.function?.name ?? ""; call.arguments += delta.function?.arguments ?? "";
            if (call.name.length > 64 || call.arguments.length > 65_536) throw new ProviderFailure("invalid_tool_call");
            calls.set(delta.index, call);
          }
          if (choice.finish_reason) terminal = choice.finish_reason;
        }
      }
      if (!terminal) throw new ProviderFailure("incomplete_stream");
      if (terminal === "length") throw new ProviderFailure("output_token_limit");
      if (terminal === "content_filter") refusal ||= "provider_content_filter";
      else if (!["stop", "tool_calls"].includes(terminal)) throw new ProviderFailure("unsupported_finish_reason");
      if (!refusal && (terminal === "tool_calls") !== (calls.size > 0)) throw new ProviderFailure("invalid_tool_termination");
      const result: ProviderResult | undefined = refusal ? { kind: "refusal", reason: refusal }
        : calls.size ? { kind: "tool-calls", calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c) } : undefined;
      const validated = validateResult(input, text, result);
      if (usage && Number.isInteger(usage.prompt_tokens) && Number.isInteger(usage.completion_tokens) && usage.prompt_tokens >= 0 && usage.completion_tokens >= 0)
        yield { type: "usage", inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens };
      yield { type: "finish", ...(validated ? { result: validated } : {}) };
    } catch (error) { providerError(error, started, signal); }
  }
}
