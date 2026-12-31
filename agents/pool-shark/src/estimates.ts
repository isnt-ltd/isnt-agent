import { isCoordinate, type Coordinate } from './campaign.ts';

export type Region = 'Northeast' | 'Midwest' | 'South' | 'West';
const states: Record<Region, string> = {
  Northeast:
    'CT:Connecticut|ME:Maine|MA:Massachusetts|NH:New Hampshire|RI:Rhode Island|VT:Vermont|NJ:New Jersey|NY:New York|PA:Pennsylvania',
  Midwest:
    'IL:Illinois|IN:Indiana|MI:Michigan|OH:Ohio|WI:Wisconsin|IA:Iowa|KS:Kansas|MN:Minnesota|MO:Missouri|NE:Nebraska|ND:North Dakota|SD:South Dakota',
  South:
    'DE:Delaware|FL:Florida|GA:Georgia|MD:Maryland|NC:North Carolina|SC:South Carolina|VA:Virginia|DC:District of Columbia|WV:West Virginia|AL:Alabama|KY:Kentucky|MS:Mississippi|TN:Tennessee|AR:Arkansas|LA:Louisiana|OK:Oklahoma|TX:Texas',
  West: 'AK:Alaska|AZ:Arizona|CA:California|CO:Colorado|HI:Hawaii|ID:Idaho|MT:Montana|NV:Nevada|NM:New Mexico|OR:Oregon|UT:Utah|WA:Washington|WY:Wyoming',
};

export function regionForState(state: string): Region | null {
  const name = state.trim().toLowerCase();
  for (const region of Object.keys(states) as Region[]) {
    if (
      states[region]
        .toLowerCase()
        .split('|')
        .some((entry) => entry.split(':').includes(name))
    )
      return region;
  }
  return null;
}

export type EstimateKind = 'cleaning' | 'installation';
export interface EstimateScope {
  jobId: string;
  imageryDigest: string;
  subjectId: string;
  kind: EstimateKind;
}
export interface YardPhoto {
  address: string;
  center: Coordinate;
  imageryDigest: string;
  year: number;
  metersPerPixel: number;
  size: number;
  mask: string;
  photo: string;
}
export interface PoolConcept {
  lengthFt: number;
  widthFt: number;
  rotation: number;
  x: number;
  y: number;
}

export const rateFields = {
  cleaningVisit: 'Cleaning per visit',
  materialsFixed: 'Materials, fixed price',
  materialsSqFt: 'Materials per sq ft',
  laborHour: 'Labor per hour',
  equipmentDay: 'Equipment per day',
} as const;
type RateKey = keyof typeof rateFields;
/** All rate values are integer USD cents; null means unpriced, including on a new card. */
export type RateCard = Record<RateKey, number | null>;
const maxRateCents = 100_000_000;
const maxQuantity = 10_000;
const rateKeys = Object.keys(rateFields) as RateKey[];

export function blankRates(): RateCard {
  return {
    cleaningVisit: null,
    materialsFixed: null,
    materialsSqFt: null,
    laborHour: null,
    equipmentDay: null,
  };
}

export function parseRate(value: string): number | null {
  if (value.trim() === '') return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(value))
    throw new Error('Enter a USD amount with up to two decimal places.');
  const cents = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(cents) || cents > maxRateCents)
    throw new Error('Rate exceeds the supported limit.');
  return cents;
}

export function parseQuantity(value: string): number | null {
  if (value.trim() === '') return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(value))
    throw new Error('Enter a quantity with up to two decimal places.');
  const number = Number(value);
  if (!Number.isFinite(number) || number > maxQuantity)
    throw new Error('Quantity exceeds the supported limit.');
  return number;
}

function validRate(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= maxRateCents)
  );
}
function validQuantity(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= maxQuantity &&
      Math.abs(value * 100 - Math.round(value * 100)) < 1e-8)
  );
}
export function parseRateCard(value: unknown): RateCard | null {
  if (!value || typeof value !== 'object') return null;
  const card = value as RateCard;
  if (!rateKeys.every((key) => validRate(card[key]))) return null;
  return Object.fromEntries(rateKeys.map((key) => [key, card[key]])) as RateCard;
}

export interface EstimateDraftData extends EstimateScope {
  version: 1;
  region: Region | null;
  rates: RateCard;
  visits: number | null;
  materialsBasis: 'fixed' | 'sqft';
  materialsSqFt: number | null;
  hours: number | null;
  days: number | null;
  concept: PoolConcept;
  reviewed: boolean;
}

export function createEstimateDraft(
  scope: EstimateScope,
  region: Region | null,
  rates: RateCard,
): EstimateDraftData {
  return {
    ...scope,
    version: 1,
    region,
    rates: { ...rates },
    visits: 1,
    materialsBasis: 'fixed',
    materialsSqFt: null,
    hours: null,
    days: null,
    concept: { lengthFt: 20, widthFt: 10, rotation: 0, x: 48, y: 48 },
    reviewed: false,
  };
}

function validConcept(value: unknown): value is PoolConcept {
  if (!value || typeof value !== 'object') return false;
  const c = value as PoolConcept;
  return (
    [c.lengthFt, c.widthFt, c.rotation, c.x, c.y].every(Number.isFinite) &&
    c.lengthFt >= 5 &&
    c.lengthFt <= 100 &&
    c.widthFt >= 5 &&
    c.widthFt <= 100 &&
    c.rotation >= 0 &&
    c.rotation <= 359 &&
    c.x >= 0 &&
    c.x <= 96 &&
    c.y >= 0 &&
    c.y <= 96
  );
}

export function parseEstimateDraft(
  value: unknown,
  scope: EstimateScope,
  region: Region | null,
): EstimateDraftData | null {
  if (!value || typeof value !== 'object') return null;
  const draft = value as EstimateDraftData;
  const rates = parseRateCard(draft.rates);
  if (
    !rates ||
    draft.version !== 1 ||
    draft.jobId !== scope.jobId ||
    draft.imageryDigest !== scope.imageryDigest ||
    draft.subjectId !== scope.subjectId ||
    draft.kind !== scope.kind ||
    draft.region !== region ||
    ![draft.visits, draft.materialsSqFt, draft.hours, draft.days].every(validQuantity) ||
    (draft.visits !== null && !Number.isInteger(draft.visits)) ||
    !['fixed', 'sqft'].includes(draft.materialsBasis) ||
    !validConcept(draft.concept) ||
    typeof draft.reviewed !== 'boolean'
  )
    return null;
  return {
    ...scope,
    version: 1,
    region,
    rates,
    visits: draft.visits,
    materialsBasis: draft.materialsBasis,
    materialsSqFt: draft.materialsSqFt,
    hours: draft.hours,
    days: draft.days,
    concept: { ...draft.concept },
    reviewed: draft.reviewed,
  };
}

export function rateStorageKey(region: Region): string {
  return 'pool-shark.estimate.rates.v1.' + region;
}
export function draftStorageKey(scope: EstimateScope): string {
  return (
    'pool-shark.estimate.draft.v1.' +
    JSON.stringify([scope.jobId, scope.imageryDigest, scope.subjectId, scope.kind])
  );
}

export interface EstimateLine {
  description: string;
  unit: string;
  quantity: number | null;
  rate: number | null;
  amount: number | null;
}

function line(
  description: string,
  unit: string,
  quantity: number | null,
  rate: number | null,
): EstimateLine {
  return {
    description,
    unit,
    quantity,
    rate,
    amount:
      quantity === null || rate === null
        ? null
        : Math.round((rate * Math.round(quantity * 100)) / 100),
  };
}

export function estimateLines(draft: EstimateDraftData): EstimateLine[] {
  const r = draft.rates;
  return draft.kind === 'cleaning'
    ? [line('Pool cleaning', 'visit', draft.visits, r.cleaningVisit)]
    : [
        draft.materialsBasis === 'fixed'
          ? line('Materials', 'fixed', 1, r.materialsFixed)
          : line('Materials', 'sq ft', draft.materialsSqFt, r.materialsSqFt),
        line('Labor', 'hour', draft.hours, r.laborHour),
        line('Equipment', 'day', draft.days, r.equipmentDay),
      ];
}

export function estimateTotal(lines: EstimateLine[]): number | null {
  return lines.every(({ amount }) => amount !== null)
    ? lines.reduce((total, { amount }) => total + amount!, 0)
    : null;
}

export function formatMoney(cents: number | null): string {
  return cents === null
    ? 'Unpriced'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
}

export function validYardPhoto(yard: YardPhoto): boolean {
  if (
    !yard ||
    typeof yard !== 'object' ||
    yard.size !== 96 ||
    !isCoordinate(yard.center) ||
    !/^[a-f0-9]{64}$/.test(yard.imageryDigest) ||
    typeof yard.address !== 'string' ||
    !yard.address.trim() ||
    !Number.isInteger(yard.year) ||
    yard.year < 2020 ||
    yard.year > 2100 ||
    !Number.isFinite(yard.metersPerPixel) ||
    yard.metersPerPixel <= 0 ||
    yard.metersPerPixel > 2 ||
    typeof yard.mask !== 'string' ||
    typeof yard.photo !== 'string' ||
    yard.photo.length > 2_000_000 ||
    !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(yard.photo)
  )
    return false;
  try {
    return atob(yard.mask).length === Math.ceil(yard.size ** 2 / 8);
  } catch {
    return false;
  }
}

/** Return the pool footprint only when every overlapping native pixel is marked usable. */
export function poolFootprint(yard: YardPhoto, concept: PoolConcept): [number, number][] | null {
  if (!validYardPhoto(yard) || !validConcept(concept)) return null;
  const { x, y, lengthFt, widthFt, rotation } = concept;
  const length = (lengthFt * 0.3048) / yard.metersPerPixel / 2;
  const width = (widthFt * 0.3048) / yard.metersPerPixel / 2;
  const angle = (rotation * Math.PI) / 180;
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  const corners: [number, number][] = [
    [-length, -width],
    [length, -width],
    [length, width],
    [-length, width],
  ].map(([u, v]) => [x + u * cos - v * sin, y + u * sin + v * cos]);
  if (corners.some(([px, py]) => px < 0 || py < 0 || px > yard.size || py > yard.size)) return null;
  const mask = atob(yard.mask);
  const left = Math.floor(Math.min(...corners.map(([px]) => px)));
  const right = Math.ceil(Math.max(...corners.map(([px]) => px)));
  const top = Math.floor(Math.min(...corners.map(([, py]) => py)));
  const bottom = Math.ceil(Math.max(...corners.map(([, py]) => py)));
  // Test the two rotated axes after limiting to the footprint's horizontal/vertical extents.
  const pixelHalf = (Math.abs(cos) + Math.abs(sin)) / 2;
  for (let py = top; py < bottom; py++)
    for (let px = left; px < right; px++) {
      const dx = px + 0.5 - x,
        dy = py + 0.5 - y;
      if (
        Math.abs(dx * cos + dy * sin) >= length + pixelHalf ||
        Math.abs(-dx * sin + dy * cos) >= width + pixelHalf
      )
        continue;
      const bit = py * yard.size + px;
      if (!(mask.charCodeAt(bit >> 3) & (1 << (bit % 8)))) return null;
    }
  return corners;
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  );
export const SITE_VISIT_NOTE =
  'Aerial concept only. Verify current conditions, property boundaries, setbacks, utilities, access, dimensions and pricing in a site visit before making a commitment.';

/** Standalone, printable local file, using only escaped text and a validated embedded PNG. */
export function estimateHtml(draft: EstimateDraftData, address: string, yard?: YardPhoto): string {
  if (!draft.reviewed) throw new Error('Review the draft before downloading.');
  const lines = estimateLines(draft);
  const total = estimateTotal(lines);
  if (
    draft.kind === 'installation' &&
    (!yard ||
      yard.imageryDigest !== draft.imageryDigest ||
      yard.address !== address ||
      !poolFootprint(yard, draft.concept))
  )
    throw new Error('The concept does not fit the covered yard.');
  const points = yard && draft.kind === 'installation' ? poolFootprint(yard, draft.concept) : null;
  const concept =
    points && yard
      ? `<h2>Aerial concept</h2><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${yard.size} ${yard.size}" width="384" height="384" aria-label="To-scale pool concept"><image href="${yard.photo}" width="${yard.size}" height="${yard.size}"/><polygon points="${points.map((point) => point.join(',')).join(' ')}" fill="#67eee0" fill-opacity="0.75" stroke="#102431" stroke-width="0.5"/></svg><p>Source imagery ${yard.year} · ${draft.concept.lengthFt} × ${draft.concept.widthFt} ft · ${draft.concept.rotation}°</p><p>${SITE_VISIT_NOTE}</p>`
      : '';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pool Shark estimate draft</title><style>body{font:16px system-ui,sans-serif;color:#102431;max-width:760px;margin:32px auto;padding:0 20px}h1{color:#173140}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px 6px;border-bottom:1px solid #becdd0}svg{max-width:100%;height:auto;display:block}small{color:#355361}@media print{body{margin:0}}</style><h1>Pool Shark</h1><h2>${draft.kind === 'cleaning' ? 'Pool cleaning' : 'Pool installation'} estimate draft</h2><p>${escapeHtml(address)}</p><p>${draft.region ? escapeHtml(draft.region) + ' regional rate snapshot' : 'Region unavailable'} · USD</p><table><thead><tr><th>Item</th><th>Quantity</th><th>Unit rate</th><th>Amount</th></tr></thead><tbody>${lines.map((entry) => `<tr><td>${escapeHtml(entry.description)}</td><td>${entry.quantity ?? 'Unspecified'} ${entry.unit}</td><td>${formatMoney(entry.rate)}</td><td>${formatMoney(entry.amount)}</td></tr>`).join('')}</tbody></table><h3>Total ${formatMoney(total)}</h3><p>Operator-entered rates. Draft for review and verification before quoting.</p>${concept}</html>`;
}
