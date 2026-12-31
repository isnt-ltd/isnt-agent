import { ProviderFailure, RoutingError } from "./types.ts";
import type { OutputSchema, ProviderResult, TurnInput } from "./types.ts";

const namePattern = /^[a-zA-Z0-9_-]{1,64}$/;
export function validName(value: unknown): value is string { return typeof value === "string" && namePattern.test(value); }

/** Strict object roots and all fields required are portable to strict OpenAI schemas. */
export function assertSchema(schema: OutputSchema): void {
  let nodes = 0;
  function visit(s: OutputSchema, depth: number): void {
    if (!s || typeof s !== "object" || Array.isArray(s) || depth > 8 || ++nodes > 256) throw new RoutingError("schema_limit_exceeded");
    const fields: Record<string, string[]> = {
      object: ["properties", "required", "additionalProperties"], array: ["items", "minItems", "maxItems"],
      string: ["enum", "minLength", "maxLength"], number: ["enum", "minimum", "maximum"],
      integer: ["enum", "minimum", "maximum"], boolean: ["enum"], null: ["enum"],
    };
    if (!Object.hasOwn(fields, s.type) || Object.keys(s).some(k => !["type", "description", ...fields[s.type]!].includes(k))) throw new RoutingError("schema_keyword_unsupported");
    if (s.description !== undefined && typeof s.description !== "string") throw new RoutingError("invalid_schema");
    if (s.type === "object") {
      if (!s.properties || Array.isArray(s.properties) || typeof s.properties !== "object" || s.additionalProperties !== false
        || !Array.isArray(s.required) || s.required.some(k => typeof k !== "string")
        || new Set(s.required).size !== s.required.length || s.required.length !== Object.keys(s.properties).length
        || Object.keys(s.properties).some(k => !s.required!.includes(k))) throw new RoutingError("invalid_schema");
      for (const child of Object.values(s.properties)) visit(child, depth + 1);
    }
    if (s.type === "array") { if (!s.items) throw new RoutingError("invalid_schema"); visit(s.items, depth + 1); }
    for (const [lo, hi] of [["minLength", "maxLength"], ["minItems", "maxItems"], ["minimum", "maximum"]] as const) {
      for (const key of [lo, hi]) if (s[key] !== undefined && (!Number.isFinite(s[key]) || (key !== "minimum" && key !== "maximum" && (!Number.isInteger(s[key]) || s[key]! < 0)))) throw new RoutingError("invalid_schema");
      if (s[lo] !== undefined && s[hi] !== undefined && s[lo]! > s[hi]!) throw new RoutingError("invalid_schema");
    }
    if (s.enum !== undefined) {
      if (!Array.isArray(s.enum) || s.enum.length === 0 || s.enum.length > 128 || s.enum.some(v => !matchesType(s.type, v))) throw new RoutingError("invalid_schema");
    }
  }
  if (schema?.type !== "object") throw new RoutingError("schema_root_must_be_object");
  visit(schema, 0);
  if (Buffer.byteLength(JSON.stringify(schema)) > 16_384) throw new RoutingError("schema_limit_exceeded");
}

function matchesType(type: OutputSchema["type"], value: unknown): boolean {
  return type === "null" ? value === null : type === "array" ? Array.isArray(value)
    : type === "object" ? !!value && typeof value === "object" && !Array.isArray(value)
    : type === "integer" ? typeof value === "number" && Number.isSafeInteger(value)
    : type === "number" ? typeof value === "number" && Number.isFinite(value) : typeof value === type;
}

/** Pure validation. Does not coerce, drop fields, repair or execute code. */
export function validateSchemaValue(schema: OutputSchema, value: unknown): boolean {
  if (!matchesType(schema.type, value)) return false;
  if (schema.enum && !schema.enum.some(v => v === value)) return false;
  if (typeof value === "string" && ((schema.minLength !== undefined && [...value].length < schema.minLength) || (schema.maxLength !== undefined && [...value].length > schema.maxLength))) return false;
  if (typeof value === "number" && ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) return false;
  if (Array.isArray(value)) return (schema.minItems === undefined || value.length >= schema.minItems)
    && (schema.maxItems === undefined || value.length <= schema.maxItems) && value.every(v => validateSchemaValue(schema.items!, v));
  if (schema.type === "object") {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj).every(k => Object.hasOwn(schema.properties!, k))
      && schema.required!.every(k => Object.hasOwn(obj, k))
      && Object.entries(schema.properties!).every(([k, s]) => validateSchemaValue(s, obj[k]));
  }
  return true;
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new ProviderFailure("invalid_json_result"); }
}

/** Runs centrally even if an adapter claims its output has already been validated. */
export function validateResult(input: TurnInput, text: string, result?: ProviderResult): ProviderResult | undefined {
  if (result?.kind === "refusal") {
    if (typeof result.reason !== "string" || result.reason.length > 16_384) throw new ProviderFailure("invalid_refusal");
    return { kind: "refusal", reason: result.reason };
  }
  if (result?.kind === "tool-calls") {
    if (!Array.isArray(result.calls) || result.calls.length === 0 || result.calls.length > 16 || !input.tools?.length || input.toolChoice === "none") throw new ProviderFailure("unexpected_tool_call");
    const ids = new Set<string>();
    for (const call of result.calls) {
      const tool = input.tools.find(t => t.name === call.name);
      if (!validName(call.id) || ids.has(call.id) || !tool || typeof call.arguments !== "string"
        || Buffer.byteLength(call.arguments) > 65_536
        || (typeof input.toolChoice === "object" && call.name !== input.toolChoice.name)) throw new ProviderFailure("invalid_tool_call");
      ids.add(call.id);
      if (!validateSchemaValue(tool.parameters, parse(call.arguments))) throw new ProviderFailure("tool_arguments_schema_mismatch");
    }
    return { kind: "tool-calls", calls: result.calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })) };
  }
  if (input.toolChoice === "required" || typeof input.toolChoice === "object") throw new ProviderFailure("required_tool_missing");
  if (input.responseSchema) {
    const value = parse(text);
    if (!validateSchemaValue(input.responseSchema.schema, value)) throw new ProviderFailure("response_schema_mismatch");
    return { kind: "structured", value };
  }
  if (input.output === "json") {
    const value = parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProviderFailure("json_object_required");
  }
  if (result) throw new ProviderFailure("unexpected_provider_result");
  return undefined;
}
