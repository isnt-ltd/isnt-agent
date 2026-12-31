import { createHash } from 'node:crypto';
import { PNG } from 'pngjs';
import { isCoordinate } from '../src/campaign.ts';
import { fromCustomClient, BaseClient, BaseResponse } from 'geotiff';
import proj4 from 'proj4';
import { CoverageError } from '../src/coverage.ts';
import { fetchBoundedJson } from './bounded-json.ts';
import { readProperties } from './properties.ts';
import { selectImageryGrids, imageryQueryBounds, type ImageryGrid } from './imagery.ts';
import {
  validateDiscoveryInput,
  parseDiscoveryResult,
  type DiscoveryInput,
  type DiscoveryResult,
  type PoolCandidate,
} from '../src/discovery.ts';

const UTM = '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs';
const CELL = 0.6;
const SCAG_SOURCE = 'Orange County open parcel situs + SCAG 2024 existing land use';
const STAC = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const TOKEN = 'https://planetarycomputer.microsoft.com/api/sas/v1/token/naip';
export type Point = [number, number];
export type Polygon = Point[][];
export type Bounds = [number, number, number, number];
export type Parcel = { id: string; address: string; polygons: Polygon[] };
export type LandUse = { id: string; code: string; polygons: Polygon[]; residentialLabel?: string };
export type PreparedDiscovery = {
  input: DiscoveryInput;
  origin: Point;
  center: Point;
  radius: number;
  width: number;
  height: number;
  rgb: Uint8Array;
  coverage: Uint8Array;
  parcels: Parcel[];
  land: LandUse[];
  imageryDigest: string;
  imageryYear: number;
  projection?: string;
  cell?: number;
  addressSource?: string;
  catalogItemId?: string;
  olderGrid?: ImageryGrid;
  pricingState?: string;
};

class RangeResponse extends BaseResponse {
  constructor(
    private response: Response,
    private bytes: ArrayBuffer,
  ) {
    super();
  }
  get status() {
    return this.response.status;
  }
  getHeader(name: string) {
    return this.response.headers.get(name) ?? undefined;
  }
  async getData() {
    return this.bytes;
  }
}
class RangeClient extends BaseClient {
  constructor(
    url: string,
    private budget: { requests: number; bytes: number },
    private signal: AbortSignal,
  ) {
    super(url);
  }
  async request(options: RequestInit = {}): Promise<BaseResponse> {
    const headers = new Headers(options.headers),
      range = headers.get('range');
    const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    if (!m) throw new Error('Only bounded imagery ranges are allowed.');
    const size = Number(m[2]) - Number(m[1]) + 1;
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > 4 * 1024 * 1024 ||
      ++this.budget.requests > 256 ||
      (this.budget.bytes += size) > 64 * 1024 * 1024
    )
      throw new CoverageError(
        'area_too_large',
        'Imagery transit limit reached. Choose a smaller search area.',
      );
    const response = await fetch(this.url, { headers, signal: this.signal, redirect: 'error' });
    if (response.status !== 206 || !response.body) throw new Error('Imagery range unavailable.');
    const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
      response.headers.get('content-range') ?? '',
    );
    if (
      !contentRange ||
      Number(contentRange[1]) !== Number(m[1]) ||
      Number(contentRange[2]) !== Math.min(Number(m[2]), Number(contentRange[3]) - 1)
    ) {
      await response.body.cancel();
      throw new Error('Unexpected imagery range.');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > size) throw new Error('Imagery response exceeds range.');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (total !== Number(contentRange[2]) - Number(contentRange[1]) + 1)
      throw new Error('Incomplete imagery range.');
    const bytes = Uint8Array.from(Buffer.concat(chunks)).buffer;
    return new RangeResponse(response, bytes);
  }
}

export async function readImagery(
  grid: ImageryGrid,
  token: string,
  signal: AbortSignal,
  budget = { requests: 0, bytes: 0 },
) {
  const { width, height, cell, origin, center, radius, windows } = grid;
  const rgb = new Uint8Array(width * height * 3),
    coverage = new Uint8Array(width * height);
  for (const { tile, x0, y0, x1, y1, left, top } of windows) {
    signal.throwIfAborted();
    const url = new URL(tile.href);
    url.search = token;
    try {
      const tif = await fromCustomClient(
        new RangeClient(url.href, budget, signal),
        { allowFullFile: false, maxRanges: 0 },
        signal,
      );
      const image = await tif.getImage();
      const actual = image.getBoundingBox(),
        resolution = image.getResolution(),
        keys = image.getGeoKeys();
      const near = (a: number, b: number) => Math.abs(a - b) < 0.00001;
      if (
        keys?.ProjectedCSTypeGeoKey !== tile.epsg ||
        keys.GTRasterTypeGeoKey !== 1 ||
        !near(resolution[0], cell) ||
        !near(resolution[1], -cell) ||
        actual.some((v, i) => !near(v, tile.bbox[i])) ||
        image.getHeight() !== tile.shape[0] ||
        image.getWidth() !== tile.shape[1] ||
        !near(origin[0] + x0 * cell, actual[0] + left * cell) ||
        !near(origin[1] - y0 * cell, actual[3] - top * cell) ||
        image.getSamplesPerPixel() < 3 ||
        [0, 1, 2].some((i) => image.getBitsPerSample(i) !== 8 || image.getSampleFormat(i) !== 1) ||
        image.getFileDirectory().hasTag('ModelTransformation')
      )
        throw new CoverageError(
          'imagery_unavailable',
          'NAIP image metadata does not match the supported pixel grid.',
        );
      const w = x1 - x0,
        h = y1 - y0;
      const data = await image.readRasters({
        window: [left, top, left + w, top + h],
        samples: [0, 1, 2],
        interleave: true,
        signal,
      });
      const nodata = image.getGDALNoData();
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const dest = (y + y0) * width + x + x0,
            src = (y * w + x) * 3;
          if (
            coverage[dest] ||
            (nodata !== null &&
              data[src] === nodata &&
              data[src + 1] === nodata &&
              data[src + 2] === nodata)
          )
            continue;
          rgb[dest * 3] = Number(data[src]);
          rgb[dest * 3 + 1] = Number(data[src + 1]);
          rgb[dest * 3 + 2] = Number(data[src + 2]);
          coverage[dest] = 1;
        }
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      throw new CoverageError(
        'source_unavailable',
        'NAIP imagery could not be read within the search bounds.',
      );
    }
  }
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (
        Math.hypot(
          origin[0] + (x + 0.5) * cell - center[0],
          origin[1] - (y + 0.5) * cell - center[1],
        ) <= radius &&
        !coverage[y * width + x]
      )
        throw new CoverageError(
          'imagery_unavailable',
          'NAIP imagery does not fully cover the search circle.',
        );
    }
  return { rgb, coverage };
}

export async function readCompatibleImagery(
  grids: ImageryGrid[],
  token: string,
  signal: AbortSignal,
) {
  const budget = { requests: 0, bytes: 0 };
  const attempts = grids.slice(0, 2);
  for (const grid of attempts) {
    signal.throwIfAborted();
    try {
      return { grid, ...(await readImagery(grid, token, signal, budget)) };
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof CoverageError) ||
        error.code !== 'imagery_unavailable' ||
        attempts.length === 1
      )
        throw error;
    }
  }
  throw new CoverageError(
    'imagery_unavailable',
    'Recent and older compatible NAIP imagery could not provide usable coverage of the search circle.',
  );
}

async function imageryToken(signal: AbortSignal): Promise<string> {
  try {
    const result = await fetchBoundedJson(TOKEN, signal, 8192);
    if (typeof result.token !== 'string' || !result.token || result.token.length > 4096)
      throw new Error();
    return result.token;
  } catch {
    throw new CoverageError('source_unavailable', 'NAIP imagery access is unavailable.');
  }
}

export async function prepareDiscovery(
  value: DiscoveryInput,
  callerSignal: AbortSignal,
): Promise<PreparedDiscovery> {
  const input = validateDiscoveryInput(value),
    signal = AbortSignal.any([callerSignal, AbortSignal.timeout(60_000)]);
  const radius = input.radiusMiles * 1609.344;
  const bbox = imageryQueryBounds(input.center, radius);
  const { parcels, land, addressSource, catalogItemId, pricingState } = await readProperties(
    input,
    bbox,
    signal,
  );
  const stac = new URL(STAC);
  stac.searchParams.set('collections', 'naip');
  stac.searchParams.set('bbox', bbox.join(','));
  stac.searchParams.set('datetime', '2020-01-01/..');
  stac.searchParams.set('limit', '100');
  let items;
  try {
    items = await fetchBoundedJson(stac, signal, 2 * 1024 * 1024);
  } catch {
    throw new CoverageError('source_unavailable', 'NAIP imagery catalog is unavailable.');
  }
  const grids = selectImageryGrids(items, input.center, radius);
  const token = await imageryToken(signal);
  const { grid, rgb, coverage } = await readCompatibleImagery(grids, token, signal);
  const { center, origin, width, height, cell, projection, imageryYear } = grid;
  const imageryDigest = createHash('sha256').update(rgb).update(coverage).digest('hex');
  return {
    input,
    origin,
    center,
    radius,
    width,
    height,
    rgb,
    coverage,
    parcels,
    land,
    imageryDigest,
    imageryYear,
    cell,
    projection,
    addressSource,
    catalogItemId,
    olderGrid: grids.find((alternate) => alternate.imageryYear < imageryYear),
    pricingState,
  };
}

function inRing(p: Point, ring: Point[]): boolean {
  let result = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i],
      b = ring[j];
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      result = !result;
  }
  return result;
}
export function contains(p: Point, polygons: Polygon[]): boolean {
  return polygons.some((poly) => inRing(p, poly[0]) && !poly.slice(1).some((r) => inRing(p, r)));
}
export function residentialLabel(land: LandUse, addressSource?: string): string | undefined {
  if (land.residentialLabel) return land.residentialLabel;
  if ((!addressSource || addressSource === SCAG_SOURCE) && /^111[0-3]$/.test(land.code))
    return 'Single-family residential (SCAG ' + land.code + ')';
}
export function analyzePreparedDiscovery(
  p: PreparedDiscovery,
  signal: AbortSignal,
): DiscoveryResult {
  const { width, height, rgb, coverage, origin, center, radius, cell = CELL, projection = UTM } = p,
    mask = new Uint8Array(width * height),
    queue = new Int32Array(width * height),
    found: PoolCandidate[] = [];
  for (let k = 0; k < mask.length; k++) {
    if (k % 65536 === 0) signal.throwIfAborted();
    const r = rgb[k * 3],
      g = rgb[k * 3 + 1],
      b = rgb[k * 3 + 2];
    if (coverage[k] && g > 80 && b > 90 && g - r > 22 && b - r > 25 && b >= g * 0.78) mask[k] = 1;
  }
  for (let k = 0; k < mask.length; k++) {
    if (k % 65536 === 0) signal.throwIfAborted();
    if (!mask[k]) continue;
    let tail = 1,
      head = 0,
      sx = 0,
      sy = 0,
      minX = width,
      maxX = 0,
      minY = height,
      maxY = 0;
    queue[0] = k;
    mask[k] = 0;
    while (head < tail) {
      const q = queue[head++],
        x = q % width,
        y = Math.floor(q / width);
      sx += x;
      sy += y;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      for (const n of [
        x > 0 ? q - 1 : -1,
        x + 1 < width ? q + 1 : -1,
        y > 0 ? q - width : -1,
        y + 1 < height ? q + width : -1,
      ])
        if (n >= 0 && mask[n]) {
          mask[n] = 0;
          queue[tail++] = n;
        }
    }
    const area = tail * cell * cell,
      w = maxX - minX + 1,
      h = maxY - minY + 1,
      fill = tail / (w * h),
      aspect = Math.max(w, h) / Math.min(w, h);
    if (area < 12 || area > 180 || Math.min(w, h) * cell < 2.4 || aspect > 4.5 || fill < 0.32)
      continue;
    const x = origin[0] + (sx / tail + 0.5) * cell,
      y = origin[1] - (sy / tail + 0.5) * cell;
    if (
      Math.hypot(x - center[0], y - center[1]) > radius ||
      minX === 0 ||
      maxX === width - 1 ||
      minY === 0 ||
      maxY === height - 1
    )
      continue;
    const point = proj4(projection, 'EPSG:4326', [x, y]) as Point;
    const matches = p.parcels.filter((parcel) => contains(point, parcel.polygons));
    if (matches.length !== 1) continue;
    const parcel = matches[0],
      land = p.land.filter((l) => contains(point, l.polygons));
    const landUse = land.length === 1 && residentialLabel(land[0], p.addressSource);
    if (
      !parcel.id ||
      !parcel.address.trim() ||
      land.length !== 1 ||
      land[0].id !== parcel.id ||
      !landUse
    )
      continue;
    const score =
      Math.round(Math.min(0.95, 0.4 + fill * 0.35 + Math.min(area / 60, 0.15)) * 100) / 100;
    found.push({
      id: createHash('sha256').update(parcel.id).digest('hex').slice(0, 20),
      center: { lat: Number(point[1].toFixed(6)), lng: Number(point[0].toFixed(6)) },
      address: parcel.address,
      areaSqM: Math.round(area),
      score,
      landUse,
    });
  }
  found.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const unique = found.filter(
    (candidate, index) => found.findIndex((other) => other.id === candidate.id) === index,
  );
  const residentialIds = new Set(
    p.land
      .filter((land) => land.id && residentialLabel(land, p.addressSource))
      .map((land) => land.id),
  );
  const eligibleParcels = new Set(
    p.parcels
      .filter((parcel) => parcel.id && parcel.address.trim() && residentialIds.has(parcel.id))
      .map((parcel) => parcel.id),
  ).size;
  const result: DiscoveryResult = {
    candidates: unique.slice(0, 24),
    detected: unique.length,
    parcelsChecked: p.parcels.length,
    eligibleParcels,
    truncated: unique.length > 24,
    imagerySource:
      'USDA NAIP ' +
      p.imageryYear +
      ' via Microsoft Planetary Computer; color/shape review candidates',
    addressSource: p.addressSource ?? SCAG_SOURCE,
    ...(p.catalogItemId ? { catalogItemId: p.catalogItemId } : {}),
    imageryDigest: p.imageryDigest,
    imageryYear: p.imageryYear,
  };
  while (Buffer.byteLength(JSON.stringify(result)) > 8192) {
    result.candidates.pop();
    result.truncated = true;
  }
  if (!parseDiscoveryResult(result)) throw new Error('Invalid discovery output.');
  return result;
}

/** North-up 96-pixel crop of the exact native-resolution raster used for analysis. */
export function renderCandidateEvidence(
  prepared: PreparedDiscovery,
  candidate: Pick<PoolCandidate, 'id' | 'center'>,
): Buffer {
  return renderCrop(prepared, candidate, 96);
}

type EvidenceRaster = Pick<
  PreparedDiscovery,
  'origin' | 'center' | 'radius' | 'width' | 'height' | 'rgb' | 'coverage' | 'cell' | 'projection'
>;
type EvidenceCandidate = Pick<PoolCandidate, 'id' | 'center'>;

function renderCrop(raster: EvidenceRaster, candidate: EvidenceCandidate, size: 96 | 192): Buffer {
  if (!isCoordinate(candidate.center)) throw new Error('Invalid evidence coordinate.');
  const {
    origin,
    center,
    radius,
    width,
    height,
    rgb,
    coverage,
    cell = CELL,
    projection = UTM,
  } = raster;
  const point = proj4('EPSG:4326', projection, [candidate.center.lng, candidate.center.lat]);
  const column = Math.floor((point[0] - origin[0]) / cell);
  const row = Math.floor((origin[1] - point[1]) / cell);
  if (
    column < 0 ||
    column >= width ||
    row < 0 ||
    row >= height ||
    !coverage[row * width + column] ||
    Math.hypot(point[0] - center[0], point[1] - center[1]) > radius
  )
    throw new Error('Candidate does not lie in the covered search area.');
  const image = new PNG({ width: size, height: size });
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sourceX = column + x - size / 2;
      const sourceY = row + y - size / 2;
      if (sourceX < 0 || sourceY < 0 || sourceX >= width || sourceY >= height) continue;
      const source = sourceY * width + sourceX;
      if (
        !coverage[source] ||
        Math.hypot(
          origin[0] + (sourceX + 0.5) * cell - center[0],
          origin[1] - (sourceY + 0.5) * cell - center[1],
        ) > radius
      )
        continue;
      const dest = (y * size + x) * 4;
      image.data[dest] = rgb[source * 3];
      image.data[dest + 1] = rgb[source * 3 + 1];
      image.data[dest + 2] = rgb[source * 3 + 2];
      image.data[dest + 3] = 255;
    }
  }
  return PNG.sync.write(image);
}

/** Prepare alternate views for this search; older imagery is fetched only on demand. */
export function prepareAlternateViews(
  prepared: PreparedDiscovery,
  candidates: PoolCandidate[],
): (id: string, view: 'wide' | 'older', signal: AbortSignal) => Promise<Buffer | null> {
  const eligible = candidates.slice(0, 24).map(({ id, center }) => ({ id, center: { ...center } }));
  const wide = new Map<string, Buffer>();
  for (const candidate of eligible) {
    try {
      wide.set(candidate.id, renderCrop(prepared, candidate, 192));
    } catch {
      // An uncovered candidate cannot provide an alternate view.
    }
  }
  const olderGrid = prepared.olderGrid;
  return alternateViewProvider(
    wide,
    eligible,
    olderGrid && olderGrid.imageryYear < prepared.imageryYear ? olderGrid : undefined,
  );
}

// The provider owns only small crops, candidate coordinates and catalog metadata.
// Keeping this closure separate from preparation allows the primary raster to be released.
function alternateViewProvider(
  wide: Map<string, Buffer>,
  candidates: EvidenceCandidate[],
  grid: ImageryGrid | undefined,
) {
  let older: Promise<Map<string, Buffer>> | undefined;
  return async (
    id: string,
    view: 'wide' | 'older',
    signal: AbortSignal,
  ): Promise<Buffer | null> => {
    signal.throwIfAborted();
    if (!wide.has(id)) return null;
    if (view === 'wide') return wide.get(id) ?? null;
    if (!grid) return null;
    older ??= readOlderCrops(grid, candidates, signal);
    const crops = await older;
    signal.throwIfAborted();
    return crops.get(id) ?? null;
  };
}

async function readOlderCrops(
  grid: ImageryGrid,
  candidates: EvidenceCandidate[],
  callerSignal: AbortSignal,
): Promise<Map<string, Buffer>> {
  const crops = new Map<string, Buffer>();
  const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(30_000)]);
  try {
    const token = await imageryToken(signal);
    const raster = { ...grid, ...(await readImagery(grid, token, signal)) };
    for (const candidate of candidates) {
      signal.throwIfAborted();
      try {
        crops.set(candidate.id, renderCrop(raster, candidate, 96));
      } catch {
        // The candidate center may not be covered in the older acquisition.
      }
    }
  } catch {
    return new Map();
  }
  return crops;
}
