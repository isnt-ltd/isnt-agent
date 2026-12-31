import { ApiError } from './types.js';

export const PUBLIC_MAX_OUTSTANDING = 16;
export const PUBLIC_MAX_CONCURRENT = 2;
export const PUBLIC_DEFAULT_TURNS_PER_HOUR = 60;
export const ADMISSION_WINDOW_MS = 60 * 60 * 1000;

/** Host-owned policy; main calls this only for the public model profile. */
export function publicAdmissionOptions(env: NodeJS.ProcessEnv = process.env): AdmissionOptions {
  const value = env.PUBLIC_MODEL_MAX_TURNS_PER_HOUR;
  if (value !== undefined && !/^[1-9][0-9]*$/.test(value)) {
    throw new Error('PUBLIC_MODEL_MAX_TURNS_PER_HOUR must be a positive safe integer.');
  }
  const maxPerHour = value === undefined ? PUBLIC_DEFAULT_TURNS_PER_HOUR : Number(value);
  hourlyLimit({maxPerHour});
  return {maxOutstanding: PUBLIC_MAX_OUTSTANDING, maxPerHour};
}

export interface AdmissionOptions {
  maxOutstanding?: number;
  maxPerHour?: number;
}

export function admissionLimit(options: AdmissionOptions): number | undefined {
  const limit = options.maxOutstanding;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('maxOutstanding must be a positive safe integer.');
  }
  return limit;
}

export function capacityExceeded() {
  return new ApiError(
    429,
    'admission_limit',
    'The server has reached its outstanding turn limit. Wait for a turn to finish before submitting a new request.'
  );
}

export function hourlyLimit(options: AdmissionOptions): number | undefined {
  const limit = options.maxPerHour;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('maxPerHour must be a positive safe integer.');
  }
  return limit;
}

export function budgetExceeded() {
  return new ApiError(
    429,
    'admission_budget',
    'The server has reached its rolling hourly turn budget. Wait for earlier admissions to expire before submitting a new request.'
  );
}
