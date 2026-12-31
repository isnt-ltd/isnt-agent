import type { RoutedResult } from './index.js';

const utf8 = new TextEncoder();

function invalid(): never {
  throw new Error('invalid_routed_result');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Validate the terminal wire value before persistence or presentation. */
export function parseRoutedResult(value: unknown): RoutedResult {
  let nodes = 0;
  function checkJson(item: unknown, depth: number): void {
    if (++nodes > 8192 || depth > 16) invalid();
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (!item || typeof item !== 'object') invalid();
    const array = Array.isArray(item);
    if (
      array
        ? Object.getPrototypeOf(item) !== Array.prototype
        : ![null, Object.prototype].includes(Object.getPrototypeOf(item))
    )
      invalid();
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) invalid();
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length)))
        invalid();
      const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
      if (!descriptor.enumerable || !('value' in descriptor)) invalid();
      checkJson(descriptor.value, depth + 1);
    }
  }

  checkJson(value, 0);
  if (!isRecord(value) || utf8.encode(JSON.stringify(value)).length > 131072) invalid();
  switch (value.kind) {
    case 'refusal':
      if (
        !hasKeys(value, ['kind', 'reason']) ||
        typeof value.reason !== 'string' ||
        value.reason.length > 16384
      )
        invalid();
      break;
    case 'structured':
      if (!hasKeys(value, ['kind', 'value'])) invalid();
      break;
    case 'tool-calls': {
      if (
        !hasKeys(value, ['kind', 'calls']) ||
        !Array.isArray(value.calls) ||
        value.calls.length < 1 ||
        value.calls.length > 16
      )
        invalid();
      const ids = new Set<string>();
      const identifier = /^[A-Za-z0-9_-]{1,64}$/;
      for (const call of value.calls) {
        if (!isRecord(call) || !hasKeys(call, ['id', 'name', 'arguments'])) invalid();
        if (typeof call.id !== 'string' || !identifier.test(call.id) || ids.has(call.id)) invalid();
        if (typeof call.name !== 'string' || !identifier.test(call.name)) invalid();
        if (typeof call.arguments !== 'string' || utf8.encode(call.arguments).length > 65536) invalid();
        ids.add(call.id);
        let args: unknown;
        try {
          args = JSON.parse(call.arguments);
        } catch {
          invalid();
        }
        if (!isRecord(args)) invalid();
        checkJson(args, 0);
      }
      break;
    }
    default:
      invalid();
  }
  return structuredClone(value) as RoutedResult;
}
