import { createHash } from 'node:crypto';
import type {
  Candidate,
  DataClass,
  ModelRoute,
  RoutePlan,
  RoutingPolicy,
  TurnInput,
} from './types.ts';
import { RoutingError } from './types.ts';
import { assertSchema, validName } from './schema.ts';
import { assertPlannedModelUnits, modelReservation } from './reservation.ts';
import { imageBytes, parts, supportReasons, textOf } from './capabilities.ts';

const prototypeDataClasses: readonly DataClass[] = ['synthetic', 'public'];

export const LOCAL_POLICY: Readonly<RoutingPolicy> = Object.freeze({
  version: 'local-synthetic-v1',
  allowedProviderIds: Object.freeze(['mock']),
  allowedDataClasses: Object.freeze(['synthetic', 'public'] as DataClass[]),
  allowNetwork: false,
  preference: 'quality',
  minQuality: 1,
  maxExpectedLatencyMs: 5_000,
  maxEstimatedCostUsd: 0.01,
  maxAttempts: 2,
});

export function validateTurn(input: TurnInput, policy: RoutingPolicy): void {
  if (
    !input ||
    typeof input.turnId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(input.turnId) ||
    !Array.isArray(input.messages) ||
    input.messages.length === 0 ||
    input.messages.length > 64 ||
    !Number.isInteger(input.maxOutputTokens ?? 256) ||
    (input.maxOutputTokens ?? 256) < 1 ||
    (input.maxOutputTokens ?? 256) > 8192 ||
    !['text', 'json'].includes(input.output ?? 'text')
  )
    throw new RoutingError('invalid_turn');
  if (
    !policy ||
    typeof policy.version !== 'string' ||
    !policy.version ||
    typeof policy.allowNetwork !== 'boolean' ||
    !['quality', 'cost', 'latency'].includes(policy.preference) ||
    !Number.isInteger(policy.maxAttempts) ||
    policy.maxAttempts < 1 ||
    policy.maxAttempts > 5 ||
    !Number.isFinite(policy.minQuality) ||
    policy.minQuality < 0 ||
    policy.minQuality > 5 ||
    !Number.isFinite(policy.maxExpectedLatencyMs) ||
    policy.maxExpectedLatencyMs < 0 ||
    !Number.isFinite(policy.maxEstimatedCostUsd) ||
    policy.maxEstimatedCostUsd < 0 ||
    !Array.isArray(policy.allowedProviderIds) ||
    !Array.isArray(policy.allowedDataClasses) ||
    (policy.internalTextProviderId !== undefined &&
      (typeof policy.internalTextProviderId !== 'string' ||
        !policy.internalTextProviderId ||
        !policy.allowNetwork ||
        !policy.allowedProviderIds.includes(policy.internalTextProviderId))) ||
    policy.allowedDataClasses.some(
      (d) =>
        !prototypeDataClasses.includes(d) && !(d === 'internal' && policy.internalTextProviderId),
    )
  )
    throw new RoutingError('invalid_policy');
  const internalText = input.messages.some((m) => m?.dataClass === 'internal');
  for (const message of input.messages) {
    if (
      !message ||
      !['system', 'user', 'assistant'].includes(message.role) ||
      !(
        typeof message.content === 'string' ||
        (Array.isArray(message.content) &&
          message.content.length > 0 &&
          message.content.length <= 32)
      )
    )
      throw new RoutingError('invalid_message');
    if (
      !policy.allowedDataClasses.includes(message.dataClass) ||
      (internalText &&
        (input.tools?.length || input.delegation || typeof message.content !== 'string'))
    )
      throw new RoutingError('data_class_denied');
    for (const part of parts(message.content)) {
      if (
        !part ||
        (part.type === 'text' && typeof part.text !== 'string') ||
        !['text', 'image'].includes(part.type)
      )
        throw new RoutingError('invalid_content_part');
      if (part.type === 'image') {
        if (
          message.role !== 'user' ||
          typeof part.dataUrl !== 'string' ||
          part.dataUrl.length > 2_800_000 ||
          (part.detail !== undefined && !['auto', 'low', 'high'].includes(part.detail)) ||
          imageBytes(part.dataUrl) > 2_000_000
        )
          throw new RoutingError('image_limit_exceeded');
      }
    }
  }
  if (
    input.messages.reduce((n, m) => n + textOf(m.content).length, 0) > 131_072 ||
    input.messages.flatMap((m) => [...parts(m.content)]).filter((p) => p.type === 'image').length >
      4
  )
    throw new RoutingError('input_limit_exceeded');
  if (input.responseSchema) {
    if (!validName(input.responseSchema.name) || input.output === 'text')
      throw new RoutingError('invalid_response_schema');
    assertSchema(input.responseSchema.schema);
  }
  if (input.tools !== undefined) {
    if (
      !Array.isArray(input.tools) ||
      input.tools.length > 16 ||
      new Set(input.tools.map((t) => t.name)).size !== input.tools.length
    )
      throw new RoutingError('invalid_tools');
    for (const tool of input.tools) {
      if (
        !validName(tool.name) ||
        (tool.description !== undefined &&
          (typeof tool.description !== 'string' || tool.description.length > 4096))
      )
        throw new RoutingError('invalid_tool');
      assertSchema(tool.parameters);
    }
  }
  if (
    input.toolChoice !== undefined &&
    (!input.tools?.length ||
      !(typeof input.toolChoice === 'string'
        ? ['auto', 'required', 'none'].includes(input.toolChoice)
        : input.toolChoice &&
          input.tools.some(
            (t) => typeof input.toolChoice === 'object' && t.name === input.toolChoice.name,
          )))
  )
    throw new RoutingError('invalid_tool_choice');
  if (input.select !== undefined && !validName(input.select?.routeId))
    throw new RoutingError('invalid_model_selection');
  if (
    input.delegation &&
    (!validName(input.delegation.managerId) ||
      !validName(input.delegation.parentTurnId) ||
      !validName(input.delegation.specialistId) ||
      input.delegation.depth !== 1 ||
      !['manager-result', 'handoff'].includes(input.delegation.mode))
  )
    throw new RoutingError('invalid_delegation');
}

export function turnFingerprint(input: TurnInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        messages: input.messages.map((m) => [m.role, m.content, m.dataClass]),
        output: input.output ?? 'text',
        maxOutputTokens: input.maxOutputTokens ?? 256,
        // Conditional keys preserve every v1 text-only fingerprint exactly.
        ...(input.responseSchema ? { responseSchema: input.responseSchema } : {}),
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.toolChoice ? { toolChoice: input.toolChoice } : {}),
        ...(input.select ? { select: input.select } : {}),
        ...(input.delegation ? { delegation: input.delegation } : {}),
      }),
    )
    .digest('hex');
}

export function planRoute(
  input: TurnInput,
  catalog: readonly ModelRoute[],
  policy: RoutingPolicy,
  plannedModelUnits?: number,
): RoutePlan {
  validateTurn(input, policy);
  if (plannedModelUnits !== undefined) assertPlannedModelUnits(plannedModelUnits);
  const ids = new Set<string>();
  const excluded: { routeId: string; reasons: string[] }[] = [];
  const eligible: Candidate[] = [];
  const estimatedInputTokens =
    Math.ceil(input.messages.reduce((n, m) => n + textOf(m.content).length + 16, 0) / 4) +
    input.messages.flatMap((m) => [...parts(m.content)]).filter((p) => p.type === 'image').length *
      4096 +
    Math.ceil(JSON.stringify([input.responseSchema ?? null, input.tools ?? []]).length / 4);
  for (const route of catalog) {
    if (
      ![route.id, route.provider, route.model, route.configVersion].every(
        (s) => typeof s === 'string' && s.length > 0,
      ) ||
      ids.has(route.id) ||
      typeof route.network !== 'boolean' ||
      !Array.isArray(route.capabilities) ||
      !Array.isArray(route.allowedDataClasses) ||
      !Number.isFinite(route.quality) ||
      route.quality < 0 ||
      route.quality > 5 ||
      [route.expectedLatencyMs, route.inputUsdPerMillion, route.outputUsdPerMillion].some(
        (n) => !Number.isFinite(n) || n < 0,
      )
    )
      throw new RoutingError('invalid_catalog');
    ids.add(route.id);
    const cost =
      (estimatedInputTokens * route.inputUsdPerMillion +
        (input.maxOutputTokens ?? 256) * route.outputUsdPerMillion) /
      1_000_000;
    const reasons: string[] = [];
    if (!policy.allowedProviderIds.includes(route.provider)) reasons.push('provider_denied');
    if (route.network && !policy.allowNetwork) reasons.push('network_denied');
    if (
      input.messages.some(
        (m) =>
          !route.allowedDataClasses.includes(m.dataClass) ||
          (m.dataClass === 'internal' && route.provider !== policy.internalTextProviderId),
      )
    )
      reasons.push('data_class_denied');
    reasons.push(...supportReasons(input, route));
    if (input.select && route.id !== input.select.routeId) reasons.push('model_not_selected');
    if (route.quality < policy.minQuality) reasons.push('quality_below_minimum');
    if (route.expectedLatencyMs > policy.maxExpectedLatencyMs) reasons.push('latency_exceeded');
    if (cost > policy.maxEstimatedCostUsd) reasons.push('estimated_budget_exceeded');
    if (reasons.length) excluded.push({ routeId: route.id, reasons });
    else eligible.push({ route: structuredClone(route), estimatedCostUsd: cost });
  }
  eligible.sort((a, b) => {
    const quality = b.route.quality - a.route.quality;
    const cost = a.estimatedCostUsd - b.estimatedCostUsd;
    const latency = a.route.expectedLatencyMs - b.route.expectedLatencyMs;
    return (
      (policy.preference === 'quality'
        ? quality || cost || latency
        : policy.preference === 'cost'
          ? cost || quality || latency
          : latency || quality || cost) ||
      (a.route.id < b.route.id ? -1 : a.route.id > b.route.id ? 1 : 0)
    );
  });
  let reserved = 0;
  const candidates = eligible
    .filter((candidate) => {
      if (reserved + candidate.estimatedCostUsd > policy.maxEstimatedCostUsd) return false;
      reserved += candidate.estimatedCostUsd;
      return true;
    })
    .slice(0, policy.maxAttempts);
  if (candidates.length === 0) throw new RoutingError('no_eligible_model');
  return {
    schemaVersion: 1,
    turnId: input.turnId,
    fingerprint: turnFingerprint(input),
    policyVersion: policy.version,
    candidates,
    excluded,
    ...(plannedModelUnits === undefined
      ? {}
      : { modelReservation: modelReservation(candidates, plannedModelUnits) }),
  };
}
