import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import proj4 from 'proj4';
import { DiscoveryJobs } from '../host/jobs.ts';
import { publicDemo, publicOrigin } from '../host/public.ts';
import type { PreparedDiscovery } from '../server/discovery-data.ts';

const origin = 'https://pool.example';
test('public hosting requires an explicit HTTPS origin', () => {
  for (const raw of [
    undefined,
    '',
    'http://pool.example',
    origin + '/extra',
    'https://name@pool.example',
  ])
    assert.throws(() => publicOrigin(raw));
  assert.equal(publicOrigin(origin), origin);
});

const center = { lat: 33.7456, lng: -117.8678 };
const area = { center, radiusMiles: 0.25 };
const imageryDigest = 'a'.repeat(64);
const candidate = {
  id: 'pool',
  center,
  address: '123 Fixture Street',
  areaSqM: 43,
  score: 0.9,
  landUse: '1110',
};
const result = {
  candidates: [candidate],
  parcelsChecked: 1,
  detected: 1,
  truncated: false,
  imageryDigest,
  imagerySource: 'Fixture imagery',
  addressSource: 'Fixture addresses',
};
function prepared(): PreparedDiscovery {
  const point = proj4('EPSG:4326', '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs', [
    center.lng,
    center.lat,
  ]) as [number, number];
  return {
    input: area,
    origin: [point[0] - 30, point[1] + 30],
    center: point,
    radius: 402,
    width: 100,
    height: 100,
    rgb: new Uint8Array(100 * 100 * 3).fill(100),
    coverage: new Uint8Array(100 * 100).fill(1),
    parcels: [],
    land: [],
    imageryDigest,
    imageryYear: 2024,
  };
}
test('public demo scopes searches, evidence and decisions to server-owned sessions and bounds admission', async (t) => {
  let time = 1_000;
  let lookups = 0;
  let admissions = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const staged = new Map<string, PreparedDiscovery>();
  const demo = publicDemo({
    origin,
    page: Buffer.from('page'),
    now: () => time,
    limits: {
      lifetimeMs: 60_000,
      maxSessions: 2,
      maxSearches: 1,
      maxGeocodes: 1,
      totalSearches: 2,
      totalGeocodes: 3,
      maxRequests: 8,
      maxConcurrentGeocodes: 1,
    },
    createJobs: () =>
      new DiscoveryJobs(
        {
          async prepare() {
            admissions++;
            await gate;
            return prepared();
          },
          async submit(_area, id) {
            return id;
          },
          async deliver() {},
          async get() {
            return {
              status: 'succeeded',
              outcome: { kind: 'module-report', report: { output: result } },
            };
          },
        },
        staged,
      ),
    lookup: async () => {
      lookups++;
      return [];
    },
  });
  const server = createServer(
    (req, res) => void demo.middleware(req, res, () => res.writeHead(200).end('page')),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    release();
    await demo.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = 'http://127.0.0.1:' + addr.port;
  async function request(path: string, opts: RequestInit = {}, cookie?: string) {
    const headers = new Headers(opts.headers);
    headers.set('Host', 'pool.example');
    if (cookie) headers.set('Cookie', cookie);
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        url + path,
        { method: opts.method, headers: Object.fromEntries(headers) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: res.headers as Record<string, string>,
              }),
            ),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(typeof opts.body === 'string' ? opts.body : undefined);
    });
  }
  function write(path: string, body: unknown, cookie?: string, method = 'POST', source = origin) {
    return request(
      '/poolshark/api/' + path,
      {
        method,
        headers: { 'Content-Type': 'application/json', Origin: source },
        body: JSON.stringify(body),
      },
      cookie,
    );
  }
  async function page(cookie?: string) {
    const response = await request('/poolshark/', {}, cookie);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
  }
  function issuedCookie(response: Response) {
    const header = response.headers.get('set-cookie');
    assert.ok(header);
    assert.match(header, /Path=\/; Max-Age=60; HttpOnly; Secure; SameSite=Strict/);
    return header.split(';')[0];
  }
  const health = await request('/poolshark/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('set-cookie'), null);
  // Passive browsing, including malicious cookie guesses, must never reserve a visitor slot.
  for (let i = 0; i < 20; i++) await page('__Host-poolshark-session=visitor-chosen');
  assert.equal((await request('/api/discovery')).status, 404);
  const requestId = randomUUID();
  const input = { ...area, requestId };
  for (const refusal of [
    await request('/poolshark/api/discovery/' + randomUUID()),
    await write('discovery', input, undefined, 'POST', 'https://unrelated.example'),
    await write('discovery', { ...input, radiusMiles: 4 }),
    await write('discovery', { ...input, tenant: 'other' }),
    await write('geocode', { address: 'a' }),
    await write('geocode', { address: '123 Fixture Street', url: 'https://other.example' }),
    await write(
      'geocode',
      { address: '123 Fixture Street' },
      undefined,
      'POST',
      'https://other.example',
    ),
    await request('/poolshark/api/geocode'),
  ]) {
    assert.ok(refusal.status >= 400);
    assert.equal(refusal.headers.get('set-cookie'), null);
  }
  assert.equal(admissions, 0);
  assert.equal(lookups, 0);
  const first = await write('discovery', input, '__Host-poolshark-session=visitor-chosen');
  assert.equal(first.status, 202);
  const cookieA = issuedCookie(first);
  assert.notEqual(cookieA, '__Host-poolshark-session=visitor-chosen');
  await page(cookieA);
  const { id: a } = await first.json();
  assert.notEqual(a, requestId);
  const retry = await write('discovery', input, cookieA);
  assert.equal(retry.status, 202);
  assert.equal((await retry.json()).id, a);
  const busy = await write('discovery', input);
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get('set-cookie'), null);
  const firstGeocode = await write('geocode', { address: '123 Fixture Street' });
  assert.equal(firstGeocode.status, 200);
  const cookieB = issuedCookie(firstGeocode);
  assert.notEqual(cookieB, cookieA);
  for (let i = 0; i < 20; i++) await page();
  const slots = await write('geocode', { address: '123 Fixture Street' });
  assert.equal(slots.status, 429);
  assert.match((await slots.json()).error, /shared demo visitor slots/);
  assert.equal(slots.headers.get('set-cookie'), null);
  release();
  async function ready(id: string, cookie: string) {
    for (let i = 0; i < 30; i++) {
      const response = await request('/poolshark/api/discovery/' + id, {}, cookie);
      assert.equal(response.status, 200);
      const data = await response.json();
      if (data.status === 'succeeded') return data;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Synthetic search not completed.');
  }
  assert.equal((await ready(a, cookieA)).visionEnabled, false);
  const second = await write('discovery', input, cookieB);
  assert.equal(second.status, 202);
  const { id: b } = await second.json();
  assert.notEqual(a, b);
  await ready(b, cookieB);
  for (const suffix of ['', '/evidence/pool', '/shortlist.csv'])
    assert.equal(
      (await request('/poolshark/api/discovery/' + a + suffix, {}, cookieB)).status,
      404,
    );
  assert.equal((await request('/poolshark/api/discovery/' + a, {})).status, 404);
  const decision = { imageryDigest, decision: 'confirmed' };
  assert.equal(
    (await write('discovery/' + a + '/reviews/pool', decision, cookieB, 'PUT')).status,
    404,
  );
  assert.equal(
    (await write('discovery/' + a + '/reviews/pool', decision, cookieA, 'PUT')).status,
    200,
  );
  assert.equal(
    (await request('/poolshark/api/discovery/' + a + '/evidence/pool', {}, cookieA)).status,
    200,
  );
  assert.match(
    await (await request('/poolshark/api/discovery/' + a + '/shortlist.csv', {}, cookieA)).text(),
    /Fixture Street/,
  );
  assert.deepEqual((await ready(b, cookieB)).reviews, {});
  assert.equal(
    (await write('discovery/' + a + '/vision/pool', { imageryDigest }, cookieA)).status,
    404,
  );
  assert.equal(
    (await write('discovery', { ...input, requestId: randomUUID() }, cookieA)).status,
    429,
  );
  assert.equal(
    (
      await write(
        'geocode',
        { address: '123 Fixture Street', url: 'https://other.example' },
        cookieA,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await write(
        'geocode',
        { address: '123 Fixture Street' },
        cookieA,
        'POST',
        'https://other.example',
      )
    ).status,
    403,
  );
  assert.equal(lookups, 1);
  assert.equal((await write('geocode', { address: '123 Fixture Street' }, cookieA)).status, 200);
  assert.equal((await write('geocode', { address: '123 Fixture Street' }, cookieA)).status, 429);
  assert.equal((await write('geocode', { address: '123 Fixture Street' }, cookieB)).status, 429);
  assert.equal(admissions, 2);
  assert.equal(lookups, 2);
  time += 60_001;
  assert.equal((await request('/poolshark/api/discovery/' + a, {}, cookieA)).status, 404);
  await page(cookieA);
  const globalSearch = await write('discovery', input, cookieA);
  assert.equal(globalSearch.status, 429);
  assert.match((await globalSearch.json()).error, /shared demo search capacity/);
  assert.equal(globalSearch.headers.get('set-cookie'), null);
  const third = await write('geocode', { address: '123 Fixture Street' }, cookieA);
  assert.equal(third.status, 200);
  const cookieC = issuedCookie(third);
  assert.notEqual(cookieC, cookieA);
  const globalGeocode = await write('geocode', { address: '123 Fixture Street' });
  assert.equal(globalGeocode.status, 429);
  assert.match((await globalGeocode.json()).error, /shared demo address search capacity/);
  assert.equal(globalGeocode.headers.get('set-cookie'), null);
  assert.equal((await request('/poolshark/healthz')).status, 200);
  await page();
});
