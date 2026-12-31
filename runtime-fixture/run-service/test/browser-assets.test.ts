import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRunApi } from '../src/api';
import { loadBrowserAssets } from '../src/browser-assets';
import { createBearerAuth } from '../src/auth';
import type { RunService } from '../src/service';
import { createHash, randomBytes } from 'node:crypto';

test('the scoped browser host serves only the built entry and linked assets and authenticates the session', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'scoped-web-assets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dist = join(directory, 'web');
  await mkdir(join(dist, 'assets'), { recursive: true });
  const html =
    '<link rel="stylesheet" href="/assets/shared.css"><script type="module" src="/assets/shared.js"></script>';
  await writeFile(join(dist, 'shared-run.html'), html);
  await writeFile(join(dist, 'assets/shared.js'), 'export {}');
  await writeFile(join(dist, 'assets/unlinked.js'), 'unlinked');
  await writeFile(
    join(dist, 'assets/shared.css'),
    `
    @font-face{src:url("/assets/title-Ba_64.woff2")}
    @font-face{src:url( '/assets/body-2.woff2' )}
    .mark{background:url(/assets/mark.svg)}
    .ignore{background:url(https://external.invalid/assets/remote.svg)}
    .invalid{background:url(/assets/../outside.svg)}
    .other{background:url(/assets/other.png)}
  `,
  );
  for (const file of [
    'title-Ba_64.woff2',
    'body-2.woff2',
    'mark.svg',
    'other.png',
    'hidden.woff2',
    'hidden.svg',
  ])
    await writeFile(join(dist, 'assets', file), file);
  await writeFile(join(dist, 'assets/unlinked.css'), 'body{background:url(/assets/hidden.svg)}');
  const browserAssets = await loadBrowserAssets(dist);
  await rm(join(dist, 'assets/mark.svg')); // The request is served from the startup snapshot.
  const principal = { tenantId: 'tenant-a', actorId: 'reader', role: 'reviewer' };
  const token = randomBytes(32).toString('base64url'),
    expiresAt = Date.now() + 60_000;
  const auth = createBearerAuth(
    JSON.stringify([
      { ...principal, expiresAt, tokenSha256: createHash('sha256').update(token).digest('hex') },
    ]),
  );
  assert.throws(
    () => createRunApi({ store: { profile: 'fixture' } } as RunService, { browserAssets }),
    /scoped_browser_requires_auth/,
  );
  const server = createRunApi(
    { store: { profile: 'scoped', requireActiveRole: async () => {} } } as unknown as RunService,
    { auth, browserAssets },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const request = (path: string, headers?: Record<string, string>) =>
    fetch(origin + path, { headers: headers ?? {}, redirect: 'manual' });
  assert.equal((await request('/')).headers.get('location'), '/shared-run.html?mode=scoped');
  const page = await request('/shared-run.html?mode=scoped');
  assert.equal(await page.text(), html);
  assert.equal(
    page.headers.get('content-security-policy'),
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  for (const file of ['title-Ba_64.woff2', 'body-2.woff2', 'mark.svg']) {
    const response = await request('/assets/' + file);
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('content-type'),
      file.endsWith('.svg') ? 'image/svg+xml' : 'font/woff2',
    );
    assert.equal(await response.text(), file);
  }
  assert.equal((await request('/assets/shared.js')).status, 200);
  assert.equal((await request('/v1/session')).status, 401);
  const headers = { authorization: 'Bearer ' + token };
  assert.deepEqual(await (await request('/v1/session', headers)).json(), {
    version: 1,
    principal,
    expiresAt,
    deliveryRuntime: 'temporal',
  });
  assert.equal((await request('/assets/unlinked.js', headers)).status, 404);
  assert.equal(
    (await request('/v1/session', { ...headers, 'x-fixture-identity': 'runner-a' })).status,
    403,
  );
  assert.equal(
    (await request('/v1/session', { ...headers, origin: 'http://localhost:9999' })).status,
    403,
  );

  for (const file of [
    'other.png',
    'hidden.woff2',
    'hidden.svg',
    'unlinked.css',
    'remote.svg',
    '%2e%2e%2foutside.svg',
  ])
    assert.equal((await request('/assets/' + file, headers)).status, 404);
  await writeFile(join(directory, 'outside.svg'), 'outside');
  await symlink(join(directory, 'outside.svg'), join(dist, 'assets/mark.svg'));
  await assert.rejects(loadBrowserAssets(dist), /invalid_browser_asset/);

  await writeFile(join(directory, 'outside.js'), 'outside');
  await symlink(join(directory, 'outside.js'), join(dist, 'assets/escape.js'));
  await writeFile(join(dist, 'shared-run.html'), '<script src="/assets/escape.js"></script>');
  await assert.rejects(loadBrowserAssets(dist), /invalid_browser_asset/);
});
