import L from 'leaflet';
import {
  highlightedMarkets,
  parseCountyMarkets,
  visibleCountyMarkets,
  type CountyMarket,
  type CountyMarkets,
} from '../../src/markets.ts';

const number = new Intl.NumberFormat('en-US');
const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

function countyTooltip(county: CountyMarket, snapshot: CountyMarkets): HTMLElement {
  const label = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = `${county.name}, ${county.state}`;
  label.append(name, document.createElement('br'));
  label.append(
    `Detached housing units: ${county.detachedHousingUnits === null ? 'Unavailable' : number.format(county.detachedHousingUnits)}`,
    document.createElement('br'),
  );
  label.append(
    `County median household income: ${county.medianHouseholdIncome === null ? 'Unavailable' : dollars.format(county.medianHouseholdIncome)}`,
    document.createElement('br'),
  );
  label.append(`ACS ${snapshot.period} estimates`);
  return label;
}

/** Local public county overlay. No location is sent to a market-data service. */
export function mountMarketLayer(
  map: L.Map,
  onSelect: (county: CountyMarket) => void,
  onStatus?: (snapshot: CountyMarkets | null) => void,
): () => void {
  const abort = new AbortController();
  const group = L.layerGroup().addTo(map);
  let highlighted = new Set<string>();
  let snapshot: CountyMarkets | null = null;
  const attribution =
    'County markets: <a href="https://www.census.gov/programs-surveys/acs/data/summary-file.html">U.S. Census Bureau ACS</a>';
  let attributed = false;
  const legend = new L.Control({ position: 'bottomleft' });
  const legendElement = document.createElement('div');
  legendElement.style.cssText =
    'padding:7px 9px;background:#fff;color:#172b45;border-radius:5px;font-size:11px;line-height:1.35;max-width:210px;box-shadow:0 2px 6px #142b4144;';
  legend.onAdd = () => {
    L.DomEvent.disableClickPropagation(legendElement);
    return legendElement;
  };
  let lastVisible = '';

  function draw() {
    if (!snapshot) return;
    const zoom = map.getZoom();
    const bounds = map.getBounds().pad(0.08);
    const mapLongitude = map.getCenter().lng;
    const position = (county: CountyMarket): L.LatLngExpression => [
      county.lat,
      county.lng + 360 * Math.round((mapLongitude - county.lng) / 360),
    ];
    const visible = visibleCountyMarkets(snapshot.counties, zoom, (county) =>
      bounds.contains(position(county)),
    );
    const visibleKey = visible.map((county) => county.fips + ':' + position(county)).join(',');
    if (zoom < 7) {
      legendElement.textContent =
        'Larger dots: more detached homes. Gold: upper quarter of counties for both homes and median income. Zoom in for more counties.';
    } else {
      legendElement.textContent =
        'Larger dots: more detached homes. Gold: upper quarter on both detached homes and county median income.';
    }
    if (visibleKey === lastVisible) return;
    lastVisible = visibleKey;
    group.clearLayers();
    for (const county of visible) {
      const size = Math.max(
        14,
        Math.min(30, 10 + Math.sqrt((county.detachedHousingUnits ?? 0) / 1600)),
      );
      const name = `${county.name}, ${county.state}`;
      // Standard Leaflet markers supply keyboard-focusable DOM elements.
      const marker = L.marker(position(county), {
        title: name,
        alt: name,
        keyboard: true,
        bubblingMouseEvents: false,
        icon: L.divIcon({
          className: '',
          html: `<span aria-hidden="true" style="display:block;width:${size}px;height:${size}px;border:2px solid #fff;border-radius:50%;background:${highlighted.has(county.fips) ? '#a6570e' : '#2456d8'};box-shadow:0 1px 4px #142b41aa"></span>`,
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
        }),
      });
      marker.bindTooltip(countyTooltip(county, snapshot), {
        direction: 'top',
        offset: [0, -size / 2],
      });
      marker.on('click', () => {
        map.setView(position(county), Math.max(10, map.getZoom()), { animate: false });
        onSelect(county);
      });
      marker.addTo(group);
      marker.getElement()?.setAttribute('aria-label', name + ', county market');
    }
    if (visible.length && !attributed) {
      map.attributionControl?.addAttribution(attribution);
      legend.addTo(map);
      attributed = true;
    } else if (!visible.length && attributed) {
      map.attributionControl?.removeAttribution(attribution);
      legend.remove();
      attributed = false;
    }
  }

  map.on('moveend zoomend', draw);
  void fetch(`${import.meta.env.BASE_URL}markets.json`, {
    signal: abort.signal,
    cache: 'no-cache',
  })
    .then(async (response) => {
      if (!response.ok) throw new Error('County market data unavailable');
      const data = parseCountyMarkets(await response.json());
      if (!data) throw new Error('County market data failed validation');
      if (abort.signal.aborted) return;
      snapshot = data;
      highlighted = highlightedMarkets(data.counties);
      draw();
      onStatus?.(data);
    })
    .catch(() => {
      if (!abort.signal.aborted) onStatus?.(null);
    });

  return () => {
    abort.abort();
    map.off('moveend zoomend', draw);
    if (attributed) map.attributionControl?.removeAttribution(attribution);
    legend.remove();
    group.remove();
  };
}
