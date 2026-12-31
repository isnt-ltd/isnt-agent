import proj4 from 'proj4';
import { CoverageError } from '../src/coverage.ts';
import type { Coordinate } from '../src/campaign.ts';
import type { Bounds, Point } from './discovery-data.ts';

const EPSILON = 0.00001;
export type ImageryTile = {
  href: string;
  bbox: Bounds;
  shape: Point;
  epsg: number;
  date: string;
  cell: number;
};
type Window = {
  tile: ImageryTile;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  left: number;
  top: number;
};
export type ImageryGrid = {
  projection: string;
  center: Point;
  origin: Point;
  width: number;
  height: number;
  cell: number;
  radius: number;
  imageryYear: number;
  windows: Window[];
};
export function projectionFor(epsg: number): string | undefined {
  const nad = epsg >= 26901 && epsg <= 26923;
  if (!nad && !(epsg >= 32601 && epsg <= 32660)) return;
  return (
    '+proj=utm +zone=' +
    (epsg % 100) +
    ' +datum=' +
    (nad ? 'NAD83' : 'WGS84') +
    ' +units=m +no_defs'
  );
}
export function imageryQueryBounds(center: Coordinate, radius: number): Bounds {
  const lat = (radius + 2) / 110_000;
  const lng = lat / Math.cos(((Math.abs(center.lat) + lat) * Math.PI) / 180);
  return [
    Math.max(-180, center.lng - lng),
    center.lat - lat,
    Math.min(180, center.lng + lng),
    center.lat + lat,
  ];
}
const near = (a: number, b: number) => Math.abs(a - b) < EPSILON;
const aligned = (a: number) => near(a, Math.round(a));
function numbers(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}
function parseTile(item: any): ImageryTile | undefined {
  const p = item?.properties;
  const cell = p?.gsd;
  const rawCode = typeof p?.['proj:code'] === 'string' ? /^EPSG:(\d+)$/.exec(p['proj:code']) : null;
  const epsg = rawCode ? Number(rawCode[1]) : p?.['proj:epsg'];
  const bbox = p?.['proj:bbox'],
    shape = p?.['proj:shape'],
    transform = p?.['proj:transform'];
  const date = p?.datetime;
  if (
    !Number.isInteger(epsg) ||
    !projectionFor(epsg) ||
    (p['proj:code'] !== undefined && !rawCode) ||
    (p['proj:epsg'] !== undefined && p['proj:epsg'] !== epsg) ||
    ![0.3, 0.5, 0.6, 1].includes(cell) ||
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    Number(date.slice(0, 4)) < 2020 ||
    Date.parse(date) > Date.now() ||
    !numbers(bbox, 4) ||
    !numbers(shape, 2) ||
    !shape.every((v) => Number.isInteger(v) && v > 0 && v <= 40000) ||
    !near((bbox[2] - bbox[0]) / cell, shape[1]) ||
    !near((bbox[3] - bbox[1]) / cell, shape[0]) ||
    !(numbers(transform, 9) || numbers(transform, 6)) ||
    ![cell, 0, bbox[0], 0, -cell, bbox[3]].every((v, i) => near(v, transform[i])) ||
    (transform.length === 9 && ![0, 0, 1].every((v, i) => near(v, transform[i + 6])))
  )
    return;
  let url: URL;
  try {
    url = new URL(item?.assets?.image?.href);
  } catch {
    return;
  }
  if (
    url.protocol !== 'https:' ||
    url.host !== 'naipeuwest.blob.core.windows.net' ||
    !url.pathname.startsWith('/naip/') ||
    !/\.tif$/i.test(url.pathname) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return;
  return { href: url.href, bbox: bbox as Bounds, shape: shape as Point, epsg, date, cell };
}
function complete(grid: ImageryGrid): boolean {
  const { radius, center, origin, cell, windows, height } = grid;
  for (let y = 0; y < height; y++) {
    const dy = origin[1] - (y + 0.5) * cell - center[1];
    if (Math.abs(dy) > radius) continue;
    const span = Math.sqrt(radius * radius - dy * dy);
    let next = Math.ceil((center[0] - span - origin[0]) / cell - 0.5);
    const stop = Math.floor((center[0] + span - origin[0]) / cell - 0.5) + 1;
    for (const window of windows) {
      if (y >= window.y0 && y < window.y1 && next >= window.x0) next = Math.max(next, window.x1);
      if (next >= stop) break;
    }
    if (next < stop) return false;
  }
  return true;
}
export function selectImageryGrids(
  items: any,
  coordinate: Coordinate,
  radius: number,
): ImageryGrid[] {
  if (
    !Array.isArray(items?.features) ||
    items.features.length > 100 ||
    (items.links !== undefined &&
      (!Array.isArray(items.links) || items.links.some((link: any) => link?.rel === 'next')))
  )
    throw new CoverageError('source_unavailable', 'NAIP imagery catalog response is incomplete.');
  const tiles = items.features
    .map(parseTile)
    .filter((tile: ImageryTile | undefined): tile is ImageryTile => !!tile) as ImageryTile[];
  tiles.sort(
    (a, b) => b.date.localeCompare(a.date) || a.cell - b.cell || a.href.localeCompare(b.href),
  );
  const tried = new Set<string>();
  const selected: ImageryGrid[] = [];
  let oversized = false;
  for (const tile of tiles) {
    const { cell, epsg, bbox, date } = tile;
    const year = Number(date.slice(0, 4));
    if (selected.length && year >= selected[0].imageryYear) continue;
    const projection = projectionFor(epsg)!;
    const center = proj4('EPSG:4326', projection, [coordinate.lng, coordinate.lat]) as Point;
    if (!center.every(Number.isFinite)) continue;
    const origin: Point = [
      bbox[0] + Math.floor((center[0] - radius - bbox[0]) / cell) * cell,
      bbox[3] + Math.ceil((center[1] + radius - bbox[3]) / cell) * cell,
    ];
    const width = Math.ceil((center[0] + radius - origin[0]) / cell),
      height = Math.ceil((origin[1] - center[1] + radius) / cell);
    const key = [epsg, year, cell, ...origin.map((v) => v.toFixed(5))].join(':');
    if (tried.has(key)) continue;
    tried.add(key);
    const windows: Window[] = [];
    for (const other of tiles) {
      if (other.cell !== cell || other.epsg !== epsg || !other.date.startsWith(String(year)))
        continue;
      const offsetX = (other.bbox[0] - origin[0]) / cell,
        offsetY = (origin[1] - other.bbox[3]) / cell;
      if (!aligned(offsetX) || !aligned(offsetY)) continue;
      const x = Math.round(offsetX),
        y = Math.round(offsetY);
      const x0 = Math.max(0, x),
        y0 = Math.max(0, y),
        x1 = Math.min(width, x + other.shape[1]),
        y1 = Math.min(height, y + other.shape[0]);
      if (x0 < x1 && y0 < y1)
        windows.push({ tile: other, x0, y0, x1, y1, left: x0 - x, top: y0 - y });
    }
    windows.sort((a, b) => a.x0 - b.x0 || b.x1 - a.x1 || b.tile.date.localeCompare(a.tile.date));
    const grid = {
      projection,
      center,
      origin,
      width,
      height,
      radius,
      cell,
      imageryYear: year,
      windows,
    };
    if (!windows.length || windows.length > 6 || !complete(grid)) continue;
    if (width * height > 8_000_000) {
      oversized = true;
      continue;
    }
    selected.push(grid);
    if (selected.length === 2) break;
  }
  if (selected.length) return selected;
  if (oversized)
    throw new CoverageError(
      'area_too_large',
      'Available NAIP imagery exceeds the search area limit. Choose a smaller radius.',
    );
  throw new CoverageError(
    'imagery_unavailable',
    'No recent compatible NAIP imagery fully covers the search circle.',
  );
}
