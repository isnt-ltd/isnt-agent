import { CoverageError } from '../src/coverage.ts';
import { fetchBoundedJson } from './bounded-json.ts';
import { ParcelSourceHints } from './parcel-hints.ts';
import { isUsableSitus, parsePolygons, queryParcelFeatures } from './property-features.ts';
import type { Parcel, LandUse } from './discovery-data.ts';

type Bounds = [number, number, number, number];
type County = { geoid: string; county: string; state: string };
type Field = {
  name: string;
  alias?: string;
  type?: string;
  domain?: { codedValues?: { code: string | number; name: string }[] };
};
type Item = { id: string; title: string; url: string; orgId: string; area: number };
const portal = 'https://www.arcgis.com/sharing/rest/';
const itemPattern = /^[a-f0-9]{32}$/;
let hints = new ParcelSourceHints();
export function configureParcelSourceHints(directory: string) {
  hints = new ParcelSourceHints(directory);
}

// The catalog returns third-party URLs. Read only publisher-bound ArcGIS hosts
// or the exact public service families verified for these government catalogs.
const governmentRoots = [
  ['https://services.nconemap.gov/secure/rest/services/NC1Map_Parcels/', 'North Carolina'],
  ['https://gis.colorado.gov/public/rest/services/Address_and_Parcel/', 'Colorado'],
  ['https://vginmaps.vdem.virginia.gov/arcgis/rest/services/VA_Base_Layers/', 'Virginia'],
];
function eligibleItem(raw: any, bbox: Bounds, county: County): Item | null {
  if (
    raw?.type !== 'Feature Service' ||
    raw.access !== 'public' ||
    raw.contentStatus !== 'public_authoritative' ||
    !itemPattern.test(raw.id ?? '') ||
    typeof raw.title !== 'string' ||
    !/\bparcels?\b|\btax lots?\b/i.test(raw.title) ||
    /centroid|point|sample|historic|proposed|vacant|foreclos|delinquent|surplus|for sale|flood|sewer|easement|subdivision|conservation|publicly owned|protected|public access|state trust|restrictive covenant|map index|questionable split/i.test(
      raw.title,
    ) ||
    /non[\s-]?commercial|no commercial|not for (?:any )?commercial|commercial (?:use|purposes?) (?:is |are )?(?:not permitted|prohibited)|no solicitation/i.test(
      String(raw.licenseInfo ?? ''),
    )
  )
    return null;
  const [lo, hi] = Array.isArray(raw.extent) ? raw.extent : [];
  if (
    ![lo, hi].every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) ||
    lo[0] > bbox[0] ||
    lo[1] > bbox[1] ||
    hi[0] < bbox[2] ||
    hi[1] < bbox[3]
  )
    return null;
  let url: URL;
  try {
    url = new URL(raw.url);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[A-Za-z0-9_./-]+\/(?:FeatureServer|MapServer)(?:\/\d{1,4})?\/?$/i.test(url.pathname)
  )
    return null;
  const org = /^\/([a-z0-9]{16})\/arcgis\/rest\/services\//i.exec(url.pathname)?.[1];
  if (
    !(org && org === raw.orgId && /^services\d{0,2}\.arcgis\.com$/.test(url.hostname)) &&
    !governmentRoots.some(([root, state]) => state === county.state && url.href.startsWith(root))
  )
    return null;
  return {
    id: raw.id,
    orgId: raw.orgId,
    title: raw.title.slice(0, 100),
    url: url.href.replace(/\/$/, ''),
    area: (hi[0] - lo[0]) * (hi[1] - lo[1]),
  };
}

async function catalogJson(url: URL | string, signal: AbortSignal) {
  const metadata = await fetchBoundedJson(
    url,
    AbortSignal.any([signal, AbortSignal.timeout(6500)]),
    3 * 1024 * 1024,
  );
  if (!metadata || metadata.error) throw new Error('Parcel catalog unavailable.');
  return metadata;
}

function words(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/ +/g, ' ')
    .trim();
}
function publisherCovers(name: string, county: County) {
  const normalized = ' ' + words(name) + ' ',
    jurisdiction = words(county.county);
  const state = words(county.state);
  if (
    normalized.includes(' state of ' + state + ' ') ||
    normalized.includes(' ' + state + ' department of ')
  )
    return true;
  if (normalized.includes(' ' + jurisdiction + ' ')) return true;
  const parts = /^(.*) (county|parish|borough|city|municipality|census area)$/.exec(jurisdiction);
  return !!parts && normalized.includes(' ' + parts[2] + ' of ' + parts[1] + ' ');
}
function inventoryTitle(title: string, county: County) {
  // A parcel subset (e.g. tax sales, flood parcels) can also contain valid
  // residential rows. Only accept titles describing a general inventory.
  const allowed = new Set(
    words(
      county.county +
        ' ' +
        county.state +
        ' county city of the and with tax assessor assessors assessment statewide standard public published current cadastral cadastral composite real property ownership land parcels parcel polygon polygons map mapping layer data dataset gis polys polygons lots lot boundaries boundary address addresses information feature service open geodatabase',
    ).split(' '),
  );
  return words(title)
    .split(' ')
    .every((word) => allowed.has(word) || /^20[0-9]{2}$/.test(word));
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function fieldFor(fields: Field[], aliases: string[]) {
  for (const alias of aliases) {
    const match = fields.find(
      (f) =>
        /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(f.name) &&
        !/owner|mail|taxpayer/i.test(f.name + ' ' + (f.alias ?? '')) &&
        [f.name, f.alias ?? ''].some((s) => normalize(s) === alias),
    );
    if (match) return match;
  }
}
function fieldMapping(layer: any) {
  if (
    layer?.geometryType !== 'esriGeometryPolygon' ||
    !Array.isArray(layer.fields) ||
    !layer.capabilities?.split(',').some((s: string) => s.trim().toLowerCase() === 'query') ||
    !/geojson/i.test(layer.supportedQueryFormats ?? '')
  )
    return null;
  const fields = layer.fields.filter(
    (f: any) => typeof f?.name === 'string' && (!f.alias || typeof f.alias === 'string'),
  );
  const id = fieldFor(fields, [
    'parcelid',
    'assessorparcelnumber',
    'assessorsparcelnumber',
    'assessmentno',
    'parcelnumber',
    'nparno',
    'parno',
    'apn',
    'pin',
    'parcelno',
    'parcelpin',
    'taxparcelid',
  ]);
  const address = fieldFor(fields, [
    'fullsiteaddress',
    'fullsitusaddress',
    'fullpropertyaddress',
    'siteaddress',
    'propertyaddress',
    'parceladdress',
    'situsaddress',
    'physicaladdress',
    'situsadd',
    'siteadd',
    'siteaddr',
    'situsaddr',
    'propaddr',
    'situs',
    'prcladdr',
  ]);
  const use = fieldFor(fields, [
    'landusedescription',
    'taxparcelusecodedescription',
    'landusedesc',
    'landusedsc',
    'parusedesc',
    'usecodedescription',
    'usedescription',
    'usedesc',
    'propertyusedescription',
    'propertyclassdescription',
    'landuse',
    'propertyuse',
    'propertyclass',
    'landusecode',
    'usecode',
  ]);
  if (!id || !address || !use || address.type !== 'esriFieldTypeString') return null;
  const city = fieldFor(fields, [
    'siteaddresscity',
    'situscity',
    'sitecity',
    'propertycity',
    'scity',
  ]);
  const zip = fieldFor(fields, ['siteaddresszip', 'situszip', 'sitezip', 'propertyzip', 'szip']);
  return { id, address, use, city, zip };
}

function singleFamily(value: string) {
  const label = value.trim().toLowerCase().replace(/[-_/]/g, ' ').replace(/\s+/g, ' ');
  return /^(?:(?:res(?:idential)? )?(?:single|1|one) family(?: residential| dwelling| detached| residence| home| golf)?|sfr(?: grade [a-e](?:, [a-e])*(?:,? or [a-e])?(?:, w rk)?)?)$/.test(
    label,
  );
}

function stringValue(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

async function readLayer(
  item: Item,
  layerUrl: string,
  layer: any,
  county: County,
  bbox: Bounds,
  signal: AbortSignal,
) {
  if (
    typeof layer?.name !== 'string' ||
    !inventoryTitle(layer.name, county) ||
    layer.definitionExpression?.trim()
  )
    return null;
  const fields = fieldMapping(layer);
  if (!fields) return null;
  const codes = new Map<string, string>();
  for (const entry of fields.use.domain?.codedValues ?? []) {
    if (typeof entry?.name === 'string') codes.set(String(entry.code), entry.name);
  }
  const requested = [...new Set(Object.values(fields).flatMap((f) => (f ? [f.name] : [])))].join(
    ',',
  );
  const rows = await queryParcelFeatures(layerUrl + '/query', bbox, requested, signal);
  const parcels: Parcel[] = [],
    land: LandUse[] = [];
  for (const row of rows) {
    const p = row?.properties;
    const polygons = parsePolygons(row?.geometry);
    if (!p || !polygons.length) return null;
    const id = stringValue(p[fields.id.name]);
    const rawAddress = stringValue(p[fields.address.name]);
    const address = isUsableSitus(rawAddress) ? rawAddress : '';
    // Keep ambiguous and unclassified polygons so the spatial join cannot
    // promote an overlap into a unique match by dropping the other parcel.
    parcels.push({
      id,
      address: address
        ? [
            address,
            fields.city && stringValue(p[fields.city.name]),
            fields.zip && stringValue(p[fields.zip.name]),
          ]
            .filter(Boolean)
            .join(', ')
            .slice(0, 160)
        : '',
      polygons,
    });
    const raw = stringValue(p[fields.use.name]);
    const label = codes.get(raw) ?? raw;
    if (id && address && singleFamily(label))
      land.push({
        id,
        polygons,
        code: 'single-family',
        residentialLabel: 'Single-family residential',
      });
  }
  // An opaque classification, a dataset with no in-area records, or a layer
  // with addresses only cannot substantiate coverage for this neighborhood.
  if (!land.length) return null;
  return {
    parcels,
    land,
    catalogItemId: item.id,
    addressSource: (item.title + ' · ' + county.county + ', ' + county.state).slice(0, 256),
  };
}

async function probe(item: Item, county: County, bbox: Bounds, signal: AbortSignal) {
  const hosted = /^services[0-9]*[.]arcgis[.]com$/.test(new URL(item.url).hostname);
  if (hosted) {
    const org = await catalogJson(portal + 'portals/' + item.orgId + '?f=json', signal);
    if (org.id !== item.orgId || typeof org.name !== 'string' || !publisherCovers(org.name, county))
      return null;
  }
  const rootUrl = item.url.replace(/\/\d+$/, '');
  const root = await catalogJson(rootUrl + '?f=json', signal);
  if (hosted && root.serviceItemId !== item.id) return null;
  if (rootUrl !== item.url) {
    const layer = await catalogJson(item.url + '?f=json', signal);
    return readLayer(item, item.url, layer, county, bbox, signal);
  }
  if (!Array.isArray(root.layers)) return null;
  const layers = root.layers.filter(
    (l: any) =>
      Number.isSafeInteger(l?.id) &&
      l.id >= 0 &&
      l.id <= 9999 &&
      (root.layers.length === 1 || /parcel|tax.?lots/i.test(l.name ?? '')) &&
      !/point|centroid|historic|vacant|line|annotation/i.test(l.name ?? ''),
  );
  for (const entry of layers.slice(0, 3)) {
    const url = item.url + '/' + entry.id;
    const result = await readLayer(
      item,
      url,
      await catalogJson(url + '?f=json', signal),
      county,
      bbox,
      signal,
    );
    if (result) return result;
  }
  return null;
}

export async function discoverParcelSource(county: County, bbox: Bounds, caller: AbortSignal) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(24000)]);
  const tried = new Set<string>();
  let upstreamFailed = false;
  let limited: CoverageError | undefined;
  const attempt = async (item: Item | null) => {
    if (!item || !inventoryTitle(item.title, county) || tried.has(item.id)) return null;
    tried.add(item.id);
    try {
      return await probe(item, county, bbox, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      if (e instanceof CoverageError && e.code === 'area_too_large') limited = e;
      else upstreamFailed = true;
      return null;
    }
  };
  try {
    const prior = await hints.get(county.geoid);
    if (prior) {
      // A learned location is a hint. Recheck the catalog designation, extent,
      // schema and records for the new pin each time.
      try {
        const result = await attempt(
          eligibleItem(
            await catalogJson(portal + 'content/items/' + prior + '?f=json', signal),
            bbox,
            county,
          ),
        );
        if (result) return result;
      } catch {
        if (signal.aborted) signal.throwIfAborted();
        upstreamFailed = true;
      }
    }
    const url = new URL('search', portal);
    url.search = new URLSearchParams({
      f: 'json',
      q: '(title:parcels OR title:"tax lots") AND type:"Feature Service" AND contentstatus:public_authoritative',
      bbox: bbox.join(','),
      num: '100',
    }).toString();
    const catalog = await catalogJson(url, signal);
    if (!Array.isArray(catalog.results)) throw new Error('Invalid catalog response.');
    const items = catalog.results
      .map((raw: unknown) => eligibleItem(raw, bbox, county))
      .filter((i: Item | null): i is Item => !!i)
      .filter((i: Item) => inventoryTitle(i.title, county))
      .sort((a: Item, b: Item) => a.area - b.area);
    for (const item of items.slice(0, 6)) {
      const result = await attempt(item);
      if (result) {
        await hints.remember(county.geoid, item.id);
        return result;
      }
    }
  } catch {
    upstreamFailed = true;
  }
  const where = county.county + ', ' + county.state;
  if (limited) throw limited;
  if (upstreamFailed)
    throw new CoverageError(
      'source_unavailable',
      'Could not finish checking public parcel sources for ' + where + '. Try again.',
    );
  throw new CoverageError(
    'property_unavailable',
    'Pool Shark searched the public parcel catalog for ' +
      where +
      ' but could not verify parcel boundaries, street addresses and single-family use together for this area. Try a different neighborhood.',
  );
}
