import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverParcelSource, configureParcelSourceHints } from '../server/parcel-catalog.ts';
import { CoverageError } from '../src/coverage.ts';

const bbox: [number, number, number, number] = [-80.9, 35.15, -80.89, 35.16];
const county = { geoid: '37119', county: 'Test County', state: 'North Carolina' };
const itemId = '1'.repeat(32),
  org = 'ABCDEF0123456789';
const service =
  'https://services3.arcgis.com/' + org + '/arcgis/rest/services/Parcels/FeatureServer';
const item = {
  id: itemId,
  title: 'County tax parcels',
  orgId: org,
  type: 'Feature Service',
  access: 'public',
  contentStatus: 'public_authoritative',
  extent: [
    [-81, 35],
    [-80, 36],
  ],
  url: service,
};
const polygon = {
  type: 'Polygon',
  coordinates: [
    [
      [-80.9, 35.15],
      [-80.89, 35.15],
      [-80.89, 35.16],
      [-80.9, 35.15],
    ],
  ],
};
const field = (name: string, alias: string) => ({ name, alias, type: 'esriFieldTypeString' });
const layer = {
  name: 'Tax parcels',
  geometryType: 'esriGeometryPolygon',
  capabilities: 'Query',
  supportedQueryFormats: 'JSON, geoJSON',
  fields: [
    field('PARID', 'Parcel ID'),
    field('STREET', 'Physical Address'),
    field('MAILADDR', 'Mailing address'),
    {
      ...field('LU', 'Property Use'),
      domain: {
        codedValues: [
          { code: '123', name: 'Single Family' },
          { code: '10', name: 'Commercial' },
        ],
      },
    },
  ],
};
const signal = new AbortController().signal;

test('discovers a published schema, reads only situs fields, remembers public IDs and rechecks after restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-shark-source-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  configureParcelSourceHints(dir);
  let searches = 0,
    refreshes = 0,
    qualified = true;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, options: RequestInit) => {
    assert.equal(options.redirect, 'error');
    const u = new URL(input);
    if (u.pathname.endsWith('/search')) {
      searches++;
      assert.equal(u.searchParams.get('bbox'), bbox.join(','));
      return Response.json({
        results: [
          { ...item, url: 'https://unused.example/FeatureServer' },
          ...(qualified ? [item] : []),
        ],
      });
    }
    if (u.pathname.endsWith('/items/' + itemId)) {
      refreshes++;
      return Response.json({
        ...item,
        contentStatus: qualified ? 'public_authoritative' : 'deprecated',
      });
    }
    if (u.pathname.endsWith('/portals/' + org))
      return Response.json({ id: org, name: 'Test County GIS' });
    assert.equal(u.hostname, 'services3.arcgis.com');
    if (u.pathname.endsWith('FeatureServer'))
      return Response.json({ serviceItemId: itemId, layers: [{ id: 1, name: 'Tax parcels' }] });
    if (u.pathname.endsWith('/1')) return Response.json(layer);
    assert(u.pathname.endsWith('/1/query'));
    if (u.searchParams.has('returnCountOnly')) return Response.json({ count: 2 });
    assert.equal(u.searchParams.get('outFields'), 'PARID,STREET,LU');
    return Response.json({
      type: 'FeatureCollection',
      features: ['123', '10'].map((use, i) => ({
        type: 'Feature',
        geometry: polygon,
        properties: { PARID: 'p' + i, STREET: '100 Example Rd', LU: use },
      })),
    });
  });
  const first = await discoverParcelSource(county, bbox, signal);
  assert.equal(first.parcels.length, 2);
  assert.equal(first.land.length, 1);
  assert.equal(first.land[0].id, 'p0');
  assert.equal(first.catalogItemId, itemId);
  assert.deepEqual(await readdir(dir), [county.geoid]);
  assert.equal(await readFile(join(dir, county.geoid), 'utf8'), itemId);
  configureParcelSourceHints(dir);
  assert.equal((await discoverParcelSource(county, bbox, signal)).catalogItemId, itemId);
  assert.deepEqual([searches, refreshes], [1, 1]);
  qualified = false;
  await assert.rejects(
    discoverParcelSource(county, bbox, signal),
    (e: unknown) => e instanceof CoverageError && e.code === 'property_unavailable',
  );
  assert.deepEqual([searches, refreshes], [2, 2]);
});

test('missing, out-of-area, nonpublic and restricted catalog entries never become property evidence', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: URL | string) => {
    assert.equal(new URL(input).pathname, '/sharing/rest/search');
    calls++;
    return Response.json({
      results: [
        { ...item, access: 'private' },
        {
          ...item,
          extent: [
            [-10, 2],
            [5, 3],
          ],
        },
        { ...item, contentStatus: 'deprecated' },
        { ...item, orgId: 'somethingelse123' },
        { ...item, url: service + '?token=placeholder' },
        { ...item, title: 'Vacant parcels' },
        { ...item, licenseInfo: 'Non-commercial use only' },
      ],
    });
  });
  await assert.rejects(
    discoverParcelSource({ ...county, geoid: '37117' }, bbox, signal),
    (e: unknown) =>
      e instanceof CoverageError &&
      e.code === 'property_unavailable' &&
      e.message.includes('Test County'),
  );
  assert.equal(calls, 1);
});

test('a catalog outage is retryable and does not become a no-coverage or zero-pool result', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: 503 } }));
  await assert.rejects(
    discoverParcelSource({ ...county, geoid: '37111' }, bbox, signal),
    (e: unknown) => e instanceof CoverageError && e.code === 'source_unavailable',
  );
});

test('qualifies the jurisdiction, underlying service, land-use and situs of a direct layer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-shark-qualification-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  configureParcelSourceHints(dir);
  let publisher = 'Other County GIS',
    rootId = itemId,
    street = '100 Example Rd',
    use = '123',
    catalogTitle = 'Tax parcels';
  let dataReads = 0;
  t.mock.method(globalThis, 'fetch', async (input: URL | string) => {
    const u = new URL(input);
    if (u.pathname.endsWith('/search'))
      return Response.json({ results: [{ ...item, title: catalogTitle, url: service + '/7' }] });
    if (u.pathname.endsWith('/portals/' + org)) return Response.json({ id: org, name: publisher });
    if (u.pathname.endsWith('/FeatureServer'))
      return Response.json({ serviceItemId: rootId, layers: [{ id: 7, name: 'Parcels' }] });
    if (u.pathname.endsWith('/7')) return Response.json(layer);
    if (u.searchParams.has('returnCountOnly')) return Response.json({ count: 1 });
    assert(u.pathname.endsWith('/7/query'));
    dataReads++;
    return Response.json({
      type: 'FeatureCollection',
      features: [
        {
          id: 23,
          type: 'Feature',
          geometry: polygon,
          properties: { PARID: 'p1', LU: use, STREET: street },
        },
      ],
    });
  });
  const refused = () =>
    assert.rejects(
      discoverParcelSource(county, bbox, signal),
      (e: unknown) => e instanceof CoverageError && e.code === 'property_unavailable',
    );
  await refused();
  publisher = 'Test County GIS';
  rootId = '2'.repeat(32);
  await refused();
  rootId = itemId;
  catalogTitle = 'Other County tax parcels';
  await refused();
  assert.equal(dataReads, 0);
  catalogTitle = 'Tax parcels';
  street = 'UNKNOWN';
  await refused();
  street = '100 Example Rd';
  use = 'UNK';
  await refused();
  assert.equal(dataReads, 2);
  assert.deepEqual(await readdir(dir), []);
});
