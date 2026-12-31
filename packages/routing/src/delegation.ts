import { createHash } from "node:crypto";
import { runRoutedTurn } from "./runtime.ts";
import type { RunTurnOptions } from "./runtime.ts";
import { RoutingError } from "./types.ts";
import type { DataClass, FunctionCall, FunctionTool, ResponseSchema, TurnInput } from "./types.ts";
import { assertSchema, validName } from "./schema.ts";

export interface Specialist {
  id: string;
  instructions: string;
  allowedRouteIds: readonly string[];
  allowedDataClasses: readonly DataClass[];
  allowedToolNames: readonly string[];
  resultSchema: ResponseSchema;
  maxOutputTokens: number;
  acceptsHandoff: boolean;
}
export interface DelegationRequest {
  delegationId: string;
  managerId: string;
  parentTurnId: string;
  specialistId: string;
  mode: "manager-result" | "handoff";
  task: string;
  dataClass: "synthetic" | "public";
  /** Explicit, minimal context chosen by the manager, never implicit full history. */
  context: TurnInput["messages"];
  routeId?: string;
  tools?: readonly FunctionTool[];
}
interface DeliveryIdentity {
  delegationId: string; managerId: string; parentTurnId: string; specialistId: string;
  childTurnId: string;
}
export type SpecialistDelivery = DeliveryIdentity & (
  | { status: "result" | "handoff-proposal"; value: unknown }
  | { status: "tool-proposal"; calls: readonly FunctionCall[] }
  | { status: "refused"; reason: string }
  | { status: "failed"; code: string }
);

export function specialistInput(request: DelegationRequest, specialist: Specialist): TurnInput {
  if (![request.delegationId, request.managerId, request.parentTurnId, request.specialistId, specialist.id].every(validName)
    || request.specialistId !== specialist.id || !["manager-result", "handoff"].includes(request.mode)
    || request.mode === "handoff" && !specialist.acceptsHandoff
    || typeof request.task !== "string" || request.task.length === 0 || request.task.length > 16_384
    || typeof specialist.instructions !== "string" || !specialist.instructions
    || !Array.isArray(request.context) || request.context.some(m => m.role !== "user")
    || !specialist.allowedRouteIds.length || request.routeId && !specialist.allowedRouteIds.includes(request.routeId)
    || !specialist.allowedDataClasses.includes(request.dataClass)
    || request.context.some(m => !specialist.allowedDataClasses.includes(m.dataClass))
    || request.tools?.some(t => !specialist.allowedToolNames.includes(t.name))
    || !validName(specialist.resultSchema.name)
    || !Number.isInteger(specialist.maxOutputTokens) || specialist.maxOutputTokens < 1 || specialist.maxOutputTokens > 8192) throw new RoutingError("delegation_scope_denied");
  assertSchema(specialist.resultSchema.schema);
  const turnId = `child_${createHash("sha256").update(JSON.stringify([request.managerId, request.parentTurnId, request.delegationId, request.specialistId])).digest("hex").slice(0, 40)}`;
  return {
    turnId,
    messages: [
      { role: "system", content: specialist.instructions, dataClass: "synthetic" },
      ...structuredClone(request.context),
      { role: "user", content: request.task, dataClass: request.dataClass },
    ],
    output: "json", responseSchema: structuredClone(specialist.resultSchema),
    maxOutputTokens: specialist.maxOutputTokens,
    ...(request.routeId ? { select: { routeId: request.routeId } } : {}),
    ...(request.tools?.length ? { tools: structuredClone(request.tools) } : {}),
    delegation: { managerId: request.managerId, parentTurnId: request.parentTurnId, specialistId: specialist.id, mode: request.mode, depth: 1 },
  };
}

export interface RunSpecialistOptions extends Omit<RunTurnOptions, "input" | "afterSequence"> {
  /** Authenticated/server-owned manager identity. */
  managerId: string;
  request: DelegationRequest;
  specialist: Specialist;
}

/** Does not stream specialist text to the user, execute tools, or transfer session ownership. */
export async function runSpecialist(options: RunSpecialistOptions): Promise<SpecialistDelivery> {
  const request = structuredClone(options.request), specialist = structuredClone(options.specialist);
  if (options.managerId !== request.managerId) throw new RoutingError("manager_ownership_denied");
  const input = specialistInput(request, specialist);
  const identity: DeliveryIdentity = { delegationId: request.delegationId, managerId: request.managerId,
    parentTurnId: request.parentTurnId, specialistId: request.specialistId, childTurnId: input.turnId };
  const catalog = options.catalog.filter(r => specialist.allowedRouteIds.includes(r.id));
  for await (const event of runRoutedTurn({ ...options, input, catalog })) {
    if (event.type === "failed") return { ...identity, status: "failed", code: event.code };
    if (event.type === "completed") {
      if (event.result?.kind === "refusal") return { ...identity, status: "refused", reason: event.result.reason };
      if (event.result?.kind === "tool-calls") return { ...identity, status: "tool-proposal", calls: event.result.calls };
      if (event.result?.kind === "structured") return { ...identity,
        status: request.mode === "handoff" ? "handoff-proposal" : "result", value: event.result.value };
      return { ...identity, status: "failed", code: "specialist_result_missing" };
    }
  }
  return { ...identity, status: "failed", code: "specialist_incomplete" };
}

/** Pure manager decision record; the host must authorize/persist any real session transfer. */
export function acceptHandoff(delivery: SpecialistDelivery, managerId: string): {
  managerId: string; parentTurnId: string; specialistId: string; sourceTurnId: string; value: unknown;
} {
  if (delivery.managerId !== managerId || delivery.status !== "handoff-proposal") throw new RoutingError("handoff_not_authorized");
  return { managerId, parentTurnId: delivery.parentTurnId, specialistId: delivery.specialistId,
    sourceTurnId: delivery.childTurnId, value: structuredClone(delivery.value) };
}
