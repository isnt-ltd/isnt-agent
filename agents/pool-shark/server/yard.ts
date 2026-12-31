import { PNG } from 'pngjs';
import proj4 from 'proj4';
import type { Coordinate } from '../src/campaign.ts';
import {
  contains,
  residentialLabel,
  renderCandidateEvidence,
  type PreparedDiscovery,
} from './discovery-data.ts';

// Select only the parcel under the operator's cursor. Dim adjoining lots in the concept photo.
export function selectYard(p: PreparedDiscovery, center: Coordinate) {
  const point: [number, number] = [center.lng, center.lat];
  const matches = p.parcels.filter((parcel) => contains(point, parcel.polygons));
  if (matches.length !== 1 || !matches[0].id.trim() || !matches[0].address.trim()) return null;
  const parcel = matches[0];
  const uses = p.land.filter((use) => contains(point, use.polygons));
  if (uses.length !== 1 || uses[0].id !== parcel.id || !residentialLabel(uses[0], p.addressSource))
    return null;
  const cell = p.cell ?? 0.6,
    projection = p.projection ?? '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs';
  const [x, y] = proj4('EPSG:4326', projection, point);
  if (Math.hypot(x - p.center[0], y - p.center[1]) > p.radius) return null;
  const col = Math.floor((x - p.origin[0]) / cell),
    row = Math.floor((p.origin[1] - y) / cell);
  if (!p.coverage[row * p.width + col]) return null;
  const image = PNG.sync.read(renderCandidateEvidence(p, { center, id: 'yard' }));
  // Project the parcel once. Pixels and boundaries then share the photo grid.
  const polygons = parcel.polygons.map((poly) =>
    poly.map((ring) => ring.map((v) => proj4('EPSG:4326', projection, v) as [number, number])),
  );
  const mask = Buffer.alloc(Math.ceil((image.width * image.height) / 8));
  for (let j = 0; j < image.height; j++)
    for (let i = 0; i < image.width; i++) {
      const k = j * image.width + i;
      if (
        image.data[k * 4 + 3] &&
        contains(
          [
            p.origin[0] + (col + i - image.width / 2 + 0.5) * cell,
            p.origin[1] - (row + j - image.height / 2 + 0.5) * cell,
          ],
          polygons,
        )
      )
        mask[k >> 3] |= 1 << (k % 8);
      else
        for (let band = 0; band < 3; band++)
          image.data[k * 4 + band] = Math.round(image.data[k * 4 + band] * 0.35);
    }
  return {
    address: parcel.address,
    center,
    imageryDigest: p.imageryDigest,
    year: p.imageryYear,
    metersPerPixel: cell,
    size: image.width,
    mask: mask.toString('base64'),
    photo: 'data:image/png;base64,' + PNG.sync.write(image).toString('base64'),
  };
}
