import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeArrayBuffer } from 'geotiff';
import { PNG } from 'pngjs';
import proj4 from 'proj4';
import type { PoolCandidate } from '../src/discovery.ts';
import {
  prepareAlternateViews,
  type PreparedDiscovery,
  type Point,
} from '../server/discovery-data.ts';
import { projectionFor, selectImageryGrids } from '../server/imagery.ts';

const coordinate = { lat: 33.7456, lng: -117.8678 };
const candidate: PoolCandidate = {
  id: 'candidate',
  center: { lat: coordinate.lat + 0.00004, lng: coordinate.lng + 0.00006 },
  address: '123 Fixture Street',
  areaSqM: 43,
  score: 0.9,
  landUse: 'Residential',
};
const signal = new AbortController().signal;

function pointIn(projection: string, location = coordinate): Point {
  return proj4('EPSG:4326', projection, [location.lng, location.lat]) as Point;
}
function pixel(image: PNG, column: number, row: number) {
  const offset = (row * image.width + column) * 4;
  return [...image.data.subarray(offset, offset + 4)];
}
function fixture(): PreparedDiscovery {
  const projection = projectionFor(26911)!;
  const center = pointIn(projection);
  const cell = 0.6;
  const width = 200;
  const height = 200;
  const origin: Point = [center[0] - 61.2, center[1] + 59.4];
  const rgb = new Uint8Array(width * height * 3).fill(100);
  const coverage = new Uint8Array(width * height).fill(1);
  const point = pointIn(projection, candidate.center);
  const column = Math.floor((point[0] - origin[0]) / cell);
  const row = Math.floor((origin[1] - point[1]) / cell);
  rgb.set([35, 165, 180], (row * width + column) * 3);
  coverage[row * width + column + 5] = 0;
  return {
    input: { center: coordinate, radiusMiles: 0.25 },
    center,
    origin,
    width,
    height,
    projection,
    cell,
    radius: 55,
    rgb,
    coverage,
    parcels: [],
    land: [],
    imageryDigest: 'a'.repeat(64),
    imageryYear: 2025,
  };
}
function olderFixture() {
  const projection = projectionFor(32611)!;
  const center = pointIn(projection);
  const x = Math.floor(center[0]) - 80;
  const y = Math.ceil(center[1]) + 80;
  const width = 160;
  const height = 160;
  const props = {
    gsd: 1,
    datetime: '2022-05-03T00:00:00Z',
    'proj:epsg': 32611,
    'proj:bbox': [x, y - height, x + width, y],
    'proj:shape': [height, width],
    'proj:transform': [1, 0, x, 0, -1, y],
  };
  const grid = selectImageryGrids(
    {
      features: [
        {
          properties: props,
          assets: { image: { href: 'https://naipeuwest.blob.core.windows.net/naip/older.tif' } },
        },
      ],
    },
    coordinate,
    25,
  )[0];
  const pixels = new Uint8Array(width * height * 3).fill(80);
  const olderPoint = pointIn(projection, candidate.center);
  const column = Math.floor(olderPoint[0] - x);
  const row = Math.floor(y - olderPoint[1]);
  pixels.set([55, 125, 170], (row * width + column) * 3);
  const bytes = writeArrayBuffer(pixels, {
    width,
    height,
    BitsPerSample: [8, 8, 8],
    ModelPixelScale: [1, 1, 0],
    ModelTiepoint: [0, 0, 0, x, y, 0],
    ProjectedCSTypeGeoKey: 32611,
    GTModelTypeGeoKey: 1,
    GTRasterTypeGeoKey: 1,
  });
  return { grid, bytes };
}

test('wide view retains native pixels, coverage and candidate center; unknown or uncovered views are null', async () => {
  const prepared = fixture();
  const outside = { ...candidate, id: 'outside', center: { lat: 0, lng: 0 } };
  const alternate = prepareAlternateViews(prepared, [candidate, outside]);
  prepared.rgb.fill(0); // Crops are independent of the large prepared raster after construction.
  const wide = PNG.sync.read((await alternate(candidate.id, 'wide', signal))!);
  assert.equal(wide.width, 192);
  assert.equal(wide.height, 192);
  assert.deepEqual(pixel(wide, 96, 96), [35, 165, 180, 255]);
  assert.deepEqual(pixel(wide, 101, 96), [0, 0, 0, 0]);
  assert.deepEqual(pixel(wide, 0, 0), [0, 0, 0, 0]);
  assert.equal(await alternate(outside.id, 'wide', signal), null);
  assert.equal(await alternate(candidate.id, 'older', signal), null);
  assert.equal(await alternate('missing', 'wide', signal), null);
});

test('older view refreshes the token once lazily, independently projects coordinates and shares acquisition', async (t) => {
  const { grid, bytes } = olderFixture();
  const prepared = fixture();
  prepared.olderGrid = grid;
  const other = { ...candidate, id: 'second', center: coordinate };
  const beyondOlder = {
    ...candidate,
    id: 'beyond',
    center: { lat: coordinate.lat + 0.0004, lng: coordinate.lng },
  };
  let tokens = 0;
  let ranges = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/token/naip')) {
      tokens++;
      return Response.json({ token: 'fixture=1' });
    }
    ranges++;
    assert.equal(target.search, '?fixture=1');
    assert.equal(target.pathname, '/naip/older.tif');
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(options.headers).get('range') ?? '');
    assert.ok(range);
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), bytes.byteLength - 1);
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}` },
    });
  });
  const alternate = prepareAlternateViews(prepared, [candidate, other, beyondOlder]);
  await alternate(candidate.id, 'wide', signal);
  assert.equal(tokens, 0);
  assert.equal(ranges, 0);
  const [first, second, absent] = await Promise.all([
    alternate(candidate.id, 'older', signal),
    alternate(other.id, 'older', signal),
    alternate(beyondOlder.id, 'older', signal),
  ]);
  assert.ok(first && second);
  assert.equal(absent, null);
  const image = PNG.sync.read(first);
  assert.equal(image.width, 96);
  assert.deepEqual(pixel(image, 48, 48), [55, 125, 170, 255]);
  assert.deepEqual(pixel(PNG.sync.read(second), 48, 48), [80, 80, 80, 255]);
  assert.equal(pixel(image, 0, 0)[3], 0);
  assert.equal(tokens, 1);
  assert.ok(ranges > 0);
  const reads = ranges;
  assert.deepEqual(await alternate(candidate.id, 'older', signal), first);
  assert.equal(ranges, reads);
});

test('equal/newer acquisitions are unavailable and failed older acquisition is cached as unavailable', async (t) => {
  const { grid } = olderFixture();
  const prepared = fixture();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(null, { status: 503 });
  });
  prepared.olderGrid = { ...grid, imageryYear: 2025 };
  const same = prepareAlternateViews(prepared, [candidate]);
  assert.equal(await same(candidate.id, 'older', signal), null);
  assert.equal(requests, 0);
  prepared.olderGrid = grid;
  const failed = prepareAlternateViews(prepared, [candidate]);
  assert.equal(await failed(candidate.id, 'older', signal), null);
  assert.equal(await failed(candidate.id, 'older', signal), null);
  assert.equal(requests, 1);
});
