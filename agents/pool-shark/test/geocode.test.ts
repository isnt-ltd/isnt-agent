import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { geocodeMiddleware, lookupAddress } from '../server/geocode.ts';

const providerResult = {
  result: {
    addressMatches: [
      { matchedAddress: '100 TEST ST, ORANGE, CA', coordinates: { x: -117.85, y: 33.78 } },
    ],
  },
};

test('address lookup uses the fixed Census endpoint, validates coordinates and preserves all distinct matches', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async (input) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(
      url.origin + url.pathname,
      'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress',
    );
    assert.equal(url.searchParams.get('address'), '100 Test St, Orange, CA');
    assert.equal(url.searchParams.get('benchmark'), 'Public_AR_Current');
    return Response.json({
      result: {
        addressMatches: [
          ...providerResult.result.addressMatches,
          ...providerResult.result.addressMatches,
          { matchedAddress: 'Other match', coordinates: { x: -118, y: 34 } },
        ],
      },
    });
  };
  assert.deepEqual(await lookupAddress('100 Test St, Orange, CA', fetcher), [
    { label: '100 TEST ST, ORANGE, CA', center: { lat: 33.78, lng: -117.85 } },
    { label: 'Other match', center: { lat: 34, lng: -118 } },
  ]);
  await assert.rejects(lookupAddress(' ', fetcher), /complete US street address/);
  assert.equal(calls, 1);
});

test('geocoder distinguishes no result from unavailable or invalid data', async () => {
  assert.deepEqual(
    await lookupAddress('Test address', async () =>
      Response.json({ result: { addressMatches: [] } }),
    ),
    [],
  );
  await assert.rejects(
    lookupAddress('Test address', async () => new Response('', { status: 503 })),
    /unavailable/,
  );
  await assert.rejects(
    lookupAddress('Test address', async () =>
      Response.json({
        result: { addressMatches: [{ matchedAddress: 'Invalid', coordinates: { x: 0, y: 100 } }] },
      }),
    ),
    /unexpected/,
  );
  await assert.rejects(
    lookupAddress('Test address', async () => new Response('x'.repeat(129 * 1024))),
    /too much data/,
  );
});

test('invalid and repeated entries do not consume the distinct-match limit', async () => {
  const valid = providerResult.result.addressMatches[0]!;
  const invalid = { matchedAddress: 'Invalid', coordinates: { x: 0, y: 100 } };
  const matches = await lookupAddress('Test address', async () =>
    Response.json({
      result: {
        addressMatches: [
          ...Array(8).fill(invalid),
          ...Array(8).fill(valid),
          { matchedAddress: 'SECOND VALID', coordinates: { x: -117, y: 33 } },
        ],
      },
    }),
  );
  assert.deepEqual(
    matches.map((match) => match.label),
    ['100 TEST ST, ORANGE, CA', 'SECOND VALID'],
  );
});

test('loopback geocode middleware exposes typed results and refuses malformed or cross-origin requests without calling provider', async (t) => {
  let calls = 0;
  const middleware = geocodeMiddleware(async () => {
    calls++;
    return Response.json(providerResult);
  });
  const server = createServer(
    (req, res) =>
      void middleware(req, res, () => {
        res.writeHead(404).end();
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/geocode`;
  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post('{}')).status, 400);
  assert.equal((await post('invalid')).status, 400);
  assert.equal((await post(JSON.stringify({ address: 'x'.repeat(5000) }))).status, 413);
  // The client intentionally leaves the chunked upload open. A refusal must arrive before EOF.
  const chunkedStatus = await new Promise<number | undefined>((resolve, reject) => {
    const upload = request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (response) => {
        response.resume();
        response.on('end', () => {
          resolve(response.statusCode);
          upload.destroy();
        });
      },
    );
    upload.on('error', reject);
    upload.setTimeout(2000, () => {
      upload.destroy();
      reject(new Error('Oversized upload was not refused before EOF.'));
    });
    upload.write('x'.repeat(4097));
  });
  assert.equal(chunkedStatus, 413);
  assert.equal(
    (
      await post(JSON.stringify({ address: 'Test address' }), {
        Origin: 'https://unrelated.example',
      })
    ).status,
    403,
  );
  assert.equal(calls, 0);
  const result = await post(JSON.stringify({ address: '100 Test St, Orange, CA' }));
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), {
    matches: [{ label: '100 TEST ST, ORANGE, CA', center: { lat: 33.78, lng: -117.85 } }],
  });
  assert.equal(calls, 1);
});
