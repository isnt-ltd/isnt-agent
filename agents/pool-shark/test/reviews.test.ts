import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import proj4 from 'proj4';
import type { VisionDecider } from '../server/vision.ts';
import { DiscoveryJobs, discoveryMiddleware } from '../host/jobs.ts';
import type { PreparedDiscovery } from '../server/discovery-data.ts';
import type { DiscoveryInput, DiscoveryResult } from '../src/discovery.ts';

const area: DiscoveryInput = { center: { lat: 33.7456, lng: -117.8678 }, radiusMiles: 0.25 };
const imageryDigest = 'a'.repeat(64);
const candidate = {
  id: 'synthetic-pool',
  center: area.center,
  address: '123 Fixture Street',
  areaSqM: 43,
  score: 0.9,
  landUse: '1110',
};
const result: DiscoveryResult = {
  candidates: [candidate, { ...candidate, id: 'no-crop', center: { lat: 0, lng: 0 } }],
  parcelsChecked: 2,
  detected: 2,
  truncated: false,
  imageryDigest,
  imagerySource: 'Fixture imagery',
  addressSource: 'Fixture address',
};
function prepared(): PreparedDiscovery {
  const point = proj4('EPSG:4326', '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs', [
    area.center.lng,
    area.center.lat,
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
async function fixture(output = result, decide?: VisionDecider) {
  const runs = new Map<string, { status: string; outcome?: unknown }>();
  const jobs = new DiscoveryJobs(
    {
      prepare: async () => prepared(),
      submit: async (_area, id) => {
        runs.set(id, {
          status: 'succeeded',
          outcome: { kind: 'module-report', report: { output } },
        });
        return id;
      },
      async deliver() {},
      async get(id) {
        return structuredClone(runs.get(id)!);
      },
    },
    new Map(),
    decide,
  );
  const middleware = discoveryMiddleware(jobs);
  const server = createServer(
    (req, res) => void middleware(req, res, () => res.writeHead(404).end()),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/discovery`;
  async function start() {
    const id = randomUUID();
    jobs.start({ ...area, requestId: id });
    for (let i = 0; i < 20; i++) {
      if ((await jobs.get(id)).status === 'succeeded') return id;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('Synthetic search did not complete.');
  }
  const get = (id: string) => fetch(`${base}/${id}`);
  const shortlist = (id: string, headers?: HeadersInit) =>
    fetch(`${base}/${id}/shortlist.csv`, { headers });
  const review = (id: string, candidateId: string, body: unknown) =>
    fetch(`${base}/${id}/reviews/${candidateId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return {
    runs,
    base,
    start,
    get,
    review,
    shortlist,
    async close() {
      await jobs.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
test('decisions are bound to a successful run and exact available candidate imagery', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const id = await f.start();
  const other = await f.start();
  const body = { imageryDigest, decision: 'confirmed' };
  const endpoint = (value: unknown) => f.review(id, candidate.id, value);
  assert.deepEqual((await (await f.get(id)).json()).reviews, {});
  assert.equal((await endpoint({ ...body, imageryDigest: 'b'.repeat(64) })).status, 409);
  assert.equal((await f.review(id, 'missing', body)).status, 404);
  assert.equal((await f.review(id, 'no-crop', body)).status, 404);
  assert.equal((await f.review(randomUUID(), candidate.id, body)).status, 404);
  for (let retry = 0; retry < 2; retry++) {
    const response = await endpoint(body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { candidateId: candidate.id, ...body });
  }
  assert.deepEqual((await (await f.get(id)).json()).reviews, { [candidate.id]: 'confirmed' });
  assert.deepEqual((await (await f.get(other)).json()).reviews, {});
  assert.equal((await endpoint({ ...body, decision: 'dismissed' })).status, 200);
  assert.deepEqual((await (await f.get(id)).json()).reviews, { [candidate.id]: 'dismissed' });
  for (let retry = 0; retry < 2; retry++)
    assert.equal((await endpoint({ ...body, decision: null })).status, 200);
  assert.deepEqual((await (await f.get(id)).json()).reviews, {});
  assert.equal((await endpoint(body)).status, 200);

  f.runs.set(id, {
    status: 'succeeded',
    outcome: {
      kind: 'module-report',
      report: {
        output: {
          ...result,
          candidates: [{ ...candidate, address: '456 Fixture Street' }, result.candidates[1]],
        },
      },
    },
  });
  assert.deepEqual((await (await f.get(id)).json()).reviews, {});
  assert.equal((await endpoint(body)).status, 404);
  f.runs.set(id, { status: 'failed' });
  assert.equal((await endpoint(body)).status, 409);
  assert.deepEqual((await (await f.get(id)).json()).reviews, {});
});

test('rejects malformed review bodies, oversize requests and invalid identifiers', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const id = await f.start();
  for (const body of [
    null,
    [],
    {},
    { decision: 'confirmed', imageryDigest: 'invalid' },
    { decision: 'approved', imageryDigest },
    { decision: 'confirmed', imageryDigest, runId: id },
    { imageryDigest },
  ]) {
    assert.equal((await f.review(id, candidate.id, body)).status, 400);
  }
  assert.equal(
    (await f.review(id, candidate.id, { imageryDigest, decision: 'x'.repeat(5000) })).status,
    413,
  );
  assert.equal((await f.review(id, '%ZZ', { imageryDigest, decision: 'confirmed' })).status, 400);
  assert.deepEqual((await (await f.get(id)).json()).reviews, {});
});

test('shortlist CSV includes only current confirmations, escapes addresses, and protects spreadsheet cells', async (t) => {
  const csvResult: DiscoveryResult = {
    ...result,
    imageryYear: 2024,
    candidates: [
      { ...candidate, address: '123 Fixture Street, "Unit A"' },
      { ...candidate, id: 'formula', address: '  =1+2' },
      { ...candidate, id: 'dismissed', address: '456 Fixture Street' },
      { ...candidate, id: 'pending', address: '789 Fixture Street' },
      result.candidates[1],
    ],
    detected: 5,
    parcelsChecked: 5,
  };
  const f = await fixture(csvResult);
  t.after(() => f.close());
  const id = await f.start();
  const other = await f.start();
  const header = 'address,estimated_water_surface_sq_ft,imagery_year\r\n';
  const shortlist = () => f.shortlist(id);
  const body = { imageryDigest, decision: 'confirmed' };
  assert.equal(await (await shortlist()).text(), header);
  assert.equal((await f.review(id, candidate.id, body)).status, 200);
  assert.equal((await f.review(id, 'formula', body)).status, 200);
  assert.equal((await f.review(id, 'dismissed', { ...body, decision: 'dismissed' })).status, 200);
  assert.equal((await f.review(id, 'no-crop', body)).status, 404);

  const response = await shortlist();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(
    response.headers.get('content-disposition'),
    'attachment; filename="pool-shark-shortlist.csv"',
  );
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const quotedRow = '"123 Fixture Street, ""Unit A""",463,2024\r\n';
  const formulaRow = '"\'  =1+2",463,2024\r\n';
  assert.equal(await response.text(), header + quotedRow + formulaRow);
  assert.equal(await (await f.shortlist(other)).text(), header);
  assert.equal((await f.shortlist(randomUUID())).status, 404);
  assert.equal((await f.shortlist(id, { origin: 'https://example.org' })).status, 403);
  assert.equal((await f.review(id, 'formula', { ...body, decision: null })).status, 200);
  assert.equal(await (await shortlist()).text(), header + quotedRow);

  const snapshot = (output: DiscoveryResult) => ({
    status: 'succeeded',
    outcome: { kind: 'module-report', report: { output } },
  });
  f.runs.set(id, snapshot({ ...csvResult, imageryYear: undefined }));
  assert.equal(
    await (await shortlist()).text(),
    header + '"123 Fixture Street, ""Unit A""",463,\r\n',
  );
  f.runs.set(id, snapshot({ ...csvResult, imageryDigest: 'b'.repeat(64) }));
  assert.equal(await (await shortlist()).text(), header);
  f.runs.set(
    id,
    snapshot({
      ...csvResult,
      candidates: [
        { ...csvResult.candidates[0], address: 'Different address' },
        ...csvResult.candidates.slice(1),
      ],
    }),
  );
  assert.equal(await (await shortlist()).text(), header);
  f.runs.set(id, { status: 'failed' });
  assert.equal((await shortlist()).status, 409);
});

test(
  'a lost admission acknowledgement recovers and releases the slot without a browser poll',
  { timeout: 7000 },
  async (t) => {
    const id = randomUUID();
    const submissions: string[] = [];
    let preparations = 0,
      deliveries = 0;
    let delivered!: () => void;
    const done = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const jobs = new DiscoveryJobs(
      {
        async prepare() {
          preparations++;
          return prepared();
        },
        async submit(_area, requestId) {
          submissions.push(requestId);
          if (submissions.length === 1) throw new Error('lost response');
          return requestId;
        },
        async get() {
          return deliveries
            ? {
                status: 'succeeded',
                outcome: { kind: 'module-report', report: { output: result } },
              }
            : { status: 'queued' };
        },
        async deliver() {
          deliveries++;
          delivered();
        },
      },
      new Map(),
    );
    t.after(() => jobs.close());
    jobs.start({ ...area, requestId: id });
    await done;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submissions, [id, id]);
    assert.equal(deliveries, 1);
    assert.equal(preparations, 1);
    assert.equal((await jobs.get(id)).status, 'succeeded');
    assert.doesNotThrow(() => jobs.start({ ...area, requestId: randomUUID() }));
  },
);

test('paid photo checks coalesce duplicates, bind to the frozen report, and never confirm a lead', async (t) => {
  let calls = 0;
  const f = await fixture(result, async (views) => {
    calls++;
    await new Promise((r) => setImmediate(r));
    return views.length === 1
      ? { action: 'wide', reason: 'Check roof context.' }
      : { action: 'not_pool', reason: 'Centered rectangle lies on a roof.' };
  });
  t.after(() => f.close());
  const id = await f.start();
  const url = f.base + '/' + id + '/vision/' + candidate.id;
  const post = (digest = imageryDigest, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ imageryDigest: digest }),
    });
  assert.equal((await post('b'.repeat(64))).status, 409);
  assert.equal((await post(imageryDigest, { origin: 'https://unrelated.example' })).status, 403);
  assert.equal(
    (
      await fetch(url.replace('127.0.0.1', 'localhost'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageryDigest }),
      })
    ).status,
    403,
  );
  assert.equal(calls, 0);
  const [one, two] = await Promise.all([post(), post()]);
  assert.equal(one.status, 200);
  assert.deepEqual(await one.json(), await two.json());
  assert.equal(calls, 2);
  assert.equal((await post()).status, 200);
  assert.equal(calls, 2);
  const state = await (await f.get(id)).json();
  assert.equal(state.vision[candidate.id].verdict, 'not_pool');
  assert.deepEqual(state.reviews, {});
  assert.equal(
    (await fetch(f.base + '/' + id + '/evidence/' + candidate.id + '/wide')).status,
    200,
  );
  assert.equal(
    (await fetch(f.base + '/' + id + '/evidence/' + candidate.id + '/older')).status,
    404,
  );
  f.runs.set(id, {
    status: 'succeeded',
    outcome: {
      kind: 'module-report',
      report: {
        output: {
          ...result,
          candidates: [{ ...candidate, address: 'Changed' }, result.candidates[1]],
        },
      },
    },
  });
  assert.deepEqual((await (await f.get(id)).json()).vision, {});
  assert.equal((await post()).status, 404);
  assert.equal(
    (await fetch(f.base + '/' + id + '/evidence/' + candidate.id + '/wide')).status,
    404,
  );
});

test('failed provider outcomes remain separate from visual verdicts and are not billed again on retry', async (t) => {
  let calls = 0;
  const f = await fixture(result, async () => {
    calls++;
    throw Error('private diagnostic');
  });
  t.after(() => f.close());
  const id = await f.start();
  const check = () =>
    fetch(f.base + '/' + id + '/vision/' + candidate.id, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageryDigest }),
    });
  assert.equal((await check()).status, 503);
  assert.equal((await check()).status, 503);
  assert.equal(calls, 1);
  const state = await (await f.get(id)).json();
  assert.deepEqual(state.vision, {});
  assert.deepEqual(state.failedVision, [candidate.id]);
});
