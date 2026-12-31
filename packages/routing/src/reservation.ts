import { RoutingError, type Candidate, type RoutePlan } from './types.ts';

function positiveUnits(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function assertPlannedModelUnits(value: unknown): asserts value is number {
  if (!positiveUnits(value)) throw new RoutingError('model_reservation_invalid');
}

/** Apply only to the complete selected fallback plan. Never trim that plan to
 * fit units or treat estimated money as a substitute for reserved units. */
export function modelReservation(
  candidates: readonly Candidate[],
  reservedUnits: number,
): NonNullable<RoutePlan['modelReservation']> {
  assertPlannedModelUnits(reservedUnits);
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 5)
    throw new RoutingError('model_reservation_invalid');
  let total = 0n;
  for (const candidate of candidates) {
    const route = candidate?.route;
    const units = route && Object.getOwnPropertyDescriptor(route, 'plannedAttemptUnits');
    if (!units || !('value' in units)) throw new RoutingError('model_reservation_invalid');
    assertPlannedModelUnits(units.value);
    total += BigInt(units.value);
  }
  // reservedUnits is a safe integer; checking before conversion also rejects
  // a sum that would overflow safe integer arithmetic.
  if (total > BigInt(reservedUnits)) throw new RoutingError('model_reservation_exceeded');
  return { reservedUnits, totalAttemptUnits: Number(total) };
}

/** Budgeted replay trusts the original pinned candidates, never the caller's
 * current catalog. Unbudgeted v1 plans retain their exact old replay shape. */
export function validatePinnedReservation(plan: RoutePlan, reservedUnits?: number) {
  const reservation = Object.getOwnPropertyDescriptor(plan, 'modelReservation');
  if (!reservation && !('modelReservation' in plan) && reservedUnits === undefined) return;
  const saved = reservation && 'value' in reservation ? reservation.value : undefined;
  if (
    reservedUnits === undefined ||
    !saved ||
    typeof saved !== 'object' ||
    Array.isArray(saved) ||
    Reflect.ownKeys(saved).length !== 2
  )
    throw new RoutingError('model_reservation_mismatch');
  const reserved = Object.getOwnPropertyDescriptor(saved, 'reservedUnits');
  const total = Object.getOwnPropertyDescriptor(saved, 'totalAttemptUnits');
  if (
    !reserved ||
    !('value' in reserved) ||
    !positiveUnits(reserved.value) ||
    !total ||
    !('value' in total) ||
    !positiveUnits(total.value) ||
    reserved.value !== reservedUnits
  )
    throw new RoutingError('model_reservation_mismatch');

  let recomputed: NonNullable<RoutePlan['modelReservation']>;
  try {
    recomputed = modelReservation(plan.candidates, reservedUnits);
  } catch {
    throw new RoutingError('model_reservation_mismatch');
  }
  if (recomputed.totalAttemptUnits !== total.value)
    throw new RoutingError('model_reservation_mismatch');
}
