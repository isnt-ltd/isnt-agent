import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import proj4 from 'proj4';
import {
  analyzePreparedDiscovery,
  renderCandidateEvidence,
  type PreparedDiscovery,
} from '../server/discovery-data.ts';
import { validateDiscoveryInput, parseDiscoveryResult } from '../src/discovery.ts';

const center = { lat: 33.7456, lng: -117.8678 };
function fixture(): PreparedDiscovery {
  const utm = proj4('EPSG:4326', '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs', [
    center.lng,
    center.lat,
  ]) as [number, number];
  const origin: [number, number] = [utm[0] - 30, utm[1] + 30];
  const width = 100,
    height = 100;
  const rgb = new Uint8Array(width * height * 3).fill(100),
    coverage = new Uint8Array(width * height).fill(1);
  for (let y = 44; y < 54; y++)
    for (let x = 44; x < 56; x++) {
      const n = (y * width + x) * 3;
      rgb[n] = 35;
      rgb[n + 1] = 165;
      rgb[n + 2] = 180;
    }
  const ring: [number, number][] = [
    [center.lng - 0.001, center.lat - 0.001],
    [center.lng + 0.001, center.lat - 0.001],
    [center.lng + 0.001, center.lat + 0.001],
    [center.lng - 0.001, center.lat + 0.001],
    [center.lng - 0.001, center.lat - 0.001],
  ];
  return {
    input: { center, radiusMiles: 0.25 },
    origin,
    center: utm,
    radius: 402,
    width,
    height,
    rgb,
    coverage,
    parcels: [{ id: '123', address: '123 Fixture Street', polygons: [[ring]] }],
    land: [{ id: '123', code: '1110', polygons: [[ring]] }],
    imageryDigest: 'a'.repeat(64),
    imageryYear: 2024,
  };
}
const signal = new AbortController().signal;
test('bounded input validates coordinates and radius before provider coverage resolution', () => {
  assert.deepEqual(validateDiscoveryInput({ center, radiusMiles: 0.25 }), {
    center,
    radiusMiles: 0.25,
  });
  assert.throws(() => validateDiscoveryInput({ center, radiusMiles: 1 }));
  assert.deepEqual(
    validateDiscoveryInput({ center: { lat: 25.73, lng: -80.25 }, radiusMiles: 0.25 }),
    { center: { lat: 25.73, lng: -80.25 }, radiusMiles: 0.25 },
  );
  assert.throws(() => validateDiscoveryInput({ center: { lat: 91, lng: 0 }, radiusMiles: 0.25 }));
});
test('detects real pixel component and joins only a unique single family situs and land use', () => {
  const p = fixture();
  const result = analyzePreparedDiscovery(p, signal);
  assert.equal(result.detected, 1);
  assert.equal(result.eligibleParcels, 1);
  assert.equal(result.candidates[0].address, '123 Fixture Street');
  assert.equal(result.candidates[0].areaSqM, 43);
  assert.ok(parseDiscoveryResult(result));
  p.parcels.push({ ...p.parcels[0], address: '123 Fixture Street Unit 2' });
  assert.equal(analyzePreparedDiscovery(p, signal).detected, 0);
  assert.equal(analyzePreparedDiscovery(p, signal).eligibleParcels, 1);
});
test('nonresidential or mismatched parcel, no water pixels and cancelled scan yield no false candidate', () => {
  const p = fixture();
  p.land[0].code = '1120';
  assert.equal(analyzePreparedDiscovery(p, signal).detected, 0);
  assert.equal(analyzePreparedDiscovery(p, signal).eligibleParcels, 0);
  p.land[0].code = '1110';
  p.land[0].id = '456';
  assert.equal(analyzePreparedDiscovery(p, signal).detected, 0);
  p.land[0].id = '123';
  p.parcels[0].address = '   ';
  p.rgb.fill(100);
  assert.equal(analyzePreparedDiscovery(p, signal).detected, 0);
  assert.equal(analyzePreparedDiscovery(p, signal).eligibleParcels, 0);
  const control = new AbortController();
  control.abort();
  assert.throws(() => analyzePreparedDiscovery(p, control.signal));
});

test('candidate evidence crops the exact analyzed RGB pixels with transparent uncovered pixels', () => {
  const p = fixture();
  const candidate = analyzePreparedDiscovery(p, signal).candidates[0];
  for (let y = 0; y < 10; y++) p.coverage.fill(0, y * p.width, y * p.width + 10);
  const crop = PNG.sync.read(renderCandidateEvidence(p, candidate));
  assert.equal(crop.width, 96);
  assert.equal(crop.height, 96);
  const centerPixel = (48 * 96 + 48) * 4;
  assert.deepEqual([...crop.data.subarray(centerPixel, centerPixel + 4)], [35, 165, 180, 255]);
  assert.equal(crop.data[3], 0);
  assert.throws(() => renderCandidateEvidence(p, { ...candidate, center: { lat: 0, lng: 0 } }));
});

test('native pixel scale, UTM zone and verified residential source drive detection and evidence', () => {
  const p = fixture();
  const center = { lat: 25.73, lng: -80.25 };
  p.input.center = center;
  p.projection = '+proj=utm +zone=17 +datum=NAD83 +units=m +no_defs';
  p.cell = 0.3;
  p.center = proj4('EPSG:4326', p.projection, [center.lng, center.lat]) as [number, number];
  p.origin = [p.center[0] - 15, p.center[1] + 15];
  p.addressSource = 'Florida verified parcel situs';
  p.catalogItemId = 'a'.repeat(32);
  const ring: [number, number][] = [
    [center.lng - 0.001, center.lat - 0.001],
    [center.lng + 0.001, center.lat - 0.001],
    [center.lng + 0.001, center.lat + 0.001],
    [center.lng - 0.001, center.lat + 0.001],
    [center.lng - 0.001, center.lat - 0.001],
  ];
  p.parcels[0].polygons = [[ring]];
  p.land[0].polygons = [[ring]];
  p.rgb.fill(100);
  for (let y = 39; y < 59; y++)
    for (let x = 38; x < 62; x++) p.rgb.set([35, 165, 180], (y * p.width + x) * 3);
  // A numeric code from a different source cannot inherit the SCAG meaning.
  assert.equal(analyzePreparedDiscovery(p, signal).detected, 0);
  assert.equal(analyzePreparedDiscovery(p, signal).eligibleParcels, 0);
  p.land[0].code = '001';
  p.land[0].residentialLabel = 'Single-family residential (Florida DOR 001)';
  const result = analyzePreparedDiscovery(p, signal);
  assert.equal(result.eligibleParcels, 1);
  assert.equal(result.candidates[0].areaSqM, 43);
  assert.equal(result.candidates[0].landUse, p.land[0].residentialLabel);
  assert.equal(result.addressSource, p.addressSource);
  assert.equal(result.catalogItemId, p.catalogItemId);
  assert.ok(Math.abs(result.candidates[0].center.lng - center.lng) < 0.00001);
  const evidence = PNG.sync.read(renderCandidateEvidence(p, result.candidates[0]));
  const offset = (48 * 96 + 48) * 4;
  assert.deepEqual([...evidence.data.subarray(offset, offset + 4)], [35, 165, 180, 255]);
});
