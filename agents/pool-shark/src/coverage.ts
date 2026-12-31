export type CoverageCode =
  | 'outside_us'
  | 'property_unavailable'
  | 'imagery_unavailable'
  | 'source_unavailable'
  | 'area_too_large';

/** Only operator-facing messages belong here. Never pass through third-party error text. */
export class CoverageError extends Error {
  constructor(
    readonly code: CoverageCode,
    message: string,
  ) {
    super(message);
  }
}
