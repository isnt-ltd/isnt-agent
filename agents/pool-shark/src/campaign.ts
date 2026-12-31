export interface Coordinate {
  lat: number;
  lng: number;
}

export interface GeocodeMatch {
  label: string;
  center: Coordinate;
}

export interface CampaignDraft {
  version: 1;
  name: string;
  center: Coordinate;
  centerLabel: string;
  radiusMiles: number;
  savedAt: string;
}

export const MIN_RADIUS_MILES = 0.25;
export const MAX_RADIUS_MILES = 5;
export const DEFAULT_RADIUS_MILES = 0.25;
export const DRAFT_STORAGE_KEY = 'pool-shark.campaign-draft.v1';

export function isCoordinate(value: unknown): value is Coordinate {
  if (!value || typeof value !== 'object') return false;
  const center = value as Partial<Coordinate>;
  return (
    typeof center.lat === 'number' &&
    Number.isFinite(center.lat) &&
    Math.abs(center.lat) <= 85.05112878 &&
    typeof center.lng === 'number' &&
    Number.isFinite(center.lng) &&
    Math.abs(center.lng) <= 180
  );
}

function validRadius(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_RADIUS_MILES &&
    value <= MAX_RADIUS_MILES
  );
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

/** Approximate area of a small circular search region in square miles. */
export function areaSquareMiles(radiusMiles: number): number {
  if (!validRadius(radiusMiles)) throw new Error('Radius is outside the supported range.');
  return Math.PI * radiusMiles ** 2;
}

/** Validate the same campaign scope before saving or handing it to a future agent job. */
export function createCampaignDraft(
  input: Omit<CampaignDraft, 'version' | 'savedAt'>,
): CampaignDraft {
  const draft = parseCampaignDraft({ ...input, version: 1, savedAt: new Date().toISOString() });
  if (!draft) throw new Error('Enter a campaign name and choose a valid search area.');
  return draft;
}

export function parseCampaignDraft(value: unknown): CampaignDraft | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<CampaignDraft>;
  if (
    candidate.version !== 1 ||
    !validText(candidate.name, 80) ||
    !isCoordinate(candidate.center) ||
    !validText(candidate.centerLabel, 256) ||
    !validRadius(candidate.radiusMiles) ||
    typeof candidate.savedAt !== 'string' ||
    !Number.isFinite(Date.parse(candidate.savedAt))
  )
    return null;
  return {
    version: 1,
    name: candidate.name.trim(),
    center: { lat: candidate.center.lat, lng: candidate.center.lng },
    centerLabel: candidate.centerLabel.trim(),
    radiusMiles: candidate.radiusMiles,
    savedAt: candidate.savedAt,
  };
}
