import type { IncomingMessage, ServerResponse } from 'node:http';
import { isCoordinate, type GeocodeMatch } from '../src/campaign.ts';

const endpoint = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';
const responseLimit = 128 * 1024;
const requestLimit = 4096;

export class GeocodeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function lookupAddress(
  address: string,
  fetcher: typeof fetch = fetch,
): Promise<GeocodeMatch[]> {
  if (typeof address !== 'string' || address.trim().length < 3 || address.length > 240) {
    throw new GeocodeError(400, 'Enter a complete US street address.');
  }
  const url = new URL(endpoint);
  url.searchParams.set('address', address.trim());
  url.searchParams.set('benchmark', 'Public_AR_Current');
  url.searchParams.set('format', 'json');
  const response = await fetcher(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!response.ok || !response.body) throw new GeocodeError(502, 'Address search is unavailable.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit)
        throw new GeocodeError(502, 'Address search returned too much data.');
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  const result = JSON.parse(body) as { result?: { addressMatches?: unknown } };
  if (!Array.isArray(result?.result?.addressMatches))
    throw new GeocodeError(502, 'Address search returned an unexpected response.');
  const matches = new Map<string, GeocodeMatch>();
  for (const entry of result.result.addressMatches) {
    if (!entry || typeof entry !== 'object') continue;
    const match = entry as { matchedAddress?: unknown; coordinates?: { x?: unknown; y?: unknown } };
    const center = { lat: match.coordinates?.y, lng: match.coordinates?.x };
    if (
      typeof match.matchedAddress !== 'string' ||
      !match.matchedAddress.trim() ||
      match.matchedAddress.length > 256 ||
      !isCoordinate(center)
    )
      continue;
    const label = match.matchedAddress.trim();
    matches.set(JSON.stringify([label, center.lat, center.lng]), { label, center });
    if (matches.size === 8) break;
  }
  if (result.result.addressMatches.length && !matches.size)
    throw new GeocodeError(502, 'Address search returned an unexpected response.');
  return [...matches.values()];
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(status === 413 || status === 408 ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify(value));
}

function boundedRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail(new GeocodeError(408, 'Address request timed out.')), 5000);
    function cleanup() {
      clearTimeout(timer);
      req.off('data', data);
      req.off('end', end);
      req.off('error', fail);
      req.off('aborted', aborted);
    }
    function fail(error: Error) {
      req.pause();
      cleanup();
      // A client may close a rejected upload while the error response is being written.
      req.once('error', () => {});
      reject(error);
    }
    function aborted() {
      fail(new GeocodeError(400, 'Address request closed.'));
    }
    function data(chunk: Buffer) {
      size += chunk.byteLength;
      if (size > requestLimit) {
        // Stop accepting the upload immediately. The 413 response closes this HTTP connection.
        fail(new GeocodeError(413, 'Address request is too large.'));
        return;
      }
      chunks.push(chunk);
    }
    function end() {
      cleanup();
      resolve(Buffer.concat(chunks));
    }
    req.on('data', data);
    req.once('end', end);
    req.once('error', fail);
    req.once('aborted', aborted);
    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) > requestLimit)
      fail(new GeocodeError(413, 'Address request is too large.'));
  });
}

export async function readLocalJson(req: IncomingMessage): Promise<unknown> {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json'))
    throw new GeocodeError(415, 'Send the address as JSON.');
  const body = await boundedRequestBody(req);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new GeocodeError(400, 'Enter a complete US street address.');
  }
}
async function requestAddress(req: IncomingMessage): Promise<string> {
  const input = await readLocalJson(req);
  const address = (input as { address?: unknown } | null)?.address;
  if (typeof address !== 'string')
    throw new GeocodeError(400, 'Enter a complete US street address.');
  return address;
}

/** Local same-origin address search; never accepts a caller-supplied upstream URL. */
export function geocodeMiddleware(fetcher: typeof fetch = fetch) {
  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.url?.split('?')[0] !== '/api/geocode') return next();
    if (req.method !== 'POST')
      return json(res, 405, { error: 'Use address search to submit an address.' });
    const origin = req.headers.origin;
    if (
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (origin &&
        origin !== `http://${req.headers.host}` &&
        origin !== `https://${req.headers.host}`)
    )
      return json(res, 403, { error: 'Address search must originate from Pool Shark.' });
    try {
      const address = await requestAddress(req);
      json(res, 200, { matches: await lookupAddress(address, fetcher) });
    } catch (error) {
      if (res.destroyed) return;
      const status = error instanceof GeocodeError ? error.status : 502;
      const message =
        error instanceof GeocodeError
          ? error.message
          : 'Address search is unavailable. Try again or place a pin on the map.';
      json(res, status, { error: message });
    }
  };
}
