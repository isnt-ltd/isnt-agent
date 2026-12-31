import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyConsumer } from './consumer.mjs';
import { packRelease } from './pack.mjs';

const run = promisify(execFile);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

// Serve all framework packages from the verified tarballs. An empty cache and a fresh home directory prevent
// a globally installed initializer or saved npm configuration from masking a broken release.
async function registry(t, dir, packages) {
  const routes = new Map();
  const server = createServer((req, res) => {
    const body = routes.get(decodeURIComponent(req.url));
    if (req.method !== 'GET' || !body) return res.writeHead(404).end();
    res.setHeader(
      'Content-Type',
      Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
    );
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  for (const { name, version, filename, integrity } of packages) {
    const path = join(dir, filename);
    const manifest = JSON.parse((await run('tar', ['-xOf', path, 'package/package.json'])).stdout);
    assert.equal(manifest.publishConfig.access, 'public');
    assert.equal(manifest.license, 'MIT');
    assert.equal(manifest.repository.url, 'git+https://github.com/isnt-ltd/isnt-agent.git');
    assert.match(manifest.repository.directory, /^(distribution|packages|apps)\/[a-z-]+$/);
    assert.equal(manifest.scripts, undefined);
    if (['@isntltd/agent', '@isntltd/create-agent'].includes(name))
      assert.equal(manifest.dependencies, undefined);
    routes.set('/' + filename, await readFile(path));
    routes.set(
      '/' + name,
      JSON.stringify({
        name,
        'dist-tags': { latest: version },
        versions: { [version]: { ...manifest, dist: { tarball: base + filename, integrity } } },
      }),
    );
  }
  return base;
}

test('npm create installs the matching SDK and runs an independent TypeScript project', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'isnt-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'packages');
  const packages = await packRelease(dir);
  const sdk = packages[0],
    cli = packages.at(-1);
  assert.equal(cli.name, '@isntltd/create-agent');
  assert.equal(cli.version, sdk.version);
  await assert.rejects(packRelease(dir), { code: 'EEXIST' });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    npm_config_userconfig: join(root, 'empty.npmrc'),
    npm_config_globalconfig: join(root, 'empty-global.npmrc'),
    npm_config_cache: join(root, 'cache'),
    npm_config_registry: await registry(t, dir, packages),
    npm_config_fetch_retries: '0',
    npm_config_yes: 'true',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    npm_config_update_notifier: 'false',
  };
  const app = join(root, 'stock-demo');
  const npm = (args, cwd = app) => run('npm', args, { cwd, env, timeout: 30000 });
  await npm(['create', '@isntltd/agent@latest', 'stock-demo'], root);
  assert.deepEqual((await readdir(app)).sort(), [
    '.gitignore',
    'README.md',
    'agent.test.ts',
    'agent.ts',
    'explain.ts',
    'main.ts',
    'package.json',
  ]);
  const manifest = await json(join(app, 'package.json'));
  assert.equal(manifest.private, true);
  assert.equal(manifest.name, 'stock-demo');
  assert.deepEqual(manifest.dependencies, { '@isntltd/agent': sdk.version });
  await npm(['install', '--ignore-scripts']);
  const lock = await json(join(app, 'package-lock.json'));
  assert.equal(lock.packages['node_modules/@isntltd/agent'].integrity, sdk.integrity);
  await npm(['ci', '--offline', '--ignore-scripts']);
  await npm(['test', '--offline']);
  assert.match((await npm(['start', '--offline'])).stdout, /Using stock-rule-v1\s+Order 8 boxes\./);

  const requests = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: JSON.parse(body) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const text of ['Eight ', 'more.', '']) {
      const choice = { index: 0, delta: { content: text }, finish_reason: text ? null : 'stop' };
      res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const explanation = await npm([
    'start',
    '--offline',
    '--',
    '--explain',
    'test-model',
    String(model.address().port),
  ]);
  assert.match(explanation.stdout, /Order 8 boxes\.\s+Eight more\./);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.stream, true);
  assert.equal(requests[0].body.model, 'test-model');
  assert.match(requests[0].body.messages[0].content, /on hand 12\. Order 8 boxes\./);
  await assert.rejects(
    npm(['start', '--offline', '--', '--explain', 'test-model', '3333@elsewhere']),
    { stderr: /Usage:/ },
  );

  const typeRoots = dirname(
    dirname(fileURLToPath(import.meta.resolve('@types/node/package.json'))),
  );
  await run(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('typescript/lib/tsc.js')),
      '--noEmit',
      '--strict',
      '--target',
      'esnext',
      '--module',
      'NodeNext',
      '--typeRoots',
      typeRoots,
      '--types',
      'node',
      '--allowImportingTsExtensions',
      'agent.ts',
      'explain.ts',
      'main.ts',
      'agent.test.ts',
    ],
    { cwd: app, env },
  );

  await npm(['install', '--no-save', '--ignore-scripts', join(dir, cli.filename)], root);
  const bin = join(root, 'node_modules/@isntltd/create-agent/bin/create-agent.mjs');
  const invoke = (...args) => run(process.execPath, [bin, ...args], { cwd: root, env });
  assert.equal((await invoke('--version')).stdout.trim(), sdk.version);
  assert.match((await invoke('--help')).stdout, /npm create @isntltd\/agent@latest/);
  await writeFile(join(root, 'taken'), 'preserve');
  await symlink(app, join(root, 'linked'));
  for (const args of [
    [],
    ['..'],
    ['../escape'],
    ['/tmp/escape'],
    ['--force'],
    ['bad-template', '--template', 'unknown'],
    ['a', 'b'],
    ['node_modules'],
  ]) {
    await assert.rejects(invoke(...args), { stderr: /Usage:/ });
  }
  for (const target of ['stock-demo', 'taken', 'linked']) {
    await assert.rejects(invoke(target), { stderr: /already exists/ });
  }
  assert.equal(await readFile(join(root, 'taken'), 'utf8'), 'preserve');
  assert.deepEqual(await json(join(app, 'package.json')), manifest);

  // Real npm create resolves the new initializer locally. Third-party packages come from npm.
  await npm(['create', '@isntltd/agent@latest', 'full-demo', '--', '--template', 'full'], root);
  await writeFile(env.npm_config_userconfig, '@isntltd:registry=' + env.npm_config_registry + '\n');
  await verifyConsumer(
    join(root, 'full-demo'),
    { ...env, npm_config_registry: 'https://registry.npmjs.org/' },
    packages,
  );
});
