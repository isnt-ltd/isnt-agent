export type CountyMarket = {
  fips: string;
  name: string;
  state: string;
  lat: number;
  lng: number;
  detachedHousingUnits: number | null;
  detachedHousingUnitsMoe: number | null;
  medianHouseholdIncome: number | null;
  medianHouseholdIncomeMoe: number | null;
};

export type CountyMarkets = {
  year: number;
  period: string;
  source: string;
  sources: { housing: string; income: string; geography: string };
  refreshedAt: string;
  counties: CountyMarket[];
};

const states = new Set(
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA PR RI SC SD TN TX UT VT VA WA WV WI WY'.split(
    ' ',
  ),
);
const estimate = (value: unknown) =>
  value === null || (Number.isSafeInteger(value) && Number(value) >= 0);

export function parseCountyMarkets(value: unknown): CountyMarkets | null {
  if (!value || typeof value !== 'object') return null;
  const snapshot = value as Partial<CountyMarkets>;
  if (
    typeof snapshot.year !== 'number' ||
    !Number.isInteger(snapshot.year) ||
    snapshot.year < 2022 ||
    snapshot.year > 2100 ||
    snapshot.period !== `${snapshot.year - 4}–${snapshot.year}` ||
    typeof snapshot.source !== 'string' ||
    !snapshot.source ||
    typeof snapshot.refreshedAt !== 'string' ||
    !Number.isFinite(Date.parse(snapshot.refreshedAt)) ||
    !snapshot.sources ||
    !Array.isArray(snapshot.counties) ||
    snapshot.counties.length < 3100 ||
    snapshot.counties.length > 4000
  )
    return null;
  const base = `https://www2.census.gov/programs-surveys/acs/summary_file/${snapshot.year}/table-based-SF/data/5YRData/acsdt5y${snapshot.year}-`;
  if (
    snapshot.sources.housing !== `${base}b25024.dat` ||
    snapshot.sources.income !== `${base}b19013.dat` ||
    snapshot.sources.geography !==
      `https://www2.census.gov/geo/docs/maps-data/data/gazetteer/${snapshot.year}_Gazetteer/${snapshot.year}_Gaz_counties_national.zip`
  )
    return null;
  const ids = new Set<string>();
  const coveredStates = new Set<string>();
  for (const county of snapshot.counties) {
    if (
      !county ||
      typeof county.fips !== 'string' ||
      !/^\d{5}$/.test(county.fips) ||
      ids.has(county.fips) ||
      typeof county.name !== 'string' ||
      !county.name ||
      county.name.length > 100 ||
      !states.has(county.state) ||
      !Number.isFinite(county.lat) ||
      !Number.isFinite(county.lng) ||
      Math.abs(county.lat) > 90 ||
      Math.abs(county.lng) > 180 ||
      !estimate(county.detachedHousingUnits) ||
      !estimate(county.detachedHousingUnitsMoe) ||
      !estimate(county.medianHouseholdIncome) ||
      !estimate(county.medianHouseholdIncomeMoe)
    )
      return null;
    ids.add(county.fips);
    coveredStates.add(county.state);
  }
  if (coveredStates.size !== states.size) return null;
  return snapshot as CountyMarkets;
}

/** At national scale show large county housing markets; at local scale reveal every visible county. */
export function visibleCountyMarkets(
  counties: readonly CountyMarket[],
  zoom: number,
  inView: (county: CountyMarket) => boolean,
): CountyMarket[] {
  if (zoom >= 12 || zoom < 2) return [];
  const visible = counties.filter(inView);
  if (zoom >= 7) return visible;
  const limit = zoom >= 5 ? 150 : 70;
  return visible
    .sort(
      (a, b) =>
        (b.detachedHousingUnits ?? -1) - (a.detachedHousingUnits ?? -1) ||
        a.fips.localeCompare(b.fips),
    )
    .slice(0, limit);
}

/** Compare counties on both independent public measures. Unknown values never qualify. */
export function highlightedMarkets(counties: readonly CountyMarket[]) {
  function upperQuartile(values: (number | null)[]) {
    const measured = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
    return measured[Math.ceil(0.75 * measured.length) - 1] ?? Infinity;
  }
  const homes = upperQuartile(counties.map((c) => c.detachedHousingUnits));
  const income = upperQuartile(counties.map((c) => c.medianHouseholdIncome));
  return new Set(
    counties
      .filter(
        (c) =>
          c.detachedHousingUnits !== null &&
          c.detachedHousingUnits >= homes &&
          c.medianHouseholdIncome !== null &&
          c.medianHouseholdIncome >= income,
      )
      .map((c) => c.fips),
  );
}
