import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { resolve } from 'node:path';

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
  'base64',
);

test('desktop and mobile campaign selection through the compiled Pool Shark interface', async (t) => {
  const outDir = await mkdtemp(resolve(tmpdir(), 'pool-shark-browser-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  process.env.VITE_POOL_SHARK_STREET_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  process.env.VITE_POOL_SHARK_STREET_ATTRIBUTION = 'OpenStreetMap contributors';
  await build({ configFile: resolve('vite.config.ts'), build: { outDir } });
  await access(resolve(outDir, 'licenses/LICENSE'));
  await access(resolve(outDir, 'licenses/DEPENDENCIES.md'));
  await access(resolve(outDir, 'licenses/InstrumentSans-OFL.txt'));
  await access(resolve(outDir, 'licenses/SpaceGrotesk-OFL.txt'));
  const server = await preview({
    configFile: resolve('vite.config.ts'),
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  t.after(() => server.httpServer.close());
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const desktop = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
  });
  const errors = [];
  let street = 0,
    aerial = 0,
    searches = 0;
  desktop.on('pageerror', (error) => errors.push(error.message));

  const imageryDigest = 'a'.repeat(64);
  let decision = null;
  let missingPhoto = false;
  let refuseReview = true;

  async function routes(page) {
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'tile.openstreetmap.org') {
        street++;
        return route.fulfill({ contentType: 'image/png', body: pixel });
      }
      if (url.hostname === 'basemap.nationalmap.gov') {
        aerial++;
        return route.fulfill({ contentType: 'image/png', body: pixel });
      }
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/discovery')
        return route.fulfill({ status: 202, json: { id: 'job-1', status: 'queued' } });
      if (url.pathname === '/api/discovery/job-1/reviews/a') {
        assert.equal(route.request().method(), 'PUT');
        const body = route.request().postDataJSON();
        assert.equal(body.imageryDigest, imageryDigest);
        if (refuseReview)
          return route.fulfill({ status: 409, json: { error: 'The imagery has changed.' } });
        decision = body.decision;
        return route.fulfill({ json: { candidateId: 'a', imageryDigest, decision } });
      }
      if (url.pathname === '/api/discovery/job-1/evidence/a' && missingPhoto)
        return route.fulfill({ status: 404 });
      if (url.pathname.startsWith('/api/discovery/job-1/evidence/'))
        return route.fulfill({ contentType: 'image/png', body: pixel });
      if (url.pathname === '/api/discovery/no-coverage') {
        return route.fulfill({
          json: {
            id: 'no-coverage',
            status: 'failed',
            area: { center: { lat: 63.9, lng: -152.1 }, radiusMiles: 0.25 },
            coverageCode: 'property_unavailable',
            error:
              'No qualified parcel source for this Alaska neighborhood. Try a different neighborhood.',
          },
        });
      }
      if (url.pathname === '/api/discovery/job-1')
        return route.fulfill({
          json: {
            id: 'job-1',
            area: { center: { lat: 33.78, lng: -117.85 }, radiusMiles: 0.5 },
            status: 'succeeded',
            reviews: decision ? { a: decision } : {},
            result: {
              candidates: [
                ...Array.from({ length: 12 }, (_, i) => ({
                  id: 'p' + i,
                  address: i === 0 ? 'NA TEST LANE' : 200 + i + ' TEST LANE',
                  center: { lat: 33.781 + i * 0.0002, lng: -117.849 },
                  areaSqM: 35,
                  score: 0.75,
                  landUse: 'Residential',
                })),
                {
                  id: 'a',
                  center: { lat: 33.78, lng: -117.85 },
                  address: '100 TEST ST',
                  areaSqM: 32,
                  score: 0.8,
                  landUse: 'Residential',
                },
              ],
              parcelsChecked: 22,
              eligibleParcels: 15,
              catalogItemId: '1'.repeat(32),
              detected: 13,
              truncated: false,
              imagerySource: 'USGS',
              addressSource: 'County',
              imageryDigest,
            },
          },
        });
      if (url.pathname === '/api/geocode') {
        searches++;
        const { address } = route.request().postDataJSON();
        const matches = address.includes('unknown')
          ? []
          : [
              { label: '100 TEST ST, ORANGE, CA', center: { lat: 33.78, lng: -117.85 } },
              { label: '100 TEST ST, RIVERSIDE, CA', center: { lat: 33.98, lng: -117.35 } },
            ];
        return route.fulfill({ json: { matches } });
      }
      return route.continue();
    });
  }
  await routes(desktop);
  await desktop.goto(origin);
  await desktop.getByRole('heading', { name: 'Find pools nearby' }).waitFor();
  assert(street > 0);
  assert.equal(
    await desktop.getByRole('button', { name: 'Save campaign area' }).isEnabled(),
    false,
  );
  await desktop.getByRole('textbox', { name: 'Street address' }).fill('100 Test St, Orange, CA');
  assert.equal(searches, 0);
  await desktop.getByRole('button', { name: 'Search address' }).click();
  await desktop.getByRole('button', { name: '100 TEST ST, ORANGE, CA', exact: true }).click();
  await desktop.getByText('33.78000, -117.85000', { exact: true }).waitFor();
  await desktop.getByRole('slider', { name: 'Search radius' }).fill('0.5');
  await desktop.getByRole('button', { name: 'Search for pools' }).click();
  await desktop.getByRole('heading', { name: '13 potential pools' }).waitFor();
  await desktop.getByText('Sources for this search', { exact: true }).click();
  await desktop.getByText(/15 of 22 parcel records/).waitFor();
  assert.equal(
    await desktop.getByRole('link', { name: 'View parcel data and terms' }).getAttribute('href'),
    'https://www.arcgis.com/home/item.html?id=' + '1'.repeat(32),
  );
  await desktop.getByText('Sources for this search', { exact: true }).click();
  await desktop.getByRole('button', { name: /NA TEST LANE/ }).click();
  await desktop.getByText(/The county record has no street number/).waitFor();
  await desktop.getByRole('button', { name: /100 TEST ST/ }).click();
  await desktop.waitForFunction(() => document.activeElement?.textContent === '100 TEST ST');
  const detail = await desktop.getByRole('region', { name: 'Review property' }).boundingBox();
  assert(detail && detail.y >= 0 && detail.y + detail.height <= 900);
  await desktop.getByText(/USGS.*Estimated water surface/).waitFor();
  await desktop.waitForFunction(
    () => document.querySelector('.candidate-evidence img')?.naturalWidth > 0,
  );
  await desktop.getByRole('button', { name: 'Confirm pool' }).click();
  await desktop.getByRole('alert').filter({ hasText: 'The imagery has changed' }).waitFor();
  assert.equal(decision, null);
  refuseReview = false;
  await desktop.getByRole('button', { name: 'Confirm pool' }).click();
  await desktop.getByText('Added to your shortlist: 100 TEST ST.').waitFor();
  await desktop.getByRole('button', { name: 'Shortlist (1)' }).click();
  await desktop.getByRole('button', { name: /100 TEST ST On shortlist/ }).waitFor();
  assert.equal(await desktop.locator('.pool-pin').count(), 1);
  await desktop.locator('.pool-pin').click();
  await desktop.getByRole('heading', { name: '100 TEST ST' }).waitFor();
  await desktop.getByRole('button', { name: 'To review (12)' }).click();
  assert.equal(
    await desktop.getByRole('list', { name: 'Properties on the map' }).getByRole('button').count(),
    12,
  );
  assert.equal(await desktop.locator('.pool-pin').count(), 12);
  await desktop.getByRole('button', { name: 'All (13)' }).click();
  // Clicking empty map space during review must preserve the report.
  await desktop.locator('.map').click({ position: { x: 60, y: 150 } });
  await desktop.getByRole('heading', { name: '13 potential pools' }).waitFor();
  await desktop.evaluate(() =>
    localStorage.setItem(
      'pool-shark.campaign-draft.v1',
      JSON.stringify({
        version: 1,
        name: 'Different neighborhood',
        center: { lat: 33.76, lng: -117.83 },
        centerLabel: 'Different area',
        radiusMiles: 0.25,
        savedAt: new Date().toISOString(),
      }),
    ),
  );
  assert.equal(new URL(desktop.url()).searchParams.get('search'), 'job-1');
  await desktop.evaluate(() => sessionStorage.removeItem('pool-shark.discovery'));
  await desktop.reload();
  await desktop.getByRole('heading', { name: '13 potential pools' }).waitFor();
  await desktop.getByRole('button', { name: 'Shortlist (1)' }).click();
  const downloadLink = desktop.getByRole('link', { name: 'Download shortlist (CSV)' });
  assert.equal(await downloadLink.getAttribute('href'), '/api/discovery/job-1/shortlist.csv');
  missingPhoto = true;
  await desktop.getByRole('button', { name: /100 TEST ST On shortlist/ }).click();
  await desktop.getByRole('alert').filter({ hasText: 'aerial photo' }).waitFor();
  assert.equal(await desktop.getByRole('button', { name: 'Rule out' }).isEnabled(), false);
  missingPhoto = false;
  await desktop.reload();
  await desktop.getByRole('button', { name: /100 TEST ST On shortlist/ }).click();
  await desktop.getByRole('button', { name: 'Rule out' }).click();
  await desktop.getByRole('button', { name: 'Ruled out (1)' }).waitFor();
  await desktop.getByRole('button', { name: 'Undo decision' }).click();
  await desktop.getByRole('button', { name: 'To review (13)' }).waitFor();
  assert.equal(decision, null);
  await desktop.getByRole('button', { name: 'Edit search area' }).click();
  await desktop.getByText('Restored search area', { exact: true }).waitFor();
  await desktop.getByRole('button', { name: 'Back to results' }).click();
  await desktop.getByRole('heading', { name: '13 potential pools' }).waitFor();
  await desktop.getByRole('button', { name: 'Edit search area' }).click();
  assert.equal(await desktop.getByRole('slider', { name: 'Search radius' }).inputValue(), '0.5');
  await desktop.getByText('33.78000, -117.85000', { exact: true }).waitFor();
  await desktop.getByRole('slider', { name: 'Search radius' }).fill('1.25');
  await desktop.getByText('About 4.91 square miles').waitFor();
  await desktop.getByRole('button', { name: 'Aerial', exact: true }).click();
  assert.equal(
    await desktop.getByRole('button', { name: 'Aerial', exact: true }).getAttribute('aria-pressed'),
    'true',
  );
  await desktop.waitForFunction(() =>
    [...document.querySelectorAll('.leaflet-tile')].some((el) =>
      el.getAttribute('src')?.includes('USGSImageryOnly'),
    ),
  );
  assert(aerial > 0);
  await desktop.getByRole('textbox', { name: 'Campaign name' }).fill('Orange route');
  await desktop.getByRole('button', { name: 'Save campaign area' }).click();
  await desktop.getByText('Campaign area saved on this device.', { exact: true }).waitFor();
  await desktop.reload();
  await desktop.getByText('Saved campaign area loaded.').waitFor();
  assert.equal(
    await desktop.getByRole('textbox', { name: 'Campaign name' }).inputValue(),
    'Orange route',
  );
  assert.equal(await desktop.getByRole('slider', { name: 'Search radius' }).inputValue(), '1.25');
  await desktop.getByRole('textbox', { name: 'Street address' }).fill('unknown address');
  await desktop.getByRole('button', { name: 'Search address' }).click();
  await desktop.getByText(/No matching address found/).waitFor();
  await desktop.goto(origin + '/?search=no-coverage');
  await desktop.getByRole('alert').filter({ hasText: 'No qualified parcel source' }).waitFor();
  assert.equal(await desktop.getByRole('heading', { name: '0 potential pools' }).count(), 0);
  assert.deepEqual(errors, []);

  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  });
  await routes(mobile);
  await mobile.goto(origin);
  await mobile.getByRole('button', { name: 'Use map center' }).click();
  await mobile.getByText('Map center', { exact: true }).waitFor();
  await mobile.getByRole('textbox', { name: 'Campaign name' }).fill('Mobile route');
  await mobile.getByRole('button', { name: 'Save campaign area' }).click();
  await mobile.getByText('Campaign area saved on this device.', { exact: true }).waitFor();
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const map = await mobile.getByRole('region', { name: 'Campaign map' }).boundingBox();
  const heading = await mobile.getByRole('heading', { name: 'Find pools nearby' }).boundingBox();
  assert(map && heading && map.y < heading.y);
  await mobile.getByRole('button', { name: 'Search for pools' }).click();
  await mobile.getByRole('button', { name: /100 TEST ST/ }).click();
  await mobile.getByRole('button', { name: 'Confirm pool' }).click();
  await mobile.getByRole('button', { name: 'Shortlist (1)' }).click();
  await mobile.getByRole('button', { name: /100 TEST ST On shortlist/ }).waitFor();
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('a failed vector map style offers the aerial view', async (t) => {
  const outDir = await mkdtemp(resolve(tmpdir(), 'pool-shark-vector-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await build({
    configFile: resolve('vite.config.ts'),
    define: {
      'import.meta.env.VITE_POOL_SHARK_STREET_TILES': 'undefined',
      'import.meta.env.VITE_POOL_SHARK_STREET_STYLE': JSON.stringify(
        'https://map.invalid/style.json',
      ),
    },
    build: { outDir },
  });
  const server = await preview({
    configFile: resolve('vite.config.ts'),
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  t.after(() => server.close());
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.hostname === 'basemap.nationalmap.gov')
      return route.fulfill({ contentType: 'image/png', body: pixel });
    return route.abort();
  });
  await page.goto(origin);
  const message = page.getByText('The map could not load. Try the aerial view.');
  await message.waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Aerial', exact: true }).click();
  await message.waitFor({ state: 'hidden' });
});

test('market zoom, photo evidence, and reviewed local estimate drafts', async (t) => {
  const outDir = await mkdtemp(resolve(tmpdir(), 'pool-shark-journey-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await build({ configFile: resolve('vite.config.ts'), build: { outDir } });
  const server = await preview({
    configFile: resolve('vite.config.ts'),
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  t.after(() => server.httpServer.close());
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const digest = 'a'.repeat(64);
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const page = await browser.newPage({
      viewport,
      serviceWorkers: 'block',
      acceptDownloads: true,
    });
    const requests = [];
    const errors = [];
    const aerialZooms = new Set();
    let decision = null;
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) {
        if (url.hostname === 'basemap.nationalmap.gov') {
          const z = Number(url.pathname.match(/\/tile\/(\d+)\//)?.[1]);
          aerialZooms.add(z);
          if (z > 16) return route.fulfill({ status: 404 });
          return route.fulfill({ contentType: 'image/png', body: pixel });
        }
        if (url.hostname === 'tile.openstreetmap.org')
          return route.fulfill({ contentType: 'image/png', body: pixel });
        return route.abort();
      }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      requests.push({
        path: url.pathname,
        method: request.method(),
        body: request.postData() ? request.postDataJSON() : null,
      });
      if (url.pathname === '/api/discovery')
        return route.fulfill({ status: 202, json: { id: 'job-vision', status: 'queued' } });
      if (url.pathname === '/api/discovery/job-vision')
        return route.fulfill({
          json: {
            id: 'job-vision',
            status: 'succeeded',
            visionEnabled: true,
            yardEnabled: true,
            pricingState: 'CA',
            area: { center: { lat: 33.78, lng: -117.85 }, radiusMiles: 0.25 },
            reviews: decision ? { a: decision } : {},
            result: {
              candidates: [
                {
                  id: 'a',
                  address: '100 TEST ST',
                  center: { lat: 33.78, lng: -117.85 },
                  areaSqM: 32,
                  score: 0.8,
                  landUse: 'Residential',
                },
              ],
              parcelsChecked: 1,
              detected: 1,
              truncated: false,
              imagerySource: 'USGS',
              addressSource: 'County',
              imageryDigest: digest,
            },
          },
        });
      if (url.pathname === '/api/discovery/job-vision/vision/a')
        return route.fulfill({
          json: {
            verdict: 'pool',
            reason: 'Blue water is visible.',
            steps: [
              { action: 'wide', reason: 'Check the surrounding yard.' },
              { action: 'pool', reason: 'Blue water is visible.' },
            ],
            calls: 2,
            views: ['wide'],
          },
        });
      if (url.pathname === '/api/discovery/job-vision/reviews/a') {
        decision = request.postDataJSON().decision;
        return route.fulfill({ json: { candidateId: 'a', imageryDigest: digest, decision } });
      }
      if (url.pathname.startsWith('/api/discovery/job-vision/evidence/'))
        return route.fulfill({ contentType: 'image/png', body: pixel });
      if (url.pathname === '/api/discovery/job-vision/yard')
        return route.fulfill({
          json: {
            address: '200 TEST ST',
            center: { lat: 33.78, lng: -117.85 },
            imageryDigest: digest,
            year: 2024,
            metersPerPixel: 0.5,
            size: 96,
            mask: Buffer.alloc(1152, 255).toString('base64'),
            photo: 'data:image/png;base64,' + pixel.toString('base64'),
          },
        });
      return route.fulfill({ status: 500, json: { error: 'Unexpected local API request' } });
    });
    if (viewport.width > 500) {
      // Keep the saved search pending across zoom events; no new admission should replace it.
      const restored = '00000000-0000-4000-a000-000000000012';
      let releaseRestore;
      const gate = new Promise((resolve) => {
        releaseRestore = resolve;
      });
      await page.route('**/api/discovery/' + restored, async (route) => {
        await gate;
        await route.fulfill({ status: 404, json: { error: 'Unavailable saved search' } });
      });
      try {
        await page.goto(origin + '/?search=' + restored);
        for (let i = 0; i < 13; i++) {
          await page.getByRole('button', { name: 'Zoom in' }).click();
          await page.waitForTimeout(300);
        }
        await page.waitForTimeout(800);
        assert.equal(requests.length, 0);
      } finally {
        releaseRestore();
      }
      await page.getByText('Unavailable saved search').waitFor();
    }
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Choose a market' }).waitFor();
    if (viewport.width > 500) {
      await page.getByRole('checkbox', { name: /Search ¼ mile/ }).uncheck();
      for (let i = 0; i < 12; i++) {
        await page.getByRole('button', { name: 'Zoom in' }).click();
        await page.waitForTimeout(300);
      }
      await page.waitForTimeout(800); // The automatic scan debounces map movement for 650 ms.
      assert.equal(requests.length, 0);
      await page.reload();
    }
    if (viewport.width > 500) {
      await page.getByText('Find a county by name').click();
      await page.getByRole('searchbox', { name: 'County and state' }).fill('Orange County, CA');
      await page.getByRole('button', { name: 'Orange County, CA', exact: true }).click();
      await page.getByRole('heading', { name: /Orange County, CA/ }).waitFor();
      assert.equal(requests.length, 0);
      const auto = page.getByRole('checkbox', { name: /Search ¼ mile/ });
      assert.equal(await auto.isChecked(), true);
      const zoomIn = page.getByRole('button', { name: 'Zoom in' });
      for (let i = 0; i < 5; i++) {
        await zoomIn.click();
        await page.waitForTimeout(300); // Leaflet ignores subsequent zoom clicks during its animation.
      }
      assert.equal(requests.length, 0);
      await zoomIn.click();
    } else {
      // Direct navigation from the national view works without picking a county first.
      assert.equal(requests.length, 0);
      for (let i = 0; i < 15; i++) {
        await page.getByRole('button', { name: 'Zoom in' }).click();
        await page.waitForTimeout(300);
      }
    }
    await page.getByRole('heading', { name: '1 potential pool' }).waitFor();
    const searches = requests.filter((r) => r.path === '/api/discovery');
    assert.equal(searches.length, 1);
    assert.equal(searches[0].body.radiusMiles, 0.25);
    await page.getByRole('button', { name: 'Check 1 photos with vision' }).click();
    await page.getByText('1 of 1 checked', { exact: false }).waitFor();
    assert.deepEqual(requests.find((r) => r.path.endsWith('/vision/a')).body, {
      imageryDigest: digest,
    });
    await page.getByRole('button', { name: /100 TEST ST/ }).click();
    await page.getByText('Looks like a pool', { exact: true }).first().waitFor();
    await page.getByText('Wider aerial view').click();
    await page
      .getByRole('img', { name: 'Requested wider photo of the same centered feature' })
      .waitFor();
    await page.getByRole('button', { name: 'Confirm pool' }).click();
    await page.getByText('Added to your shortlist: 100 TEST ST.').waitFor();
    const cleaning = page.getByRole('region', { name: 'Cleaning estimate draft' });
    await cleaning.getByText('Some quantities or rates are missing.', { exact: false }).waitFor();
    assert.equal(
      await cleaning.getByRole('button', { name: 'Download printable draft' }).isDisabled(),
      true,
    );
    await cleaning.getByRole('checkbox', { name: /I reviewed/ }).check();
    const [cleanDownload] = await Promise.all([
      page.waitForEvent('download'),
      cleaning.getByRole('button', { name: 'Download printable draft' }).click(),
    ]);
    assert.equal(cleanDownload.suggestedFilename(), 'pool-shark-cleaning-estimate.html');
    const cleanHtml = await (await cleanDownload.createReadStream()).toArray();
    const cleanText = Buffer.concat(cleanHtml).toString();
    assert.match(cleanText, /unpriced/i);
    assert.doesNotMatch(cleanText, /\$0\.00/);
    await cleaning.getByText('West rate card').click();
    await cleaning.getByRole('textbox', { name: 'Cleaning per visit ($)' }).fill('125');
    await cleaning.getByRole('button', { name: 'Save regional rates' }).click();
    await cleaning
      .getByRole('button', { name: 'Apply saved regional rates to this draft' })
      .click();
    assert.equal(
      await cleaning.getByRole('button', { name: 'Download printable draft' }).isDisabled(),
      true,
    );
    assert.match(await cleaning.innerText(), /\$125\.00/);
    await page.getByRole('button', { name: 'Select a yard on the map' }).click();
    await page.getByText('Showing a wider aerial tile at this zoom.', { exact: false }).waitFor();
    await page.locator('img.leaflet-tile-loaded[src*="/tile/16/"]').first().waitFor();
    assert.ok([...aerialZooms].some((z) => z > 16));
    await page.getByRole('button', { name: 'Use yard at map center' }).click();
    const installation = page.getByRole('region', { name: 'Installation estimate draft' });
    await installation
      .getByRole('img', { name: 'Scaled pool footprint inside usable parcel imagery' })
      .waitFor();
    assert.equal(
      await installation.getByRole('button', { name: 'Download printable draft' }).isDisabled(),
      true,
    );
    await installation.getByRole('checkbox', { name: /I reviewed/ }).check();
    const [installDownload] = await Promise.all([
      page.waitForEvent('download'),
      installation.getByRole('button', { name: 'Download printable draft' }).click(),
    ]);
    assert.equal(installDownload.suggestedFilename(), 'pool-shark-installation-estimate.html');
    assert.match(
      Buffer.concat(await (await installDownload.createReadStream()).toArray()).toString(),
      /unpriced/i,
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    await page.close();
  }
});
