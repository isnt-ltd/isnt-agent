import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readProperties } from '../server/properties.ts';
import { isUsableSitus, parsePolygons, queryParcelFeatures } from '../server/property-features.ts';
import { CoverageError } from '../src/coverage.ts';

const controller = new AbortController();
const ring = [
  [-81.35, 28.51],
  [-81.34, 28.51],
  [-81.34, 28.52],
  [-81.35, 28.52],
  [-81.35, 28.51],
];
const polygon = { type: 'Polygon', coordinates: [ring] };
const input = { center: { lng: -81.345, lat: 28.515 }, radiusMiles: 0.25 };
const bbox: [number, number, number, number] = [-81.35, 28.51, -81.34, 28.52];
function feature(properties: object) {
  return { type: 'Feature', properties, geometry: polygon };
}
function collection(features: unknown[]) {
  return { type: 'FeatureCollection', features };
}
function jurisdiction(GEOID: string, NAME: string, STATE: string) {
  return { features: [{ attributes: { GEOID, NAME, STATE } }] };
}
function mockedFetch(t: TestContext, handler: (url: URL) => unknown) {
  t.mock.method(globalThis, 'fetch', async (url: URL | string) =>
    Response.json(handler(new URL(url))),
  );
}

test('Florida uses statewide official parcels, selects only documented single family use, and requests no owner fields', async (t) => {
  const rows = [
    feature({
      CO_NO: 58,
      PARCEL_ID: 'fixture-1',
      DOR_UC: '001',
      PHY_ADDR1: '123 Fixture Street',
      PHY_ADDR2: '',
      PHY_CITY: 'Fixture City',
      PHY_ZIPCD: 32801,
    }),
    feature({
      CO_NO: 58,
      PARCEL_ID: 'fixture-2',
      DOR_UC: '004',
      PHY_ADDR1: '456 Fixture Street',
      PHY_ADDR2: '',
      PHY_CITY: '',
      PHY_ZIPCD: null,
    }),
    feature({
      CO_NO: 58,
      PARCEL_ID: 'fixture-3',
      DOR_UC: '001',
      PHY_ADDR1: 'CONFIDENTIAL',
      PHY_ADDR2: '',
      PHY_CITY: '',
      PHY_ZIPCD: null,
    }),
  ];
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov') {
      assert.equal(url.searchParams.get('outFields'), 'GEOID,NAME,STATE');
      if (url.pathname.includes('/1/query')) {
        assert.equal(url.searchParams.get('geometryType'), 'esriGeometryPoint');
        return jurisdiction('12095', 'Orange County', '12');
      }
      assert.equal(url.searchParams.get('spatialRel'), 'esriSpatialRelWithin');
      return jurisdiction('12', 'Florida', '12');
    }
    assert.equal(url.hostname, 'services9.arcgis.com');
    if (url.searchParams.has('returnCountOnly')) return { count: rows.length };
    assert.equal(
      url.searchParams.get('outFields'),
      'CO_NO,PARCEL_ID,DOR_UC,PHY_ADDR1,PHY_ADDR2,PHY_CITY,PHY_ZIPCD',
    );
    return collection(rows);
  });
  const result = await readProperties(input, bbox, controller.signal);
  assert.equal(result.addressSource.includes('Florida Department of Revenue'), true);
  assert.equal(result.parcels[0].address, '123 Fixture Street, Fixture City, FL, 32801');
  assert.equal(result.parcels[2].address, '');
  assert.equal(result.parcels[0].id, result.land[0].id);
  assert.equal(result.land[0].residentialLabel, 'Single-family residential (Florida DOR 001)');
  assert.equal(result.land[1].residentialLabel, undefined);
});

test('Orange County retains official situs and SCAG single-family classification only', async (t) => {
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov')
      return jurisdiction('06059', 'Orange County', '06');
    if (url.searchParams.has('returnCountOnly')) return { count: 1 };
    if (url.hostname === 'ocgis.com')
      return collection([
        feature({
          AssessmentNo: '123-456',
          SiteAddress: '123 Fixture Street',
          SiteCityState: '',
          SiteZip5: '',
        }),
      ]);
    assert.equal(url.hostname, 'maps.scag.ca.gov');
    return collection([feature({ APN24: '123456', LU24: '1110' })]);
  });
  const result = await readProperties(input, bbox, controller.signal);
  assert.equal(result.parcels[0].id, '123456');
  assert.equal(result.land[0].id, '123456');
  assert.equal(result.land[0].residentialLabel, 'Single-family residential (SCAG 1110)');
});

test('Florida can finish the geometry request after the previous preferred-source deadline', async (t) => {
  const previousDeadline = new AbortController();
  const extendedDeadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.ok(ms === 12_000 || ms === 20_000);
    return ms === 12_000 ? previousDeadline.signal : extendedDeadline.signal;
  });
  t.mock.method(globalThis, 'fetch', async (target: URL | string, options?: RequestInit) => {
    const url = new URL(target);
    if (url.hostname === 'tigerweb.geo.census.gov') {
      if (url.pathname.includes('/0/query'))
        return Response.json(jurisdiction('12', 'Florida', '12'));
      assert.equal(url.searchParams.get('geometryType'), 'esriGeometryPoint');
      return Response.json(jurisdiction('12095', 'Orange County', '12'));
    }
    assert.equal(url.hostname, 'services9.arcgis.com');
    if (url.searchParams.has('returnCountOnly')) return Response.json({ count: 1 });
    previousDeadline.abort(new DOMException('Previous parcel deadline expired', 'TimeoutError'));
    options?.signal?.throwIfAborted();
    return Response.json(
      collection([
        feature({
          CO_NO: 58,
          PARCEL_ID: 'slow-fixture',
          DOR_UC: '001',
          PHY_ADDR1: '123 Fixture Street',
          PHY_ADDR2: '',
          PHY_CITY: 'Fixture City',
          PHY_ZIPCD: 32801,
        }),
      ]),
    );
  });
  const records = await readProperties(input, bbox, controller.signal);
  assert.equal(records.parcels[0].id, 'FL:58:slow-fixture');
});

test('outside-US, crossed coverage boundary and transient Census errors are separate', async (t) => {
  let mode = 'outside';
  mockedFetch(t, (url) => {
    assert.equal(url.hostname, 'tigerweb.geo.census.gov');
    if (mode === 'down') return { error: { message: 'private provider text' } };
    if (mode === 'outside' || url.pathname.includes('/0/query')) return { features: [] };
    return jurisdiction('12095', 'Orange County', '12');
  });
  const rejectCode = (code: string) => (error: unknown) =>
    error instanceof CoverageError && error.code === code;
  await assert.rejects(readProperties(input, bbox, controller.signal), rejectCode('outside_us'));
  mode = 'crossed';
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    rejectCode('property_unavailable'),
  );
  mode = 'down';
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    rejectCode('source_unavailable'),
  );
});

test('parcel query rejects silent truncation, excess counts and malformed polygons', async (t) => {
  let count = 3;
  mockedFetch(t, (url) =>
    url.searchParams.has('returnCountOnly')
      ? { count }
      : collection([feature({ example: 'fixture' })]),
  );
  const query = () =>
    queryParcelFeatures('https://example.invalid/query', bbox, 'example', controller.signal);
  await assert.rejects(
    query(),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
  count = 2000;
  await assert.rejects(
    query(),
    (error: unknown) => error instanceof CoverageError && error.code === 'area_too_large',
  );
  assert.deepEqual(parsePolygons({ type: 'Polygon', coordinates: [ring.slice(0, 4)] }), []);
  assert.deepEqual(
    parsePolygons({
      type: 'MultiPolygon',
      coordinates: [
        [ring],
        [
          [
            [0, 0],
            [1, 1],
            [1, 0],
            [0, 0],
          ],
        ],
      ],
    }).length,
    2,
  );
});

test('a county-limited source is not queried when the full search box crosses its coverage', async (t) => {
  mockedFetch(t, (url) => {
    assert.equal(url.hostname, 'tigerweb.geo.census.gov');
    if (url.searchParams.get('geometryType') === 'esriGeometryPoint')
      return jurisdiction('06059', 'Orange County', '06');
    assert.equal(url.searchParams.get('spatialRel'), 'esriSpatialRelWithin');
    return { features: [] };
  });
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    (error: unknown) =>
      error instanceof CoverageError &&
      error.code === 'property_unavailable' &&
      error.message.includes('Orange County, California'),
  );
});

test('truncated parcel responses recover all indexed IDs in bounded pages and reject duplicate or missing page IDs', async (t) => {
  const ids = Array.from({ length: 162 }, (_, index) => index + 1);
  let mode = 'complete';
  let pages = 0;
  mockedFetch(t, (url) => {
    if (url.searchParams.has('returnCountOnly')) return { count: ids.length };
    if (url.searchParams.has('returnIdsOnly'))
      return { objectIdFieldName: 'OBJECTID', objectIds: ids };
    const requested = url.searchParams.get('objectIds');
    if (!requested)
      return { ...collection([feature({ example: 'fixture' })]), exceededTransferLimit: true };
    assert.equal(url.searchParams.get('outFields'), 'example,OBJECTID');
    pages++;
    const page = requested.split(',').map(Number);
    const rows = page.map((OBJECTID) => feature({ example: 'fixture', OBJECTID }));
    if (page.length === 2 && mode === 'duplicate') rows[1] = rows[0];
    if (page.length === 2 && mode === 'missing') rows.pop();
    return collection(rows);
  });
  const query = () =>
    queryParcelFeatures('https://example.invalid/query', bbox, 'example', controller.signal);
  const rows = await query();
  assert.equal(pages, 3);
  assert.deepEqual(
    rows.map((row) => row.properties.OBJECTID),
    ids,
  );
  mode = 'duplicate';
  await assert.rejects(
    query(),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
  mode = 'missing';
  await assert.rejects(
    query(),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
});

test('offline preferred source attempts an authoritative alternative and distinguishes an unavailable preferred source', async (t) => {
  let catalogQueries = 0;
  let offline = true;
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov')
      return jurisdiction('06059', 'Orange County', '06');
    if (url.hostname === 'www.arcgis.com') {
      catalogQueries++;
      return { results: [] };
    }
    return offline ? { error: { message: 'offline' } } : { count: 0 };
  });
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    (error: unknown) =>
      error instanceof CoverageError &&
      error.code === 'source_unavailable' &&
      error.message.includes('no verified alternative'),
  );
  offline = false;
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'property_unavailable',
  );
  assert.equal(catalogQueries, 2);
});

test('Florida falls back to qualified Orange County parcels after verifying full county coverage', async (t) => {
  let countyVerified = false;
  const row = { SITUS: '123 Fixture Street', SITUS_CITY: 'Fixture City', SITUS_ZIP: '32801' };
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov') {
      if (url.pathname.includes('/0/query')) return jurisdiction('12', 'Florida', '12');
      if (url.searchParams.get('geometryType') === 'esriGeometryEnvelope') {
        assert.equal(url.searchParams.get('spatialRel'), 'esriSpatialRelWithin');
        countyVerified = true;
      }
      return jurisdiction('12095', 'Orange County', '12');
    }
    if (url.hostname === 'services9.arcgis.com') return { error: { message: 'offline' } };
    assert(countyVerified);
    assert.equal(url.hostname, 'vgispublic.ocpafl.org');
    if (url.searchParams.has('returnCountOnly')) return { count: 3 };
    assert.equal(url.searchParams.get('outFields'), 'PARCEL,DOR_CODE,SITUS,SITUS_CITY,SITUS_ZIP');
    return collection([
      feature({ ...row, PARCEL: '01-23-45-6789-01-001', DOR_CODE: '0103' }),
      feature({ ...row, PARCEL: '01-23-45-6789-01-002', DOR_CODE: '0001' }),
      feature({
        ...row,
        PARCEL: '01-23-45-6789-01-003',
        DOR_CODE: '0182',
        SITUS: 'CONFIDENTIAL',
      }),
    ]);
  });
  const records = await readProperties(input, bbox, controller.signal);
  assert.equal(records.pricingState, 'Florida');
  assert.match(records.addressSource, /Orange County Property Appraiser/);
  assert.equal(records.parcels[0].id, 'FL:12095:012345678901001');
  assert.equal(records.parcels[0].address, '123 Fixture Street, Fixture City, FL, 32801');
  assert.equal(records.parcels[0].id, records.land[0].id);
  assert.equal(records.land[0].residentialLabel, 'Single-family residential (OCPA 0103)');
  assert.deepEqual(
    records.land.slice(1).map((record) => record.residentialLabel),
    [undefined, undefined],
  );
  assert.equal(records.parcels[2].address, '');
});

test('a failed Orange County parcel lookup retains a temporary failure when statewide has no rows', async (t) => {
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov')
      return url.pathname.includes('/0/query')
        ? jurisdiction('12', 'Florida', '12')
        : jurisdiction('12095', 'Orange County', '12');
    if (url.hostname === 'services9.arcgis.com') return { count: 0 };
    if (url.hostname === 'www.arcgis.com') return { results: [] };
    assert.equal(url.hostname, 'vgispublic.ocpafl.org');
    return { error: { message: 'offline' } };
  });
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
});

test('Florida statewide fallback cannot silently narrow a cross-county search to one county', async (t) => {
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov') {
      if (url.pathname.includes('/0/query')) return jurisdiction('12', 'Florida', '12');
      if (url.searchParams.get('geometryType') === 'esriGeometryPoint')
        return jurisdiction('12095', 'Orange County', '12');
      return { features: [] };
    }
    assert.equal(url.hostname, 'services9.arcgis.com');
    return { error: { message: 'offline' } };
  });
  await assert.rejects(
    readProperties(input, bbox, controller.signal),
    (error: unknown) =>
      error instanceof CoverageError &&
      error.code === 'source_unavailable' &&
      error.message.includes('no verified alternative'),
  );
});

test('situs validation rejects clear placeholder values and retains known street names', () => {
  for (const value of [
    null,
    ' ',
    'UNKNOWN',
    '0',
    '0000',
    'N/A',
    'NA',
    'CONFIDENTIAL',
    'NOT AVAILABLE',
    '123 UNKNOWN',
    'VACANT',
    'Vacant land',
    'LOT ONLY',
    '0 Fixture Road',
    'NO SITUS ADDRESS',
  ]) {
    assert.equal(isUsableSitus(value), false, String(value));
  }
  assert.equal(isUsableSitus('123 Fixture Street'), true);
  assert.equal(isUsableSitus('NA Fixture Street'), true);
});

test('preferred source requires a genuinely addressed parcel ID matched to recognized single-family use', async (t) => {
  let mode = 'disjoint';
  let catalogQueries = 0;
  mockedFetch(t, (url) => {
    if (url.hostname === 'tigerweb.geo.census.gov')
      return jurisdiction('06059', 'Orange County', '06');
    if (url.hostname === 'www.arcgis.com') {
      catalogQueries++;
      return { results: [] };
    }
    if (url.searchParams.has('returnCountOnly')) return { count: 1 };
    if (url.hostname === 'ocgis.com')
      return collection([
        feature({
          AssessmentNo: '123-456',
          SiteAddress: mode === 'placeholder' ? 'UNKNOWN' : 'NA Fixture Street',
          SiteCityState: 'Fixture City, CA',
          SiteZip5: '00000',
        }),
      ]);
    assert.equal(url.hostname, 'maps.scag.ca.gov');
    return collection([
      feature({
        APN24: mode === 'disjoint' ? '654321' : '123456',
        LU24: mode === 'opaque' ? 'opaque-code' : '1110',
      }),
    ]);
  });
  for (mode of ['disjoint', 'placeholder', 'opaque']) {
    await assert.rejects(
      readProperties(input, bbox, controller.signal),
      (error: unknown) => error instanceof CoverageError && error.code === 'property_unavailable',
    );
  }
  assert.equal(catalogQueries, 3);
  mode = 'valid';
  const records = await readProperties(input, bbox, controller.signal);
  assert.equal(records.parcels[0].address, 'NA Fixture Street, Fixture City, CA, 00000');
  assert.equal(records.land[0].residentialLabel, 'Single-family residential (SCAG 1110)');
  assert.equal(catalogQueries, 3);
});

test('complete parcel responses reject duplicate feature IDs and duplicated records when IDs are missing', async (t) => {
  const original = feature({ example: 'same parcel' });
  const disjoint = {
    ...original,
    geometry: { type: 'Polygon', coordinates: [ring.map(([x, y]) => [x + 0.02, y])] },
  };
  let rows: object[] = [original, original];
  mockedFetch(t, (url) =>
    url.searchParams.has('returnCountOnly') ? { count: rows.length } : collection(rows),
  );
  const query = () =>
    queryParcelFeatures('https://example.invalid/query', bbox, 'example', controller.signal);
  const unavailable = (error: unknown) =>
    error instanceof CoverageError && error.code === 'source_unavailable';
  await assert.rejects(query(), unavailable);
  rows = [{ ...original, id: 1 }, original];
  await assert.rejects(query(), unavailable);
  rows = [
    { ...original, id: 'same-id' },
    { ...disjoint, id: 'same-id' },
  ];
  await assert.rejects(query(), unavailable);
  rows = [
    { ...original, id: 1 },
    { ...disjoint, id: '1' },
  ];
  await assert.rejects(query(), unavailable);
  rows = [{ ...original, id: {} }, disjoint];
  await assert.rejects(query(), unavailable);
  rows = [original, disjoint];
  assert.equal((await query()).length, 2);
});

test('identical parcel records without IDs can resolve to distinct publisher objects', async (t) => {
  const initial = feature({ use: 'fixture' });
  let pages = 0;
  mockedFetch(t, (url) => {
    if (url.searchParams.has('returnCountOnly')) return { count: 2 };
    if (url.searchParams.has('returnIdsOnly'))
      return { objectIdFieldName: 'oid', objectIds: [10, 12] };
    if (!url.searchParams.has('objectIds')) return collection([initial, initial]);
    pages++;
    assert.equal(url.searchParams.get('outFields'), 'use,oid');
    return collection([10, 12].map((oid) => feature({ use: 'fixture', oid })));
  });
  const result = await queryParcelFeatures(
    'https://example.invalid/query',
    bbox,
    'use',
    controller.signal,
  );
  assert.equal(pages, 1);
  assert.deepEqual(
    result.map((row) => row.properties.oid),
    [10, 12],
  );
});
