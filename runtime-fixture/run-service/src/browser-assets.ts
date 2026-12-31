import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

// Opt-in, same-origin host for the compiled shared-run entry. Load only files
// linked by its HTML and the linked stylesheets, once at startup.
// Requests never become filesystem paths. Only accept Vite's flat asset URLs.
const styleAsset =
  /(?<![\w-])url\(\s{0,16}(["']?)(\/assets\/[A-Za-z0-9][A-Za-z0-9_.-]{0,230}\.(?:woff2|svg))\1\s{0,16}\)/g;
export async function loadBrowserAssets(directory: string) {
  const root = await realpath(directory);
  async function read(path: string) {
    const file = await realpath(join(root, path));
    if (!file.startsWith(root + sep)) throw new Error('invalid_browser_asset');
    return readFile(file);
  }
  const entry = '/shared-run.html';
  const html = await read(entry);
  const files = new Map([[entry, { type: 'text/html; charset=utf-8', body: html }]]);
  for (const [, path] of html
    .toString('utf8')
    .matchAll(/(?:src|href)="(\/assets\/[A-Za-z0-9_.-]+\.(?:css|js))"/g)) {
    if (!path || files.has(path)) continue;
    const body = await read(path);
    files.set(path, { type: path.endsWith('.js') ? 'text/javascript' : 'text/css', body });
    if (!path.endsWith('.css')) continue;
    for (const [, , asset] of body.toString('utf8').matchAll(styleAsset)) {
      if (!asset || files.has(asset)) continue;
      files.set(asset, {
        type: asset.endsWith('.woff2') ? 'font/woff2' : 'image/svg+xml',
        body: await read(asset),
      });
    }
  }
  if (![...files.keys()].some((name) => name.endsWith('.js')))
    throw new Error('built_shared_run_entry_required');
  return (url: URL, response: ServerResponse) => {
    if (
      url.pathname === '/' ||
      (url.pathname === entry && url.searchParams.get('mode') !== 'scoped')
    ) {
      response.writeHead(302, { location: entry + '?mode=scoped', 'cache-control': 'no-store' });
      response.end();
      return true;
    }
    const file = files.get(url.pathname);
    if (!file) return false;
    response.writeHead(200, {
      'content-type': file.type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    response.end(file.body);
    return true;
  };
}
