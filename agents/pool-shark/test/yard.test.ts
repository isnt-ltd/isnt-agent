import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import proj4 from 'proj4';
import { selectYard } from '../server/yard.ts';
import type { PreparedDiscovery, Point } from '../server/discovery-data.ts';

test('yard selection joins one addressed residential parcel and clips neighboring and missing pixels', () => {
  const center = { lat: 33.78, lng: -117.85 },
    projection = '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs';
  const point = proj4('EPSG:4326', projection, [center.lng, center.lat]) as Point;
  const box = [
    [-12, -12],
    [12, -12],
    [12, 12],
    [-12, 12],
    [-12, -12],
  ].map(([x, y]) => proj4(projection, 'EPSG:4326', [point[0] + x, point[1] + y]) as Point);
  const parcel = { id: '1', address: 'Fixture street', polygons: [[box]] };
  const p: PreparedDiscovery = {
    input: { center, radiusMiles: 0.25 },
    center: point,
    radius: 30,
    projection,
    origin: [point[0] - 48, point[1] + 48],
    width: 96,
    height: 96,
    cell: 1,
    rgb: new Uint8Array(96 * 96 * 3).fill(180),
    coverage: new Uint8Array(96 * 96).fill(1),
    land: [{ ...parcel, residentialLabel: 'Residential', code: '1' }],
    parcels: [parcel],
    imageryYear: 2024,
    imageryDigest: 'a'.repeat(64),
  };
  const yard = selectYard(p, center);
  assert.ok(yard);
  const mask = Buffer.from(yard.mask, 'base64');
  const marked = (x: number, y: number) => !!(mask[(y * 96 + x) >> 3] & (1 << ((y * 96 + x) % 8)));
  assert.ok(marked(48, 48));
  assert.ok(!marked(20, 48));
  assert.equal(PNG.sync.read(Buffer.from(yard.photo.split(',')[1], 'base64')).width, 96);
  assert.equal(selectYard({ ...p, parcels: [parcel, parcel] }, center), null);
  assert.equal(selectYard({ ...p, land: [] }, center), null);
  assert.equal(
    selectYard(
      { ...p, parcels: [{ ...parcel, id: '' }], land: [{ ...p.land[0], id: '' }] },
      center,
    ),
    null,
  );
  assert.equal(selectYard({ ...p, parcels: [{ ...parcel, address: '' }] }, center), null);
  assert.equal(selectYard({ ...p, coverage: new Uint8Array(96 * 96) }, center), null);
});
