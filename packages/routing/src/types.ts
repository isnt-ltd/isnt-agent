export type DataClass = 'synthetic' | 'public' | 'internal' | 'restricted';
export type Capability = 'text' | 'json' | 'vision' | 'json-schema' | 'function-calling';

/** Deliberately bounded JSON Schema subset; unknown keywords are rejected. */
export interface OutputSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  description?: string;
  properties?: Readonly<Record<string, OutputSchema>>;
  required?: readonly string[];
  additionalProperties?: false;
  items?: OutputSchema;
  enum?: readonly (string | number | boolean | null)[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}
export interface ResponseSchema {
  name: string;
  schema: OutputSchema;
}
export interface FunctionTool {
  name: string;
  description?: string;
  parameters: OutputSchema;
}
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; dataUrl: string; detail?: 'auto' | 'low' | 'high' };
export interface BackendProfile {
  protocol: 'openai-responses' | 'openai-chat' | 'mock';
  /** Server-owned deployment/version label, no URL, credential or secret. */
  deployment: string;
  /** Explicitly approved for internal text through this Responses deployment. */
  internalText?: true;
  models: readonly string[];
  capabilities: readonly Capability[];
  /** Required when tools are requested; support for tools alone says nothing about forcing. */
  toolCalling?: {
    strictSchemas: boolean;
    choices: readonly ('auto' | 'required' | 'none' | 'named')[];
  };
  /** Required for vision turns, including the default auto detail. */
  imageDetails?: readonly ('auto' | 'low' | 'high')[];
  limits: {
    maxInputChars: number;
    maxOutputTokens: number;
    maxImages: number;
    maxImageBytes: number;
    maxTools: number;
    maxSchemaBytes: number;
  };
}
export interface DelegationContext {
  managerId: string;
  parentTurnId: string;
  specialistId: string;
  mode: 'manager-result' | 'handoff';
  depth: 1;
}

export interface TurnInput {
  turnId: string;
  messages: readonly {
    role: 'system' | 'user' | 'assistant';
    content: string | readonly ContentPart[];
    /** Supplied by a trusted server boundary, never inferred from prompt text. */
    dataClass: DataClass;
  }[];
  output?: 'text' | 'json';
  maxOutputTokens?: number;
  /** User-facing response format; never translated into a function tool. */
  responseSchema?: ResponseSchema;
  /** Function arguments; returned proposals require manager authorization. */
  tools?: readonly FunctionTool[];
  toolChoice?: 'auto' | 'required' | 'none' | { name: string };
  select?: { routeId: string };
  delegation?: DelegationContext;
}

export interface ModelRoute {
  id: string;
  provider: string;
  /** A concrete deployment/snapshot ID; aliases require a new catalog version. */
  model: string;
  configVersion: string;
  network: boolean;
  capabilities: readonly Capability[];
  allowedDataClasses: readonly DataClass[];
  quality: number;
  expectedLatencyMs: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** Host-owned positive safe integer for one planned attempt in a reserved turn. */
  plannedAttemptUnits?: number;
  /** Required for advanced requests. Pinned and matched against the adapter. */
  backend?: BackendProfile;
}

export interface RoutingPolicy {
  version: string;
  /** Host-approved provider for internal text, with an explicitly matching backend. */
  internalTextProviderId?: string;
  allowedProviderIds: readonly string[];
  allowedDataClasses: readonly DataClass[];
  allowNetwork: boolean;
  preference: 'quality' | 'cost' | 'latency';
  minQuality: number;
  maxExpectedLatencyMs: number;
  /** Conservative estimate across every candidate in the fallback plan. */
  maxEstimatedCostUsd: number;
  maxAttempts: number;
}

export interface Candidate {
  route: ModelRoute;
  estimatedCostUsd: number;
}

export interface RoutePlan {
  schemaVersion: 1;
  turnId: string;
  fingerprint: string;
  policyVersion: string;
  candidates: readonly Candidate[];
  excluded: readonly { routeId: string; reasons: readonly string[] }[];
  /** Host reservation and aggregate units of every pinned fallback candidate. */
  modelReservation?: { reservedUnits: number; totalAttemptUnits: number };
}

export interface FunctionCall {
  id: string;
  name: string;
  arguments: string;
}
export type ProviderResult =
  | { kind: 'refusal'; reason: string }
  | { kind: 'tool-calls'; calls: readonly FunctionCall[] }
  | { kind: 'structured'; value: unknown };

export type ProviderEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'side-effect-started' }
  | { type: 'finish'; result?: ProviderResult };

export interface ProviderAdapter {
  id: string;
  profile?: BackendProfile;
  /** No implicit retries, model switching, or tool execution. */
  stream(input: TurnInput, route: ModelRoute, signal?: AbortSignal): AsyncIterable<ProviderEvent>;
}

export type RoutedPayload =
  | {
      type: 'route';
      routeId: string;
      provider: string;
      model: string;
      policyVersion: string;
      attempt: number;
    }
  | Exclude<ProviderEvent, { type: 'finish' }>
  | { type: 'completed'; result?: ProviderResult }
  | { type: 'failed'; code: string };

export type RoutedEvent = RoutedPayload & { id: string; sequence: number; turnId: string };

export interface RoutingCheckpoint {
  schemaVersion: 1;
  revision: number;
  plan: RoutePlan;
  status: 'running' | 'completed' | 'failed';
  attempts: {
    routeId: string;
    provider: string;
    model: string;
    outcome: 'running' | 'fallback' | 'completed' | 'failed';
    code?: string;
  }[];
  events: RoutedEvent[];
}

/** Implement atomically in the session DB. Values must be copied on read/write. */
export interface RoutingJournal {
  read(turnId: string): Promise<RoutingCheckpoint | undefined>;
  create(checkpoint: RoutingCheckpoint): Promise<boolean>;
  replace(
    turnId: string,
    expectedRevision: number,
    checkpoint: RoutingCheckpoint,
  ): Promise<boolean>;
}

export class RoutingError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.name = 'RoutingError';
    this.code = code;
  }
}

export class ProviderFailure extends Error {
  code: string;
  retryable: boolean;
  safeToFallback: boolean;
  constructor(code: string, options: { retryable?: boolean; safeToFallback?: boolean } = {}) {
    super(code);
    this.name = 'ProviderFailure';
    this.code = code;
    this.retryable = options.retryable ?? false;
    // True only when the adapter knows the request produced no output/effects.
    this.safeToFallback = options.safeToFallback ?? false;
  }
}
