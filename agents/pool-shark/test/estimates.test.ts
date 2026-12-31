import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blankRates,
  createEstimateDraft,
  draftStorageKey,
  estimateHtml,
  estimateLines,
  estimateTotal,
  formatMoney,
  parseEstimateDraft,
  parseQuantity,
  parseRate,
  poolFootprint,
  rateStorageKey,
  regionForState,
  type EstimateScope,
  type YardPhoto,
} from '../src/estimates.ts';

const scope: EstimateScope = {
  jobId: 'job',
  imageryDigest: 'a'.repeat(64),
  subjectId: 'yard-1',
  kind: 'installation',
};
const yard: YardPhoto = {
  address: 'Fixture address',
  center: { lat: 30, lng: -80 },
  imageryDigest: scope.imageryDigest,
  year: 2024,
  metersPerPixel: 0.3,
  size: 96,
  mask: Buffer.alloc((96 * 96) / 8, 255).toString('base64'),
  photo:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdcAAAAASUVORK5CYII=',
};

test('Census regions use verified state names and USPS abbreviations; territories stay unassigned', () => {
  assert.equal(regionForState('New York'), 'Northeast');
  assert.equal(regionForState('Michigan'), 'Midwest');
  assert.equal(regionForState('Florida'), 'South');
  assert.equal(regionForState('District of Columbia'), 'South');
  assert.equal(regionForState('CA'), 'West');
  assert.equal(regionForState('Puerto Rico'), null);
  assert.equal(
    new Set(
      ['Northeast', 'Midwest', 'South', 'West'].map((region) => rateStorageKey(region as 'West')),
    ).size,
    4,
  );
});

test('blank rates or quantities remain unpriced while explicit zero is priced', () => {
  const draft = createEstimateDraft({ ...scope, kind: 'cleaning' }, 'South', blankRates());
  assert.equal(estimateTotal(estimateLines(draft)), null);
  draft.rates.cleaningVisit = 0;
  assert.equal(estimateTotal(estimateLines(draft)), 0);
  assert.equal(formatMoney(0), '$0.00');
  draft.visits = null;
  assert.equal(estimateTotal(estimateLines(draft)), null);
  assert.equal(parseRate(''), null);
  assert.equal(parseRate('0'), 0);
  assert.equal(parseRate('1.15'), 115);
  assert.equal(parseQuantity('0.25'), 0.25);
  for (const value of ['-1', '1e6', '1.001', 'Infinity', '1000001'])
    assert.throws(() => parseRate(value));
  assert.throws(() => parseQuantity('10001'));
});

test('installation quantities calculate each amount in integer USD cents with rounding', () => {
  const draft = createEstimateDraft(scope, 'South', {
    ...blankRates(),
    materialsSqFt: 333,
    laborHour: 101,
    equipmentDay: 125,
  });
  draft.materialsBasis = 'sqft';
  draft.materialsSqFt = 10.5;
  draft.hours = 0.5;
  draft.days = 2;
  assert.deepEqual(
    estimateLines(draft).map((line) => line.amount),
    [3497, 51, 250],
  );
  assert.equal(estimateTotal(estimateLines(draft)), 3798);
});

test('draft identity isolates subjects, jobs, imagery, and kinds and snapshots regional rates', () => {
  const rates = { ...blankRates(), materialsFixed: 100 };
  const draft = createEstimateDraft(scope, 'South', rates);
  rates.materialsFixed = 200;
  assert.equal(draft.rates.materialsFixed, 100);
  for (const other of [
    { ...scope, subjectId: 'yard-2' },
    { ...scope, jobId: 'other' },
    { ...scope, imageryDigest: 'b'.repeat(64) },
    { ...scope, kind: 'cleaning' as const },
  ]) {
    assert.notEqual(draftStorageKey(scope), draftStorageKey(other));
    assert.equal(parseEstimateDraft(draft, other, 'South'), null);
  }
  assert.deepEqual(parseEstimateDraft(JSON.parse(JSON.stringify(draft)), scope, 'South'), draft);
  assert.equal(parseEstimateDraft(draft, scope, 'West'), null);
  assert.equal(parseEstimateDraft({ ...draft, hours: -1 }, scope, 'South'), null);
});

test('concept uses native scale and requires all intersecting pixels in the mask', () => {
  const concept = createEstimateDraft(scope, 'South', blankRates()).concept;
  const footprint = poolFootprint(yard, concept)!;
  assert.ok(Math.abs(footprint[1][0] - footprint[0][0] - (20 * 0.3048) / 0.3) < 1e-8);
  assert.ok(poolFootprint(yard, { ...concept, rotation: 45 }));
  assert.equal(poolFootprint(yard, { ...concept, x: 0 }), null);
  assert.equal(poolFootprint(yard, { ...concept, widthFt: 101 }), null);
  const mask = Buffer.alloc((96 * 96) / 8, 255);
  const bit = 48 * 96 + 48;
  mask[bit >> 3] &= ~(1 << (bit % 8));
  assert.equal(
    poolFootprint({ ...yard, mask: mask.toString('base64') }, { ...concept, rotation: 45 }),
    null,
  );
  assert.equal(poolFootprint({ ...yard, mask: 'invalid' }, concept), null);
  assert.equal(poolFootprint({ ...yard, metersPerPixel: 0 }, concept), null);
});

test('download is reviewed, subject-bound, printable, escaped, and includes the approved footprint', () => {
  const address = '<script>alert(1)</script>';
  const draft = createEstimateDraft(scope, 'South', blankRates());
  assert.throws(() => estimateHtml(draft, address, { ...yard, address }));
  draft.reviewed = true;
  assert.throws(() => estimateHtml(draft, address, yard));
  const html = estimateHtml(draft, address, { ...yard, address });
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /polygon points=/);
  assert.match(html, /2024/);
  assert.match(html, /site visit/);
  assert.match(html, /Unpriced/);
  assert.throws(() =>
    estimateHtml(draft, address, { ...yard, address, photo: 'data:image/svg+xml;base64,AAAA' }),
  );
});
