import { isCoordinate, type Coordinate } from './campaign.ts';

export type ReviewDecision = 'confirmed' | 'dismissed';
export type DiscoveryInput = { center: Coordinate; radiusMiles: number };
export type PoolCandidate = {
  id: string;
  center: Coordinate;
  address: string;
  areaSqM: number;
  score: number;
  landUse: string;
};
export type DiscoveryResult = {
  candidates: PoolCandidate[];
  parcelsChecked: number;
  eligibleParcels?: number;
  detected: number;
  truncated: boolean;
  imagerySource: string;
  addressSource: string;
  catalogItemId?: string;
  imageryDigest: string;
  imageryYear?: number;
};

export function validateDiscoveryInput(value: unknown): DiscoveryInput {
  const input = value as Partial<DiscoveryInput> | null;
  if (
    !input ||
    !isCoordinate(input.center) ||
    typeof input.radiusMiles !== 'number' ||
    !Number.isFinite(input.radiusMiles) ||
    input.radiusMiles < 0.25 ||
    input.radiusMiles > 0.5
  )
    throw new Error('Choose a search radius between 0.25 and 0.5 miles.');
  const { lat, lng } = input.center;
  return { center: { lat, lng }, radiusMiles: input.radiusMiles };
}

const validText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function exactKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
export function parseDiscoveryResult(value: unknown): DiscoveryResult | null {
  const r = value as Partial<DiscoveryResult> | null;
  if (
    !r ||
    typeof r !== 'object' ||
    !exactKeys(r, [
      'candidates',
      'parcelsChecked',
      'eligibleParcels',
      'detected',
      'truncated',
      'imagerySource',
      'addressSource',
      'catalogItemId',
      'imageryDigest',
      'imageryYear',
    ]) ||
    !Array.isArray(r.candidates) ||
    r.candidates.length > 24 ||
    !count(r.parcelsChecked) ||
    (r.eligibleParcels !== undefined &&
      (!count(r.eligibleParcels) || r.eligibleParcels > r.parcelsChecked)) ||
    !count(r.detected) ||
    r.detected < r.candidates.length ||
    typeof r.truncated !== 'boolean' ||
    r.truncated !== r.detected > r.candidates.length ||
    !validText(r.imagerySource, 256) ||
    !validText(r.addressSource, 256) ||
    (r.catalogItemId !== undefined &&
      (typeof r.catalogItemId !== 'string' || !/^[a-f0-9]{32}$/.test(r.catalogItemId))) ||
    typeof r.imageryDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(r.imageryDigest) ||
    (r.imageryYear !== undefined &&
      (!count(r.imageryYear) || r.imageryYear < 2020 || r.imageryYear > 2100))
  )
    return null;
  const ids = new Set<string>();
  for (const c of r.candidates) {
    if (
      !c ||
      typeof c !== 'object' ||
      !exactKeys(c, ['id', 'center', 'address', 'areaSqM', 'score', 'landUse']) ||
      !validText(c.id, 80) ||
      ids.has(c.id) ||
      !isCoordinate(c.center) ||
      !exactKeys(c.center, ['lat', 'lng']) ||
      !validText(c.address, 160) ||
      !validText(c.landUse, 80) ||
      typeof c.areaSqM !== 'number' ||
      !Number.isFinite(c.areaSqM) ||
      c.areaSqM <= 0 ||
      typeof c.score !== 'number' ||
      !Number.isFinite(c.score) ||
      c.score < 0 ||
      c.score > 1
    )
      return null;
    ids.add(c.id);
  }
  if (new TextEncoder().encode(JSON.stringify(value)).length > 8192) return null;
  return r as DiscoveryResult;
}
