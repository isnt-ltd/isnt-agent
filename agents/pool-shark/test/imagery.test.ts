import assert from 'node:assert/strict';
import { test } from 'node:test';
import proj4 from 'proj4';
import { writeArrayBuffer } from 'geotiff';
import { projectionFor, selectImageryGrids } from '../server/imagery.ts';
import { CoverageError } from '../src/coverage.ts';
import { readImagery, readCompatibleImagery } from '../server/discovery-data.ts';

const florida = { lat: 25.73, lng: -80.25 };
const oc = { lat: 33.7456, lng: -117.8678 };
function tile(coordinate = florida, epsg = 26917, cell = 0.3, year = 2023, shift = 0, span = 6000) {
  const point = proj4('EPSG:4326', projectionFor(epsg)!, [coordinate.lng, coordinate.lat]);
  const x = Math.floor(point[0] / cell) * cell - 3000 * cell + shift;
  const y = Math.ceil(point[1] / cell) * cell + 3000 * cell;
  return {
    properties: {
      gsd: cell,
      datetime: year + '-01-03T00:00:00Z',
      'proj:epsg': epsg,
      'proj:bbox': [x, y - 6000 * cell, x + span * cell, y],
      'proj:shape': [6000, span],
      'proj:transform': [cell, 0, x, 0, -cell, y, 0, 0, 1],
    },
    assets: { image: { href: 'https://naipeuwest.blob.core.windows.net/naip/fixture.tif' } },
  };
}
test('selects recent native grid for OC and Florida, including legacy projection metadata', () => {
  const a = tile(oc, 26911, 0.6, 2024);
  const grid = selectImageryGrids({ features: [a] }, oc, 402)[0];
  assert.equal(grid.cell, 0.6);
  assert.equal(grid.imageryYear, 2024);
  assert.match(grid.projection, /zone=11/);
  const b = tile();
  const next = selectImageryGrids({ features: [b] }, florida, 402)[0];
  assert.equal(next.cell, 0.3);
  assert.equal(next.imageryYear, 2023);
  assert.match(next.projection, /zone=17/);
  assert.ok(next.windows[0].left >= 0);
});
test('prefers recent full coverage but falls back to older compatible grid within area limit', () => {
  const latest = tile(florida, 26917, 0.3, 2025);
  const old = tile(florida, 26917, 0.6, 2022);
  assert.deepEqual(
    selectImageryGrids({ features: [old, latest] }, florida, 402).map((grid) => grid.imageryYear),
    [2025, 2022],
  );
  assert.equal(selectImageryGrids({ features: [latest, old] }, florida, 804)[0].imageryYear, 2022);
  assert.throws(
    () => selectImageryGrids({ features: [latest] }, florida, 804),
    (error: unknown) => error instanceof CoverageError && error.code === 'area_too_large',
  );
});
test('rejects incomplete, unaligned, conflicting or untrusted imagery tiles', () => {
  const left = tile(florida, 26917, 0.3, 2023, 0, 3000);
  const misaligned = tile(florida, 26917, 0.3, 2023, 900.15, 3000);
  const fail = (features: unknown[]) =>
    assert.throws(
      () => selectImageryGrids({ features }, florida, 402),
      (error: unknown) => error instanceof CoverageError && error.code === 'imagery_unavailable',
    );
  fail([left, misaligned]);
  const right = tile(florida, 26917, 0.3, 2023, 900, 3000);
  assert.equal(selectImageryGrids({ features: [left, right] }, florida, 402)[0].windows.length, 2);
  const invalid = tile();
  invalid.assets.image.href = 'https://example.test/naip/fixture.tif';
  fail([invalid]);
  const bad = tile();
  bad.properties['proj:transform'][1] = 0.1;
  fail([bad]);
  assert.throws(
    () => selectImageryGrids({ features: [], links: [{ rel: 'next' }] }, florida, 402),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
});

test('bounded TIFF reads reject CRS mismatch and distinguish transit failure', async (t) => {
  const item = tile(florida, 26917, 0.6, 2023);
  const point = proj4('EPSG:4326', projectionFor(26917)!, [florida.lng, florida.lat]);
  const x = Math.floor(point[0] / 0.6) * 0.6 - 60;
  const y = Math.ceil(point[1] / 0.6) * 0.6 + 60;
  item.properties['proj:bbox'] = [x, y - 120, x + 120, y];
  item.properties['proj:shape'] = [200, 200];
  item.properties['proj:transform'] = [0.6, 0, x, 0, -0.6, y, 0, 0, 1];
  const grid = selectImageryGrids({ features: [item] }, florida, 10)[0];
  const pixels = new Uint8Array(200 * 200 * 3).fill(100);
  const buffer = (epsg: number, nodata = false) =>
    writeArrayBuffer(nodata ? new Uint8Array(pixels.length) : pixels, {
      width: 200,
      height: 200,
      BitsPerSample: [8, 8, 8],
      ModelPixelScale: [0.6, 0.6, 0],
      ModelTiepoint: [0, 0, 0, x, y, 0],
      ProjectedCSTypeGeoKey: epsg,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
      ...(nodata ? { GDAL_NODATA: '0' } : {}),
    });
  let bytes = buffer(26917);
  let olderBytes = bytes;
  let fail = false;
  const requested = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const path = new URL(url).pathname;
    requested.add(path);
    const data = path.endsWith('/2022.tif') ? olderBytes : bytes;
    if (fail) return new Response(null, { status: 503 });
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(options.headers).get('range') ?? '');
    assert.ok(range);
    const start = Number(range[1]),
      end = Math.min(Number(range[2]), data.byteLength - 1);
    return new Response(data.slice(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + data.byteLength },
    });
  });
  const signal = new AbortController().signal;
  const image = await readImagery(grid, 'fixture-token', signal);
  assert.ok(image.rgb.every((v) => v === 100));
  assert.ok(image.coverage.every((v) => v === 1));
  bytes = buffer(26911);
  await assert.rejects(
    readImagery(grid, 'fixture-token', signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'imagery_unavailable',
  );
  const older = structuredClone(item);
  older.properties.datetime = '2022-01-03T00:00:00Z';
  older.assets.image.href = 'https://naipeuwest.blob.core.windows.net/naip/2022.tif';
  const oldest = structuredClone(item);
  oldest.properties.datetime = '2021-01-03T00:00:00Z';
  oldest.assets.image.href = 'https://naipeuwest.blob.core.windows.net/naip/2021.tif';
  const grids = selectImageryGrids({ features: [item, older, oldest] }, florida, 10);
  assert.deepEqual(
    grids.map((grid) => grid.imageryYear),
    [2023, 2022],
  );
  const recovered = await readCompatibleImagery(grids, 'fixture-token', signal);
  assert.equal(recovered.grid.imageryYear, 2022);
  assert.ok(recovered.coverage.every((v) => v === 1));
  assert.ok(recovered.rgb.every((v) => v === 100));
  bytes = buffer(26917, true);
  await assert.rejects(
    readImagery(grid, 'fixture-token', signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'imagery_unavailable',
  );
  assert.equal(
    (await readCompatibleImagery(grids, 'fixture-token', signal)).grid.imageryYear,
    2022,
  );
  olderBytes = bytes;
  await assert.rejects(
    readCompatibleImagery(grids, 'fixture-token', signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'imagery_unavailable',
  );
  assert.ok(!requested.has('/naip/2021.tif'));
  fail = true;
  await assert.rejects(
    readImagery(grid, 'fixture-token', signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
  requested.clear();
  await assert.rejects(
    readCompatibleImagery(grids, 'fixture-token', signal),
    (error: unknown) => error instanceof CoverageError && error.code === 'source_unavailable',
  );
  assert.deepEqual([...requested], ['/naip/fixture.tif']);
  const abort = new AbortController();
  abort.abort();
  requested.clear();
  await assert.rejects(readCompatibleImagery(grids, 'fixture-token', abort.signal));
  assert.equal(requested.size, 0);
});

test('adjacent half-meter-offset 0.6m tiles share exactly one window edge', () => {
  // The source pixel grid has a fractional origin in metres.
  const left = tile(oc, 26911, 0.6, 2024, 0.3, 3000);
  const right = tile(oc, 26911, 0.6, 2024, 1800.3, 3000);
  const grid = selectImageryGrids({ features: [left, right] }, oc, 402)[0];
  assert.equal(grid.windows.length, 2);
  assert.equal(grid.windows[0].x1, grid.windows[1].x0);
  assert.equal(grid.windows[0].x0, 0);
  assert.equal(grid.windows[1].x1, grid.width);
});
