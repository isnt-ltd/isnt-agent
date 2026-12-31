import { CoverageError } from '../src/coverage.ts';
import type { DiscoveryInput } from '../src/discovery.ts';
import type { Bounds, LandUse, Parcel } from './discovery-data.ts';
import { fetchBoundedJson } from './bounded-json.ts';
import { discoverParcelSource } from './parcel-catalog.ts';
import { isUsableSitus, parsePolygons, queryParcelFeatures } from './property-features.ts';

const CENSUS =
  'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer';
const COUNTY =
  'https://ocgis.com/arcpub/rest/services/LegalLotsAttributeOpenData/FeatureServer/0/query';
const SCAG =
  'https://maps.scag.ca.gov/scaggis/rest/services/LDX/Existinglanduse_poly_OR/MapServer/0/query';
const FLORIDA =
  'https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0/query';
const ORANGE_COUNTY_FLORIDA =
  'https://vgispublic.ocpafl.org/server/rest/services/DynamicForJs/OCPA/MapServer/4/query';
// OCPA Property Use Codes, https://ocpaweb.ocpafl.org/codetables
const OCPA_SINGLE_FAMILY = new Set([
  '0100',
  '0101',
  '0102',
  '0103',
  '0104',
  '0105',
  '0106',
  '0130',
  '0131',
  '0135',
  '0140',
  '0194',
  '0195',
  '0196',
  '0197',
]);

const STATES: Record<string, string> = {
  '01': 'Alabama',
  '02': 'Alaska',
  '04': 'Arizona',
  '05': 'Arkansas',
  '06': 'California',
  '08': 'Colorado',
  '09': 'Connecticut',
  '10': 'Delaware',
  '11': 'District of Columbia',
  '12': 'Florida',
  '13': 'Georgia',
  '15': 'Hawaii',
  '16': 'Idaho',
  '17': 'Illinois',
  '18': 'Indiana',
  '19': 'Iowa',
  '20': 'Kansas',
  '21': 'Kentucky',
  '22': 'Louisiana',
  '23': 'Maine',
  '24': 'Maryland',
  '25': 'Massachusetts',
  '26': 'Michigan',
  '27': 'Minnesota',
  '28': 'Mississippi',
  '29': 'Missouri',
  '30': 'Montana',
  '31': 'Nebraska',
  '32': 'Nevada',
  '33': 'New Hampshire',
  '34': 'New Jersey',
  '35': 'New Mexico',
  '36': 'New York',
  '37': 'North Carolina',
  '38': 'North Dakota',
  '39': 'Ohio',
  '40': 'Oklahoma',
  '41': 'Oregon',
  '42': 'Pennsylvania',
  '44': 'Rhode Island',
  '45': 'South Carolina',
  '46': 'South Dakota',
  '47': 'Tennessee',
  '48': 'Texas',
  '49': 'Utah',
  '50': 'Vermont',
  '51': 'Virginia',
  '53': 'Washington',
  '54': 'West Virginia',
  '55': 'Wisconsin',
  '56': 'Wyoming',
  '60': 'American Samoa',
  '66': 'Guam',
  '69': 'Northern Mariana Islands',
  '72': 'Puerto Rico',
  '78': 'U.S. Virgin Islands',
};

type Jurisdiction = { geoid: string; county: string; state: string };
type PropertyRecords = {
  pricingState?: string;
  parcels: Parcel[];
  land: LandUse[];
  addressSource: string;
  catalogItemId?: string;
};

async function censusLookup(
  layer: 0 | 1,
  geometry: string,
  geometryType: 'esriGeometryPoint' | 'esriGeometryEnvelope',
  spatialRel: 'esriSpatialRelIntersects' | 'esriSpatialRelWithin',
  signal: AbortSignal,
): Promise<Jurisdiction[]> {
  const url = new URL(CENSUS + '/' + layer + '/query');
  for (const [key, value] of Object.entries({
    where: '1=1',
    geometry,
    geometryType,
    spatialRel,
    inSR: '4326',
    outFields: 'GEOID,NAME,STATE',
    returnGeometry: 'false',
    f: 'json',
  }))
    url.searchParams.set(key, value);
  try {
    const data = await fetchBoundedJson(url, signal, 64 * 1024);
    if (
      data.error ||
      data.exceededTransferLimit ||
      !Array.isArray(data.features) ||
      data.features.length > 20
    )
      throw new Error('Malformed Census response');
    return data.features.map((feature: any) => {
      const { GEOID, NAME, STATE } = feature.attributes ?? {};
      if (
        typeof GEOID !== 'string' ||
        !(layer === 0 ? /^\d{2}$/ : /^\d{5}$/).test(GEOID) ||
        typeof STATE !== 'string' ||
        !STATES[STATE] ||
        !GEOID.startsWith(STATE) ||
        typeof NAME !== 'string' ||
        !NAME.trim() ||
        NAME.length > 100
      )
        throw new Error('Malformed jurisdiction');
      return { geoid: GEOID, county: NAME, state: STATES[STATE] };
    });
  } catch {
    signal.throwIfAborted();
    throw new CoverageError(
      'source_unavailable',
      'US Census jurisdiction lookup is temporarily unavailable. Retry the search.',
    );
  }
}

function ocId(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[^0-9]/g, '') : '';
}

function address(...fields: unknown[]): string {
  if (!isUsableSitus(fields[0])) return '';
  return fields
    .filter((field): field is string => typeof field === 'string' && Boolean(field.trim()))
    .map((field) => field.trim())
    .join(', ')
    .slice(0, 160);
}

async function readOrangeCounty(bbox: Bounds, signal: AbortSignal): Promise<PropertyRecords> {
  const [rawParcels, rawLand] = await Promise.all([
    queryParcelFeatures(COUNTY, bbox, 'AssessmentNo,SiteAddress,SiteCityState,SiteZip5', signal),
    queryParcelFeatures(SCAG, bbox, 'APN24,LU24', signal),
  ]);
  return {
    parcels: rawParcels.map((f) => ({
      id: ocId(f.properties.AssessmentNo),
      address: address(f.properties.SiteAddress, f.properties.SiteCityState, f.properties.SiteZip5),
      polygons: parsePolygons(f.geometry),
    })),
    land: rawLand.map((f) => {
      const code = String(f.properties.LU24 ?? '');
      return {
        id: ocId(f.properties.APN24),
        code,
        polygons: parsePolygons(f.geometry),
        ...(/^111[0-3]$/.test(code)
          ? { residentialLabel: 'Single-family residential (SCAG ' + code + ')' }
          : {}),
      };
    }),
    addressSource: 'Orange County open parcel situs + SCAG 2024 existing land use',
  };
}

async function readFlorida(bbox: Bounds, signal: AbortSignal): Promise<PropertyRecords> {
  const features = await queryParcelFeatures(
    FLORIDA,
    bbox,
    'CO_NO,PARCEL_ID,DOR_UC,PHY_ADDR1,PHY_ADDR2,PHY_CITY,PHY_ZIPCD',
    signal,
  );
  const parcels: Parcel[] = [];
  const land: LandUse[] = [];
  for (const feature of features) {
    const p = feature.properties;
    const county =
      typeof p.CO_NO === 'string' || typeof p.CO_NO === 'number' ? String(p.CO_NO) : '';
    const parcel = typeof p.PARCEL_ID === 'string' ? p.PARCEL_ID.trim() : '';
    const id =
      /^\d{1,2}$/.test(county) && parcel && parcel.length <= 120
        ? 'FL:' + county.padStart(2, '0') + ':' + parcel
        : '';
    const code =
      typeof p.DOR_UC === 'string' || typeof p.DOR_UC === 'number' ? String(p.DOR_UC).trim() : '';
    const polygons = parsePolygons(feature.geometry);
    parcels.push({
      id,
      address:
        typeof p.PHY_ADDR1 === 'string' &&
        /^\d+[A-Za-z-]*\s+\S/.test(p.PHY_ADDR1.trim()) &&
        !/^0+\s/.test(p.PHY_ADDR1.trim())
          ? address(
              p.PHY_ADDR1,
              p.PHY_ADDR2,
              p.PHY_CITY,
              'FL',
              typeof p.PHY_ZIPCD === 'number' && /^\d{5}$/.test(String(p.PHY_ZIPCD))
                ? String(p.PHY_ZIPCD)
                : p.PHY_ZIPCD,
            )
          : '',
      polygons,
    });
    // Florida DOR NAL Field 5, Addendum E: 001 is Single Family.
    // Every feature remains in both spatial join sets to preserve ambiguity checks.
    land.push({
      id,
      code,
      polygons,
      ...(/^0{0,2}1$/.test(code)
        ? { residentialLabel: 'Single-family residential (Florida DOR 001)' }
        : {}),
    });
  }
  return {
    parcels,
    land,
    addressSource:
      'Florida Department of Revenue statewide cadastral parcel situs and DOR use code',
    catalogItemId: 'ef1bbf99e19647d0b240dac063c0fdd8',
  };
}

async function readOrangeCountyFlorida(
  bbox: Bounds,
  signal: AbortSignal,
): Promise<PropertyRecords> {
  const features = await queryParcelFeatures(
    ORANGE_COUNTY_FLORIDA,
    bbox,
    'PARCEL,DOR_CODE,SITUS,SITUS_CITY,SITUS_ZIP',
    signal,
  );
  const parcels: Parcel[] = [];
  const land: LandUse[] = [];
  for (const feature of features) {
    const { PARCEL, DOR_CODE, SITUS, SITUS_CITY, SITUS_ZIP } = feature.properties;
    const pin = typeof PARCEL === 'string' ? PARCEL.trim().replace(/-/g, '') : '';
    const id = /^\d{15}$/.test(pin) ? 'FL:12095:' + pin : '';
    const code = typeof DOR_CODE === 'string' ? DOR_CODE.trim() : '';
    const polygons = parsePolygons(feature.geometry);
    parcels.push({
      id,
      address:
        typeof SITUS === 'string' && /^[1-9]\d*[A-Za-z-]*\s+\S/.test(SITUS.trim())
          ? address(SITUS, SITUS_CITY, 'FL', SITUS_ZIP)
          : '',
      polygons,
    });
    land.push({
      id,
      code,
      polygons,
      ...(OCPA_SINGLE_FAMILY.has(code)
        ? { residentialLabel: 'Single-family residential (OCPA ' + code + ')' }
        : {}),
    });
  }
  return {
    parcels,
    land,
    addressSource: 'Orange County Property Appraiser parcel situs and property use code',
  };
}

function usableRecords(records: PropertyRecords): boolean {
  const residentialIds = new Set(
    records.land.filter((land) => land.id && land.residentialLabel).map((land) => land.id),
  );
  return records.parcels.some(
    (parcel) => parcel.id && parcel.address && residentialIds.has(parcel.id),
  );
}

async function readPreferred(
  preferred: typeof readOrangeCounty,
  bbox: Bounds,
  signal: AbortSignal,
  jurisdiction: Jurisdiction,
  countyVerified: () => Promise<boolean>,
  preferredTimeoutMs = 12_000,
): Promise<PropertyRecords> {
  const area = jurisdiction.county + ', ' + jurisdiction.state;
  let preferredUnavailable = false;
  try {
    const records = await preferred(
      bbox,
      AbortSignal.any([signal, AbortSignal.timeout(preferredTimeoutMs)]),
    );
    if (usableRecords(records)) return records;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CoverageError && error.code === 'area_too_large') throw error;
    preferredUnavailable = true;
  }

  if (await countyVerified()) {
    let fallbackSignal = signal;
    if (jurisdiction.geoid === '12095') {
      // The county layer and general catalog share the existing alternate-source budget.
      fallbackSignal = AbortSignal.any([signal, AbortSignal.timeout(24_000)]);
      try {
        const records = await readOrangeCountyFlorida(
          bbox,
          AbortSignal.any([fallbackSignal, AbortSignal.timeout(8_000)]),
        );
        if (usableRecords(records)) return records;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CoverageError && error.code === 'area_too_large') throw error;
        preferredUnavailable = true;
      }
    }
    try {
      return await discoverParcelSource(jurisdiction, bbox, fallbackSignal);
    } catch (error) {
      signal.throwIfAborted();
      if (
        !preferredUnavailable ||
        !(error instanceof CoverageError) ||
        error.code !== 'property_unavailable'
      )
        throw error;
    }
  }

  throw new CoverageError(
    preferredUnavailable ? 'source_unavailable' : 'property_unavailable',
    (preferredUnavailable
      ? 'Preferred property source is temporarily unavailable and no verified alternative covers the complete search near '
      : 'Preferred property source has no usable records and no verified alternative covers the complete search near ') +
      area +
      '. Retry, move the pin, or reduce the radius.',
  );
}

export async function readProperties(
  input: DiscoveryInput,
  bbox: Bounds,
  signal: AbortSignal,
): Promise<PropertyRecords> {
  const jurisdictions = await censusLookup(
    1,
    input.center.lng + ',' + input.center.lat,
    'esriGeometryPoint',
    'esriSpatialRelIntersects',
    signal,
  );
  if (!jurisdictions.length)
    throw new CoverageError(
      'outside_us',
      'The selected point is outside US Census county coverage. Choose a US land location.',
    );
  const first = jurisdictions[0];
  const area = first.county + ', ' + first.state;
  let records: PropertyRecords;
  if (jurisdictions.every((jurisdiction) => jurisdiction.state === 'Florida')) {
    const states = await censusLookup(
      0,
      bbox.join(','),
      'esriGeometryEnvelope',
      'esriSpatialRelWithin',
      signal,
    );
    if (states.length !== 1 || states[0].geoid !== '12')
      throw new CoverageError(
        'property_unavailable',
        'Search area crosses the Florida source boundary near ' +
          area +
          '. Move the pin or reduce the radius.',
      );
    records = await readPreferred(
      readFlorida,
      bbox,
      signal,
      first,
      async () => {
        const counties = await censusLookup(
          1,
          bbox.join(','),
          'esriGeometryEnvelope',
          'esriSpatialRelWithin',
          signal,
        );
        return (
          jurisdictions.length === 1 && counties.length === 1 && counties[0].geoid === first.geoid
        );
      },
      // The statewide layer needs time for both the count and geometry requests.
      20_000,
    );
  } else {
    const counties = await censusLookup(
      1,
      bbox.join(','),
      'esriGeometryEnvelope',
      'esriSpatialRelWithin',
      signal,
    );
    if (jurisdictions.length !== 1 || counties.length !== 1 || counties[0].geoid !== first.geoid)
      throw new CoverageError(
        'property_unavailable',
        'Search area crosses a county or coverage boundary near ' +
          area +
          '. Move the pin or reduce the radius.',
      );
    records =
      first.geoid === '06059'
        ? await readPreferred(readOrangeCounty, bbox, signal, first, async () => true)
        : await discoverParcelSource(first, bbox, signal);
  }
  if (!records.parcels.length || !records.land.length)
    throw new CoverageError(
      'property_unavailable',
      'Property or land-use records are unavailable in this area of ' +
        area +
        '. Move the pin or try another location.',
    );
  return { ...records, pricingState: first.state };
}
