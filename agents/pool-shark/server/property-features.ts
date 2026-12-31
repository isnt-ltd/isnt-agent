import { createHash } from 'node:crypto';
import { fetchBoundedJson } from './bounded-json.ts';
import { CoverageError } from '../src/coverage.ts';
import type { Bounds, Point, Polygon } from './discovery-data.ts';

const MAX_FEATURES = 2000;
const MAX_RESPONSE = 8 * 1024 * 1024;
// Keep encoded object IDs within the query-string limits of county GIS servers.
const PAGE_SIZE = 80;
const validId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id >= 0;

function readFeatures(result: any, fields: string): any[] {
  if (
    result?.type !== 'FeatureCollection' ||
    !Array.isArray(result.features) ||
    result.error ||
    !result.features.every(
      (feature: any) =>
        feature?.type === 'Feature' &&
        feature.properties &&
        typeof feature.properties === 'object' &&
        fields.split(',').every((field) => Object.hasOwn(feature.properties, field)) &&
        parsePolygons(feature.geometry).length,
    )
  )
    throw new Error('Invalid property features');
  return result.features;
}

function hasVerifiableIdentity(features: any[], fields: string): boolean {
  const ids = new Set<string>();
  const digests = new Map<string, boolean>();
  for (const feature of features) {
    const id = feature.id;
    const missingId = id === undefined || id === null;
    if (!missingId) {
      if (!(validId(id) || (typeof id === 'string' && id.trim() && id.length <= 256)))
        throw new Error('Invalid property feature ID');
      const key = String(id).trim();
      if (ids.has(key)) throw new Error('Duplicate property feature ID');
      ids.add(key);
    }
    // Some ArcGIS GeoJSON responses omit feature IDs. Compare the exact
    // requested fields and parsed geometry, retaining distinct geometries
    // even when they share an assessment or parcel number.
    const digest = createHash('sha256')
      .update(JSON.stringify(fields.split(',').map((field) => feature.properties[field])))
      .update(JSON.stringify(parsePolygons(feature.geometry)))
      .digest('hex');
    if (digests.has(digest) && (missingId || digests.get(digest))) return false;
    digests.set(digest, missingId);
  }
  return true;
}

function limited(result: any): boolean {
  return Boolean(result.exceededTransferLimit || result.properties?.exceededTransferLimit);
}

async function recoverFeatures(
  url: URL,
  fields: string,
  count: number,
  signal: AbortSignal,
): Promise<any[]> {
  const idsUrl = new URL(url);
  idsUrl.searchParams.set('f', 'json');
  idsUrl.searchParams.set('returnIdsOnly', 'true');
  idsUrl.searchParams.set('returnGeometry', 'false');
  idsUrl.searchParams.delete('outFields');
  idsUrl.searchParams.delete('resultRecordCount');
  const index = await fetchBoundedJson(idsUrl, signal, 64 * 1024);
  const ids = index?.objectIds;
  const idField = index?.objectIdFieldName;
  if (
    index?.error ||
    limited(index) ||
    typeof idField !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(idField) ||
    !Array.isArray(ids) ||
    ids.length !== count ||
    !ids.every(validId) ||
    new Set(ids).size !== count
  )
    throw new Error('Incomplete property index');

  const requested = [...new Set([...fields.split(','), idField])].join(',');
  const rows: any[] = [];
  // Each page receives an equal share of the recovery budget. At most 25
  // feature requests plus the ID index can follow the original read.
  const pageLimit = Math.floor(MAX_RESPONSE / Math.ceil(count / PAGE_SIZE));
  for (let start = 0; start < ids.length; start += PAGE_SIZE) {
    const pageIds = ids.slice(start, start + PAGE_SIZE);
    const pending = new Set<number>(pageIds);
    const pageUrl = new URL(url);
    pageUrl.searchParams.set('objectIds', pageIds.join(','));
    pageUrl.searchParams.set('outFields', requested);
    pageUrl.searchParams.set('resultRecordCount', String(pageIds.length));
    const result = await fetchBoundedJson(pageUrl, signal, pageLimit);
    const page = readFeatures(result, requested);
    if (limited(result) || page.length !== pageIds.length)
      throw new Error('Incomplete property page');
    for (const feature of page) {
      const objectId = feature.properties[idField];
      if (!validId(objectId) || !pending.delete(objectId)) throw new Error('Invalid property ID');
    }
    if (pending.size) throw new Error('Missing property ID');
    rows.push(...page);
  }
  if (!hasVerifiableIdentity(rows, requested))
    throw new Error('Unverified indexed property records');
  return rows;
}

/** Check the original situs field before adding city, state or ZIP. */
export function isUsableSitus(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const street = value.trim();
  if (!/\p{L}/u.test(street)) return false;
  const normalized = street
    .toUpperCase()
    .replace(/[.,/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    /^0+(?:\s|$)/.test(normalized) ||
    /^(?:NA|N A|NONE|NULL|TBD|UNKNOWN|UNASSIGNED|UNDETERMINED|NOT APPLICABLE|VACANT(?: LAND| LOT)?|LOT ONLY)$/.test(
      normalized,
    )
  )
    return false;
  return !/^(?:\d+\s+)?(?:UNKNOWN|UNAVAILABLE|CONFIDENTIAL|REDACTED|WITHHELD|UNASSIGNED|NOT AVAILABLE|NOT ASSIGNED|NO (?:(?:SITE|SITUS|PHYSICAL) )?ADDRESS)(?:\b|$)/.test(
    normalized,
  );
}

export function parsePolygons(geometry: unknown): Polygon[] {
  if (!geometry || typeof geometry !== 'object') return [];
  const g = geometry as { type?: string; coordinates?: unknown };
  const groups =
    g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  if (!Array.isArray(groups) || !groups.length) return [];
  const validPoint = (point: unknown): point is Point =>
    Array.isArray(point) &&
    point.length >= 2 &&
    typeof point[0] === 'number' &&
    typeof point[1] === 'number' &&
    Math.abs(point[0]) <= 180 &&
    Math.abs(point[1]) <= 90;
  const validRing = (ring: unknown): ring is Point[] =>
    Array.isArray(ring) &&
    ring.length >= 4 &&
    ring.every(validPoint) &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1];
  if (
    !groups.every((polygon) => Array.isArray(polygon) && polygon.length && polygon.every(validRing))
  )
    return [];
  return groups.map((polygon) => polygon.map((ring: Point[]) => ring.map(([x, y]) => [x, y])));
}

export async function queryParcelFeatures(
  endpoint: string,
  bbox: Bounds,
  fields: string,
  signal: AbortSignal,
): Promise<any[]> {
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries({
    where: '1=1',
    geometry: bbox.join(','),
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    outSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: fields,
    returnGeometry: 'true',
    f: 'geojson',
    resultRecordCount: String(MAX_FEATURES),
  }))
    url.searchParams.set(key, value);
  const countUrl = new URL(url);
  countUrl.searchParams.set('f', 'json');
  countUrl.searchParams.set('returnCountOnly', 'true');
  countUrl.searchParams.delete('outFields');
  countUrl.searchParams.delete('resultRecordCount');
  let count: number;
  try {
    const result = await fetchBoundedJson(countUrl, signal, 8192);
    count = result.count;
    if (result.error || !Number.isInteger(count) || count < 0) throw new Error('Invalid count');
  } catch {
    signal.throwIfAborted();
    throw new CoverageError(
      'source_unavailable',
      'Property source could not confirm record coverage. Retry the search.',
    );
  }
  if (count >= MAX_FEATURES)
    throw new CoverageError(
      'area_too_large',
      'Property records exceed the search limit. Choose a smaller area.',
    );
  if (count === 0) return [];
  try {
    const result = await fetchBoundedJson(url, signal, MAX_RESPONSE);
    const features = readFeatures(result, fields);
    if (features.length > count) throw new Error('Property count changed');
    if (limited(result) || features.length < count || !hasVerifiableIdentity(features, fields))
      return await recoverFeatures(url, fields, count, signal);
    return features;
  } catch {
    signal.throwIfAborted();
    throw new CoverageError(
      'source_unavailable',
      'Property source returned incomplete or invalid records. Retry or choose a smaller area.',
    );
  }
}
