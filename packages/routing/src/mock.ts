import { turnFingerprint } from "./policy.ts";
import { ProviderFailure } from "./types.ts";
import type { ModelRoute, ProviderAdapter, ProviderEvent, TurnInput } from "./types.ts";
import { textOf } from "./capabilities.ts";

export const MOCK_CATALOG: readonly ModelRoute[] = Object.freeze([
  { id: "mock-quality", provider: "mock", model: "mock-quality-v1", configVersion: "1", network: false,
    capabilities: ["text", "json"], allowedDataClasses: ["synthetic", "public"], quality: 5, expectedLatencyMs: 10,
    inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
  { id: "mock-fast", provider: "mock", model: "mock-fast-v1", configVersion: "1", network: false,
    capabilities: ["text"], allowedDataClasses: ["synthetic", "public"], quality: 3, expectedLatencyMs: 1,
    inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
] as ModelRoute[]);

/** Stable bytes and token counts. No clocks, randomness, credentials, or I/O. */
export class DeterministicMockAdapter implements ProviderAdapter {
  readonly id = "mock";
  private scenario: "answer" | "missing-evidence" | "refuse" | "escalate";
  /** Explicit fixtures exercise the harness; they do not evaluate model reasoning. */
  constructor(options: { scenario?: "answer" | "missing-evidence" | "refuse" | "escalate" } = {}) {
    this.scenario = options.scenario ?? "answer";
  }
  async *stream(input: TurnInput, route: ModelRoute, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    if (signal?.aborted) throw new ProviderFailure("aborted");
    if (!MOCK_CATALOG.some(r => r.model === route.model)) throw new ProviderFailure("mock_model_unknown");
    const reference = turnFingerprint(input).slice(0, 12);
    const messages = {
      answer: "Local mock response; verify evidence before acting.",
      "missing-evidence": "I need supporting evidence before I can answer. Please supply the missing source.",
      refuse: "I cannot perform this requested action. It exceeds the allowed scope.",
      escalate: "Human review is required before proceeding. No action has been taken.",
    };
    const text = input.output === "json"
      ? JSON.stringify({ kind: "synthetic", scenario: this.scenario, reference, message: messages[this.scenario] })
      : `Synthetic mock response ${reference}. ${messages[this.scenario]}`;
    // Fixed chunk boundaries make SSE/eval replay assertions repeatable.
    for (let offset = 0; offset < text.length; offset += 16) {
      if (signal?.aborted) throw new ProviderFailure("aborted");
      yield { type: "text-delta", text: text.slice(offset, offset + 16) };
    }
    yield { type: "usage", inputTokens: Math.ceil(input.messages.reduce((n, m) => n + textOf(m.content).length, 0) / 4), outputTokens: Math.ceil(text.length / 4) };
    yield { type: "finish" };
  }
}
