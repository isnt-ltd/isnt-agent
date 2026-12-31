import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseCountyMarkets, visibleCountyMarkets } from '../src/markets.ts';

const snapshot = JSON.parse(
  readFileSync(new URL('../web/public/markets.json', import.meta.url), 'utf8'),
);

test('bundled official aggregate snapshot covers all 50 states, DC and Puerto Rico', () => {
  const valid = parseCountyMarkets(snapshot);
  assert.ok(valid);
  assert.ok(valid.counties.length >= 3100);
  assert.equal(new Set(valid.counties.map((county) => county.state)).size, 52);
  const orange = valid.counties.find((county) => county.fips === '06059');
  assert.equal(orange?.name, 'Orange County');
  assert.ok(orange.detachedHousingUnits && orange.detachedHousingUnits > 400_000);
  assert.ok(orange.medianHouseholdIncome && orange.medianHouseholdIncome > 90_000);
});

test('invalid coverage, FIPS duplication and invalid estimates are rejected', () => {
  const incomplete = structuredClone(snapshot);
  incomplete.counties = incomplete.counties.filter(
    (county: { state: string }) => county.state !== 'AK',
  );
  assert.equal(parseCountyMarkets(incomplete), null);
  const duplicate = structuredClone(snapshot);
  duplicate.counties[1].fips = duplicate.counties[0].fips;
  assert.equal(parseCountyMarkets(duplicate), null);
  const invalid = structuredClone(snapshot);
  invalid.counties[0].medianHouseholdIncome = -666666666;
  assert.equal(parseCountyMarkets(invalid), null);
});

test('national marks are bounded and local county-level zoom includes every visible county', () => {
  const valid = parseCountyMarkets(snapshot);
  assert.ok(valid);
  const all = visibleCountyMarkets(valid.counties, 4, () => true);
  assert.equal(all.length, 70);
  const largestDetached = Math.max(
    ...valid.counties.map((county) => county.detachedHousingUnits ?? 0),
  );
  assert.equal(all[0].detachedHousingUnits, largestDetached);
  const alaska = (county: { state: string }) => county.state === 'AK';
  assert.equal(
    visibleCountyMarkets(valid.counties, 8, alaska).length,
    valid.counties.filter(alaska).length,
  );
  assert.deepEqual(
    visibleCountyMarkets(valid.counties, 12, () => true),
    [],
  );
});

test('gold markets require both measured county values in their respective upper quartiles', async () => {
  const { highlightedMarkets } = await import('../src/markets.ts');
  const records = [
    [100, 10],
    [10, 100],
    [99, 99],
    [20, 20],
    [19, 19],
    [18, 18],
    [17, 17],
    [null, 100],
  ];
  const highlights = highlightedMarkets(
    records.map(([homes, income], i) => ({
      ...snapshot.counties[0],
      fips: String(i),
      detachedHousingUnits: homes,
      medianHouseholdIncome: income,
    })),
  );
  assert.deepEqual([...highlights], ['2']);
});
