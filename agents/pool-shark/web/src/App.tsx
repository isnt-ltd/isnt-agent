import { useEffect, useRef, useState, type FormEvent } from 'react';
import { EstimateDraft } from './EstimateDraft.tsx';
import type { YardPhoto } from '../../src/estimates.ts';
import type { PhotoCheck } from './PhotoChecks.tsx';
import type { CountyMarket } from '../../src/markets.ts';
import { mountMarketLayer } from './MarketLayer.ts';
import { PoolSharkBrand } from './PoolSharkBrand.tsx';
import { PoolReviews, matchesReview, type ReviewFilter } from './PoolReviews.tsx';
import type { DiscoveryInput, DiscoveryResult, ReviewDecision } from '../../src/discovery.ts';
import L from 'leaflet';
import { maplibreGL } from '@maplibre/maplibre-gl-leaflet';
import { setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
setWorkerUrl(workerUrl);
import {
  areaSquareMiles,
  createCampaignDraft,
  isCoordinate,
  parseCampaignDraft,
  DEFAULT_RADIUS_MILES,
  DRAFT_STORAGE_KEY,
  MAX_RADIUS_MILES,
  MIN_RADIUS_MILES,
  type Coordinate,
  type GeocodeMatch,
} from '../../src/campaign.ts';

declare const __POOL_SHARK_PUBLIC__: boolean;

// A visitor's first accepted action sets the session cookie. Serialize the
// two admission actions so a second request can use that same cookie.
let pendingPublicAction: Promise<unknown> = Promise.resolve();
function requestAction(path: string, options: RequestInit, timeoutMs?: number) {
  const send = () =>
    fetch(import.meta.env.BASE_URL + path, {
      ...options,
      credentials: 'same-origin',
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  if (!__POOL_SHARK_PUBLIC__) return send();
  if (navigator.locks) return navigator.locks.request('pool-shark-public-action', send);
  const request = pendingPublicAction.then(send);
  pendingPublicAction = request.catch(() => undefined);
  return request;
}

const STREET = import.meta.env.VITE_POOL_SHARK_STREET_TILES;
const STREET_STYLE =
  import.meta.env.VITE_POOL_SHARK_STREET_STYLE || 'https://tiles.openfreemap.org/styles/liberty';
const AERIAL =
  import.meta.env.VITE_POOL_SHARK_AERIAL_TILES ||
  'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}';
// Leaflet accepts HTML for attribution. A configured provider's name is plain text.
function providerAttribution(value: string | undefined, fallback: string) {
  return value?.trim()
    ? value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    : fallback;
}
const AERIAL_ATTRIBUTION = providerAttribution(
  import.meta.env.VITE_POOL_SHARK_AERIAL_ATTRIBUTION,
  'USDA, USGS The National Map',
);

type DiscoveryJob = {
  id: string;
  area?: DiscoveryInput;
  status: 'queued' | 'preparing' | 'running' | 'succeeded' | 'failed';
  error?: string;
  result?: DiscoveryResult;
  reviews?: Record<string, ReviewDecision>;
  vision?: Record<string, PhotoCheck>;
  failedVision?: string[];
  visionEnabled?: boolean;
  pricingState?: string;
  yardEnabled?: boolean;
};

// The local search link can be reopened for the lifetime of this host.
function rememberSearch(id: string | null) {
  const url = new URL(window.location.href);
  if (id) {
    sessionStorage.setItem('pool-shark.discovery', id);
    url.searchParams.set('search', id);
  } else {
    sessionStorage.removeItem('pool-shark.discovery');
    url.searchParams.delete('search');
  }
  window.history.replaceState(null, '', url);
}

export function App() {
  const mapElement = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.Layer | null>(null);
  const selection = useRef<L.Circle | null>(null);
  const marker = useRef<L.CircleMarker | null>(null);
  const [center, setCenter] = useState<Coordinate | null>(null);
  const [label, setLabel] = useState('');
  const [radius, setRadius] = useState(DEFAULT_RADIUS_MILES);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [matches, setMatches] = useState<GeocodeMatch[]>([]);
  const [message, setMessage] = useState('');
  const [searching, setSearching] = useState(false);
  const [aerial, setAerial] = useState(false);
  const [saved, setSaved] = useState(false);
  const [mapMessage, setMapMessage] = useState('');
  const [job, setJob] = useState<DiscoveryJob | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [editArea, setEditArea] = useState(false);
  const reviewing = job?.status === 'succeeded' && !!job.result && !editArea;
  const panel = useRef<HTMLElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [jobError, setJobError] = useState('');
  const [market, setMarket] = useState<CountyMarket | null>(null);
  const [counties, setCounties] = useState<CountyMarket[]>([]);
  const [countyQuery, setCountyQuery] = useState('');
  const [marketPeriod, setMarketPeriod] = useState<string | null | undefined>(undefined);
  const [autoScan, setAutoScan] = useState(!__POOL_SHARK_PUBLIC__);
  const yardRequest = useRef(0);
  const [pickingYard, setPickingYard] = useState(false);
  const [yard, setYard] = useState<YardPhoto | null>(null);
  const [yardError, setYardError] = useState('');
  const jobRef = useRef<string | null>(null);
  const completedRef = useRef<string | null>(null);
  const pendingRequest = useRef<string | null>(null);
  const scopeRevision = useRef(0);

  function selectProperty(id: string) {
    setSelected(id);
    requestAnimationFrame(() => {
      const heading = panel.current?.querySelector<HTMLElement>('.candidate-detail h2');
      heading?.focus({ preventScroll: true });
      heading?.closest('section')?.scrollIntoView({ block: 'nearest' });
    });
  }
  function choose(point: Coordinate, text = 'Dropped pin') {
    const wrapped =
      map.current?.wrapLatLng([point.lat, point.lng]) ?? L.latLng(point.lat, point.lng);
    const normalized = { lat: wrapped.lat, lng: wrapped.lng };
    if (!isCoordinate(normalized)) return;
    if (map.current && map.current.getZoom() < 12)
      map.current.setView([normalized.lat, normalized.lng], 15, { animate: false });
    setYard(null);
    setPickingYard(false);
    setYardError('');
    setCenter(normalized);
    setLabel(text);
    setSaved(false);
    setMessage('');
    scopeRevision.current++;
    jobRef.current = null;
    pendingRequest.current = null;
    setJob(null);
    setSelected(null);
    rememberSearch(null);
  }
  useEffect(() => {
    if (!mapElement.current) return;
    const instance = L.map(mapElement.current, {
      zoomControl: false,
      worldCopyJump: true,
    }).fitBounds(
      [
        [24.5, -125],
        [49.4, -66.8],
      ],
      { padding: [8, 8], animate: false },
    );
    L.control.zoom({ position: 'bottomright' }).addTo(instance);
    L.control.scale({ position: 'bottomleft', imperial: true, metric: false }).addTo(instance);
    map.current = instance;
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      const draft = raw ? parseCampaignDraft(JSON.parse(raw)) : null;
      if (draft) {
        setName(draft.name);
        setCenter(draft.center);
        setLabel(draft.centerLabel);
        setRadius(draft.radiusMiles);
        setSaved(true);
        setMessage('Saved campaign area loaded.');
        instance.fitBounds(
          L.latLng(draft.center.lat, draft.center.lng).toBounds(draft.radiusMiles * 2 * 1609.344),
          { padding: [30, 30], animate: false },
        );
      }
    } catch {
      setMessage('Your saved campaign could not be opened.');
    }
    return () => {
      instance.remove();
      map.current = null;
      layer.current = null;
      selection.current = null;
      marker.current = null;
    };
  }, []);
  useEffect(() => {
    const instance = map.current;
    if (!instance || reviewing) return;
    const dropPin = (event: L.LeafletMouseEvent) =>
      choose({ lat: event.latlng.lat, lng: event.latlng.lng });
    instance.on('click', dropPin);
    return () => {
      instance.off('click', dropPin);
    };
  }, [reviewing]);
  function selectMarket(county: CountyMarket) {
    setMarket(county);
    setCenter(null);
    setJob(null);
    setMessage('');
    setLabel('');
    setSaved(false);
    setCountyQuery('');
    setJobError('');
    scopeRevision.current++;
    jobRef.current = null;
    pendingRequest.current = null;
    rememberSearch(null);
  }
  const matchesCounty =
    countyQuery.trim().length >= 2
      ? counties
          .filter((c) =>
            (c.name + ', ' + c.state).toLowerCase().includes(countyQuery.trim().toLowerCase()),
          )
          .slice(0, 8)
      : [];
  useEffect(() => {
    const instance = map.current;
    if (!instance || reviewing) return;
    return mountMarketLayer(instance, selectMarket, (snapshot) => {
      setCounties(snapshot?.counties ?? []);
      setMarketPeriod(snapshot?.period ?? null);
    });
  }, [reviewing]);
  useEffect(() => {
    const instance = map.current;
    if (!instance || center || !autoScan || reviewing || submitting || job || jobRef.current)
      return;
    let timer: ReturnType<typeof setTimeout>;
    const zoom = () => {
      clearTimeout(timer);
      if (instance.getZoom() < 16) return;
      timer = setTimeout(() => {
        if (jobRef.current) return; // A search may have started restoring after this listener mounted.
        const c = instance.getCenter();
        const point = { lat: c.lat, lng: instance.wrapLatLng(c).lng };
        choose(point, 'Neighborhood at map center');
        setRadius(0.25);
        void findPools(point, 0.25);
      }, 650);
    };
    instance.on('moveend', zoom);
    return () => {
      clearTimeout(timer);
      instance.off('moveend', zoom);
    };
  }, [center, market, autoScan, reviewing, submitting, job]);
  async function inspectYard(point: Coordinate) {
    if (!job?.result) return;
    const id = job.id;
    const request = ++yardRequest.current;
    setYardError('');
    setYard(null);
    try {
      const res = await fetch(
        import.meta.env.BASE_URL + 'api/discovery/' + encodeURIComponent(id) + '/yard',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ center: point, imageryDigest: job.result.imageryDigest }),
        },
      );
      const value = await res.json();
      if (jobRef.current !== id || yardRequest.current !== request) return;
      if (!res.ok) throw new Error(value.error ?? 'Yard unavailable.');
      setYard(value);
      setPickingYard(false);
    } catch (e) {
      if (jobRef.current === id && yardRequest.current === request)
        setYardError(e instanceof Error ? e.message : 'Could not open this yard.');
    }
  }
  useEffect(() => {
    const instance = map.current;
    if (!instance || !pickingYard || !reviewing) return;
    const pick = (e: L.LeafletMouseEvent) =>
      void inspectYard({ lat: e.latlng.lat, lng: instance.wrapLatLng(e.latlng).lng });
    instance.on('click', pick);
    return () => {
      instance.off('click', pick);
    };
  }, [pickingYard, reviewing, job]);
  useEffect(() => {
    panel.current?.scrollTo(0, 0);
  }, [reviewing]);
  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    layer.current?.remove();
    setMapMessage('');
    if (aerial) {
      const tiles = L.tileLayer(AERIAL, {
        maxZoom: 19,
        updateWhenIdle: true,
        keepBuffer: 1,
        attribution: AERIAL_ATTRIBUTION,
      }).addTo(instance);
      tiles.on('tileerror', (event: L.TileErrorEvent) => {
        if (!instance.hasLayer(tiles)) return;
        if (!import.meta.env.VITE_POOL_SHARK_AERIAL_TILES && event.coords.z > 16) {
          if (tiles.options.maxNativeZoom === 16) return;
          // USGS advertises deeper zooms even where only neighborhood-level tiles exist.
          tiles.options.maxNativeZoom = 16;
          tiles.remove().addTo(instance).bringToBack();
          setMapMessage(
            'Showing a wider aerial tile at this zoom. The parcel photo uses the original survey pixels.',
          );
          return;
        }
        setMapMessage('Some map images could not load. Try switching the map style.');
      });
      tiles.bringToBack();
      layer.current = tiles;
    } else if (STREET) {
      const tiles = L.tileLayer(STREET, {
        maxZoom: 19,
        attribution: providerAttribution(
          import.meta.env.VITE_POOL_SHARK_STREET_ATTRIBUTION,
          'Map data',
        ),
      }).addTo(instance);
      tiles.bringToBack();
      layer.current = tiles;
    } else {
      const vector = maplibreGL({
        style: STREET_STYLE,
        attributionControl: {
          customAttribution: providerAttribution(
            import.meta.env.VITE_POOL_SHARK_STREET_ATTRIBUTION,
            '&copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
          ),
        },
      }).addTo(instance);
      const maplibre = vector.getMaplibreMap();
      const showFallback = () => setMapMessage('The map could not load. Try the aerial view.');
      maplibre.on('error', showFallback);
      layer.current = vector;
      return () => {
        maplibre.off('error', showFallback);
      };
    }
  }, [aerial]);
  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    selection.current?.remove();
    marker.current?.remove();
    if (!center) return;
    const latlng: L.LatLngExpression = [center.lat, center.lng];
    selection.current = L.circle(latlng, {
      radius: radius * 1609.344,
      color: '#2456d8',
      weight: 2,
      fillColor: '#7da5ff',
      fillOpacity: 0.16,
    }).addTo(instance);
    marker.current = L.circleMarker(latlng, {
      radius: 7,
      color: '#fff',
      weight: 3,
      fillColor: '#2456d8',
      fillOpacity: 1,
    }).addTo(instance);
  }, [center, radius]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !reviewing) return;
    const group = L.layerGroup().addTo(instance);
    for (const candidate of job?.result?.candidates ?? []) {
      const decision = job?.reviews?.[candidate.id];
      if (!matchesReview(filter, decision)) continue;
      const pin = L.circleMarker([candidate.center.lat, candidate.center.lng], {
        radius: candidate.id === selected ? 10 : 7,
        color: candidate.id === selected ? '#062c3c' : '#fff',
        weight: candidate.id === selected ? 4 : 2,
        fillColor:
          decision === 'confirmed' ? '#00876b' : decision === 'dismissed' ? '#637783' : '#cd552c',
        className: 'pool-pin',
        bubblingMouseEvents: false,
        fillOpacity: 1,
      }).addTo(group);
      pin.on('click', (event) => {
        L.DomEvent.stopPropagation(event);
        selectProperty(candidate.id);
      });
      const tooltip = document.createElement('span');
      tooltip.textContent =
        candidate.address +
        ' · ' +
        (decision === 'confirmed'
          ? 'On shortlist'
          : decision === 'dismissed'
            ? 'Ruled out'
            : 'To review');
      pin.bindTooltip(tooltip);
    }
    return () => {
      group.remove();
    };
  }, [job, selected, filter, reviewing]);

  useEffect(() => {
    const id =
      new URL(window.location.href).searchParams.get('search') ??
      sessionStorage.getItem('pool-shark.discovery');
    if (id) jobRef.current = id;
    let restoreArea = id;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const poll = async () => {
      const current = jobRef.current;
      if (current && current !== completedRef.current) {
        try {
          const response = await fetch(
            import.meta.env.BASE_URL + 'api/discovery/' + encodeURIComponent(current),
          );
          const data: DiscoveryJob = await response.json();
          if (!response.ok) {
            if (response.status === 404 && !stopped && current === jobRef.current) {
              completedRef.current = current;
              rememberSearch(null);
            }
            throw new Error(data.error || 'Could not load this search.');
          }
          if (!stopped && current === jobRef.current) {
            if (
              restoreArea === current &&
              data.area &&
              isCoordinate(data.area.center) &&
              Number.isFinite(data.area.radiusMiles) &&
              data.area.radiusMiles >= MIN_RADIUS_MILES &&
              data.area.radiusMiles <= 0.5
            ) {
              restoreArea = null;
              const area = data.area;
              let draft = null;
              try {
                const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
                draft = raw ? parseCampaignDraft(JSON.parse(raw)) : null;
              } catch {
                /* The restored job still provides its search geometry. */
              }
              if (
                !draft ||
                draft.center.lat !== area.center.lat ||
                draft.center.lng !== area.center.lng ||
                draft.radiusMiles !== area.radiusMiles
              ) {
                setCenter(area.center);
                setRadius(area.radiusMiles);
                setLabel('Restored search area');
                setSaved(false);
                setName('');
                setMessage('');
                map.current?.fitBounds(
                  L.latLng(area.center.lat, area.center.lng).toBounds(
                    area.radiusMiles * 2 * 1609.344,
                  ),
                  { padding: [30, 30], animate: false },
                );
              }
            }
            setJob(data);
            setJobError('');
            if (data.status === 'succeeded' || data.status === 'failed')
              completedRef.current = current;
          }
        } catch (error) {
          if (!stopped && current === jobRef.current)
            setJobError(error instanceof Error ? error.message : 'Could not load this search.');
        }
      }
      if (!stopped) timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  async function findPools(point = center, miles = radius) {
    if (!point || miles > 0.5) return;
    const revision = scopeRevision.current;
    setSubmitting(true);
    setJobError('');
    try {
      const requestId = (pendingRequest.current ??= crypto.randomUUID());
      const response = await requestAction('api/discovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ center: point, radiusMiles: miles, requestId }),
      });
      const data: DiscoveryJob = await response.json();
      if (!response.ok || !data.id) throw new Error(data.error || 'Could not start the search.');
      if (revision !== scopeRevision.current) return;
      jobRef.current = data.id;
      completedRef.current = null;
      setFilter('all');
      setEditArea(false);
      pendingRequest.current = null;
      rememberSearch(data.id);
      setJob(data);
      setSelected(null);
    } catch (error) {
      setJobError(error instanceof Error ? error.message : 'Could not start the search.');
    } finally {
      setSubmitting(false);
    }
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    setSearching(true);
    setMessage('');
    setMatches([]);
    try {
      const response = await requestAction(
        'api/geocode',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address }),
        },
        12000,
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Address search failed.');
      if (
        !Array.isArray(data.matches) ||
        data.matches.some(
          (match: GeocodeMatch) =>
            !match || typeof match.label !== 'string' || !isCoordinate(match.center),
        )
      )
        throw new Error('Address search returned an unexpected response.');
      setMatches(data.matches);
      if (!data.matches.length)
        setMessage('No matching address found. Try a full street address, city and state.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Address search failed. Try again.');
    } finally {
      setSearching(false);
    }
  }
  function selectMatch(match: GeocodeMatch) {
    choose(match.center, match.label);
    setMatches([]);
    setAddress(match.label);
    const instance = map.current;
    if (instance)
      instance.fitBounds(
        L.latLng(match.center.lat, match.center.lng).toBounds(radius * 2 * 1609.344),
        { padding: [30, 30], animate: false },
      );
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (!center) return;
    try {
      const draft = createCampaignDraft({ name, center, centerLabel: label, radiusMiles: radius });
      localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
      setSaved(true);
      setMessage('Campaign area saved on this device.');
    } catch {
      setMessage('Could not save your campaign area. Check the name and browser storage settings.');
    }
  }
  return (
    <div className="app">
      <header className="topbar">
        <PoolSharkBrand />
      </header>
      <main className="workspace">
        <aside className="panel" ref={panel}>
          {reviewing && job?.result ? (
            <>
              <PoolReviews
                key={job.id + job.result.imageryDigest}
                jobId={job.id}
                result={job.result}
                reviews={job.reviews ?? {}}
                visionEnabled={job.visionEnabled}
                initialChecks={job.vision}
                failedVision={job.failedVision}
                pricingState={job.pricingState}
                selected={selected}
                filter={filter}
                onEdit={() => {
                  yardRequest.current++;
                  setPickingYard(false);
                  setYard(null);
                  setYardError('');
                  setEditArea(true);
                  if (selection.current)
                    map.current?.fitBounds(selection.current.getBounds(), { padding: [30, 30] });
                }}
                onSelect={(candidate) => {
                  selectProperty(candidate.id);
                  map.current?.setView([candidate.center.lat, candidate.center.lng], 18);
                }}
                onFilter={(value) => {
                  setFilter(value);
                  setSelected(null);
                  if (selection.current)
                    map.current?.fitBounds(selection.current.getBounds(), { padding: [30, 30] });
                }}
                onReviewed={(id, decision) => {
                  setJob((current) => {
                    if (
                      !current ||
                      current.id !== job.id ||
                      current.result?.imageryDigest !== job.result?.imageryDigest
                    )
                      return current;
                    const reviews = { ...current.reviews };
                    if (decision) reviews[id] = decision;
                    else delete reviews[id];
                    return { ...current, reviews };
                  });
                }}
              />
              {job.yardEnabled && (
                <section className="yard-picker">
                  <h2>Plan a pool installation</h2>
                  <p>Choose a yard in this search to sketch a pool on its aerial photo.</p>
                  <button
                    type="button"
                    className="outline"
                    aria-pressed={pickingYard}
                    onClick={() => {
                      yardRequest.current++;
                      setPickingYard(!pickingYard);
                      setYardError('');
                      if (!pickingYard) setAerial(true);
                    }}
                  >
                    {pickingYard ? 'Cancel yard selection' : 'Select a yard on the map'}
                  </button>
                  {pickingYard && (
                    <>
                      <p role="status">
                        Click the open space where the pool would go, or pan there and use the map
                        center.
                      </p>
                      <button
                        type="button"
                        className="outline"
                        onClick={() => {
                          const c = map.current?.getCenter();
                          if (c) void inspectYard({ lat: c.lat, lng: c.lng });
                        }}
                      >
                        Use yard at map center
                      </button>
                    </>
                  )}
                  {yardError && <p role="alert">{yardError}</p>}
                  {yard && (
                    <EstimateDraft
                      kind="installation"
                      jobId={job.id}
                      imageryDigest={job.result.imageryDigest}
                      subjectId={JSON.stringify(yard.center)}
                      address={yard.address}
                      state={job.pricingState ?? ''}
                      yard={yard}
                    />
                  )}
                </section>
              )}
            </>
          ) : (
            <>
              {job?.status === 'succeeded' && (
                <button
                  type="button"
                  className="outline return-view"
                  onClick={() => setEditArea(false)}
                >
                  Back to results
                </button>
              )}
              <div className="intro">
                <h1>Find pools nearby</h1>
                <p>
                  Drop a pin in a U.S. neighborhood. Pool Shark looks for aerial photos and local
                  property records to match pools to addresses.
                </p>
              </div>
              <section className="market-summary">
                <h2>
                  {market
                    ? 'Starting market · ' + market.name + ', ' + market.state
                    : 'Choose a market'}
                </h2>
                <p>
                  {marketPeriod === null
                    ? 'County statistics could not load. You can still search by address or pin.'
                    : market
                      ? (market.detachedHousingUnits?.toLocaleString() ?? 'Unknown') +
                        ' detached homes · ' +
                        (market.medianHouseholdIncome === null
                          ? 'Income unavailable'
                          : '$' +
                            market.medianHouseholdIncome.toLocaleString() +
                            ' median household income')
                      : 'Select a county dot to compare the number of detached homes and typical household income.'}
                </p>
                {counties.length > 0 && (
                  <details className="county-search">
                    <summary>Find a county by name</summary>
                    <label>
                      County and state
                      <input
                        type="search"
                        placeholder="Orange County, FL"
                        value={countyQuery}
                        onChange={(e) => setCountyQuery(e.target.value)}
                      />
                    </label>
                    <div className="matches">
                      {matchesCounty.map((c) => (
                        <button
                          key={c.fips}
                          type="button"
                          onClick={() => {
                            map.current?.setView([c.lat, c.lng], 10, { animate: false });
                            selectMarket(c);
                          }}
                        >
                          {c.name}, {c.state}
                        </button>
                      ))}
                    </div>
                    {countyQuery.trim().length >= 2 && !matchesCounty.length && (
                      <p>No county matches that name.</p>
                    )}
                  </details>
                )}
                {marketPeriod && (
                  <small>
                    County estimates · Census ACS {marketPeriod}. Pool counts and profit require
                    local evidence.
                  </small>
                )}
                <label className="auto-scan">
                  <input
                    type="checkbox"
                    checked={autoScan}
                    onChange={(e) => setAutoScan(e.target.checked)}
                  />
                  Search ¼ mile around the map center when I zoom into a neighborhood
                </label>
              </section>
              <form className="search" onSubmit={search}>
                <label htmlFor="address">Street address</label>
                <div className="search-row">
                  <input
                    id="address"
                    value={address}
                    onChange={(e) => {
                      setAddress(e.target.value);
                      setMatches([]);
                      setMessage('');
                    }}
                    placeholder="Street address, city, state"
                    required
                    disabled={searching}
                    maxLength={240}
                  />
                  <button className="search-button" disabled={searching} type="submit">
                    {searching ? 'Searching…' : 'Search address'}
                  </button>
                </div>
              </form>
              {matches.length > 0 && (
                <div className="matches">
                  <p>Choose a matching location (approximate)</p>
                  {matches.map((match, i) => (
                    <button key={`${match.label}-${i}`} onClick={() => selectMatch(match)}>
                      {match.label}
                      <span aria-hidden="true">
                        <svg
                          aria-hidden="true"
                          focusable="false"
                          width="0.9em"
                          height="0.9em"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M3 13 13 3M5 3h8v8" />
                        </svg>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              <div className="divider" />
              <div className="section-head">
                <div>
                  <h2>Search area</h2>
                  <p>Click the map to drop a pin, or use the map center.</p>
                </div>
              </div>
              <button
                className="outline"
                type="button"
                onClick={() => {
                  const point = map.current?.getCenter();
                  if (point) choose({ lat: point.lat, lng: point.lng }, 'Map center');
                }}
              >
                Use map center
              </button>
              {center && (
                <div className="selection">
                  <span className="selection-dot" />
                  <div>
                    <strong>{label}</strong>
                    <small>
                      {center.lat.toFixed(5)}, {center.lng.toFixed(5)}
                    </small>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      selection.current &&
                      map.current?.fitBounds(selection.current.getBounds(), { padding: [30, 30] })
                    }
                  >
                    Show area
                  </button>
                </div>
              )}
              <div className="radius-heading">
                <label htmlFor="radius">Search radius</label>
                <strong>{radius.toFixed(2).replace(/\.00$/, '')} mi</strong>
              </div>
              <input
                id="radius"
                className="range"
                type="range"
                min={MIN_RADIUS_MILES}
                max={MAX_RADIUS_MILES}
                step="0.25"
                value={radius}
                onChange={(e) => {
                  setRadius(Number(e.target.value));
                  scopeRevision.current++;
                  jobRef.current = null;
                  pendingRequest.current = null;
                  setJob(null);
                  setSelected(null);
                  rememberSearch(null);
                  setSaved(false);
                  setMessage('');
                }}
              />
              <div className="range-labels">
                <span>¼ mile</span>
                <span>5 miles</span>
              </div>
              <p className="area">About {areaSquareMiles(radius).toFixed(2)} square miles</p>
              <section className="discovery" aria-label="Pool search">
                <h2>Find swimming pools</h2>
                {__POOL_SHARK_PUBLIC__ && (
                  <p>
                    Public demo: three searches per session. Search links and reviews expire after
                    30 minutes.
                  </p>
                )}
                <p>Search up to ½ mile from your pin.</p>
                <button
                  className="primary"
                  type="button"
                  onClick={() => void findPools()}
                  disabled={
                    !center ||
                    radius > 0.5 ||
                    submitting ||
                    (!!job && ['queued', 'preparing', 'running'].includes(job.status))
                  }
                >
                  {submitting ? 'Starting search…' : 'Search for pools'}{' '}
                  <span aria-hidden="true">→</span>
                </button>
                {radius > 0.5 && center && <p>Set the radius to ½ mile or less to search.</p>}
                {job && ['queued', 'preparing', 'running'].includes(job.status) && (
                  <p role="status">
                    {job.status === 'running'
                      ? 'Checking the aerial photos for pools…'
                      : 'Finding the county, local parcel records and aerial imagery…'}
                  </p>
                )}
                {job?.status === 'failed' && (
                  <p role="alert">{job.error || 'The search could not be completed.'}</p>
                )}
                {jobError && <p role="alert">{jobError}</p>}
              </section>
              <form className="save" onSubmit={save}>
                <label htmlFor="campaign">Campaign name</label>
                <input
                  id="campaign"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setSaved(false);
                    setMessage('');
                  }}
                  placeholder="e.g. Saturday service route"
                  required
                  maxLength={80}
                />
                <button
                  className="primary"
                  data-saved={saved}
                  disabled={!center || !name.trim() || saved}
                  type="submit"
                >
                  {saved ? 'Area saved' : 'Save campaign area'}{' '}
                  <span aria-hidden="true">{saved ? '✓' : '→'}</span>
                </button>
              </form>
              <p className="message" role="status" aria-live="polite">
                {message}
              </p>
            </>
          )}
        </aside>
        <section className="map-wrap" aria-label="Campaign map">
          <div
            ref={mapElement}
            className="map"
            aria-label={
              reviewing ? 'Map of pool search results' : 'Map. Click to select a campaign center.'
            }
          />
          <div className="map-caption">
            <strong>
              {reviewing
                ? filter === 'confirmed'
                  ? 'Shortlisted pools'
                  : 'Pool search results'
                : center
                  ? 'Selected search area'
                  : 'Place a pin on the map'}
            </strong>
            {center && <span>{radius.toFixed(2).replace(/\.00$/, '')} mile radius</span>}
          </div>
          <div className="layers" role="group" aria-label="Map style">
            <button
              className={!aerial ? 'active' : ''}
              aria-pressed={!aerial}
              onClick={() => setAerial(false)}
            >
              Map
            </button>
            <button
              className={aerial ? 'active' : ''}
              aria-pressed={aerial}
              onClick={() => setAerial(true)}
            >
              Aerial
            </button>
          </div>
          {mapMessage && (
            <div className="map-message" role="status">
              {mapMessage}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
