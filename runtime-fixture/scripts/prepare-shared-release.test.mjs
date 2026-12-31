import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { prepareSharedRelease, verifySharedRelease } from './prepare-shared-release.mjs';

const runtimeSource = fileURLToPath(new URL('../', import.meta.url));
const compiled = [
  'src/worker.js',
  'src/scoped-workflows.js',
  'run-service/src/main.js',
  'run-service/src/dispatcher-main.js',
  'run-service/src/browser-assets.js',
];
const fixed = [
  'LICENSE',
  'package.json',
  'package-lock.json',
  'observability/hook.mjs',
  'observability/projection.mjs',
  'scripts/verify-shared-release.mjs',
  'scripts/prepare-shared-release.mjs',
];
const source = {
  revision: '1'.repeat(40),
  tree: '2'.repeat(40),
  workspaceLockSha256: '3'.repeat(64),
};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'isnt-package-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeRoot = join(root, 'source'),
    sharedDist = join(root, 'compiled'),
    web = join(root, 'built-web'),
    out = join(root, 'candidate');
  async function write(path, value) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  }
  for (const name of fixed) {
    const dest = join(runtimeRoot, name);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(runtimeSource, name), dest);
  }
  for (const name of compiled) {
    await write(join(runtimeRoot, name.replace(/\.js$/, '.ts')), 'export {};\n');
    await write(join(sharedDist, name), '// synthetic compiled module\n');
    await write(join(sharedDist, name + '.map'), '{}\n');
  }
  for (const name of ['index.html', 'operator.html', 'public-summary.html', 'shared-run.html'])
    await write(join(web, name), '<script src="/assets/test-D9e7Y123.js"></script>');
  for (const name of ['LICENSE', 'FONT-LICENSES.txt', 'DEPENDENCIES.md'])
    await write(join(web, name), 'test notices');
  await write(join(web, 'assets/test-D9e7Y123.js'), '// synthetic browser asset\n');
  return { root, runtimeRoot, sharedDist, web, out, source, write };
}

test('stages a self-contained exact layout with an offline production-lock CycloneDX SBOM and verifies it after extraction', async (t) => {
  const f = await fixture(t);
  const result = await prepareSharedRelease(f);
  assert.equal(result.revision, source.revision);
  assert.equal(result.tree, source.tree);
  assert.match(result.manifestSha256, /^[a-f0-9]{64}$/);
  const manifest = JSON.parse(await readFile(join(f.out, 'artifact-manifest.json'), 'utf8'));
  assert.equal(manifest.runtimeDependencies.method, 'npm-lock-only-omit-dev');
  assert.equal(manifest.runtimeDependencies.format, 'CycloneDX');
  const sbom = JSON.parse(await readFile(join(f.out, 'runtime-production.sbom.json'), 'utf8'));
  assert(sbom.components.some((component) => component.name === '@temporalio/worker'));
  assert(!sbom.components.some((component) => component.name === 'typescript'));
  assert.equal(result.files, manifest.files.length);
  assert.equal(
    manifest.files.find((file) => file.path === 'package-lock.json').sha256,
    createHash('sha256')
      .update(await readFile(join(f.out, 'package-lock.json')))
      .digest('hex'),
  );
  for (const name of [
    'shared-dist/src/worker.js',
    'web/shared-run.html',
    'LICENSE',
    'web/LICENSE',
    'web/FONT-LICENSES.txt',
    'web/DEPENDENCIES.md',
    'runtime-production.sbom.json',
    'scripts/verify-shared-release.mjs',
  ])
    assert(manifest.files.some((file) => file.path === name));
  assert(!manifest.files.some((file) => file.path.includes('node_modules')));
  assert.deepEqual(await verifySharedRelease(f.out), result);
  const copied = JSON.parse(
    execFileSync(
      process.execPath,
      [join(f.out, 'scripts/prepare-shared-release.mjs'), '--verify', '.'],
      { cwd: f.out, encoding: 'utf8' },
    ),
  );
  assert.deepEqual(copied, result);
  await assert.rejects(prepareSharedRelease(f), { code: 'EEXIST' });
  assert.deepEqual(await verifySharedRelease(f.out), result);
});

test('identical locked inputs produce identical SBOM and package manifest across staging directories', async (t) => {
  const f = await fixture(t);
  const second = join(f.root, 'second-candidate');
  const firstResult = await prepareSharedRelease(f);
  const secondResult = await prepareSharedRelease({ ...f, out: second });
  const names = ['runtime-production.sbom.json', 'artifact-manifest.json'];
  for (const name of names)
    assert.deepEqual(await readFile(join(f.out, name)), await readFile(join(second, name)), name);
  assert.deepEqual(firstResult, secondResult);
  const bom = JSON.parse(await readFile(join(f.out, names[0]), 'utf8'));
  const pkg = JSON.parse(await readFile(join(f.out, 'package.json'), 'utf8'));
  assert.equal(bom.metadata.component.name, pkg.name);
  assert.equal(bom.serialNumber, undefined);
  assert.equal(bom.metadata.timestamp, undefined);
  const worker = bom.components.find((component) => component.name === '@temporalio/worker');
  assert(worker);
  const rootDependency = bom.dependencies.find(
    (dependency) => dependency.ref === bom.metadata.component['bom-ref'],
  );
  assert(rootDependency?.dependsOn.includes(worker['bom-ref']));
});

test('missing, changed and unlisted files fail the exact manifest verifier', async (t) => {
  const f = await fixture(t);
  await prepareSharedRelease(f);
  const worker = join(f.out, 'shared-dist/src/worker.js');
  const original = await readFile(worker);
  await writeFile(worker, 'drift');
  await assert.rejects(verifySharedRelease(f.out), /size or SHA-256 mismatch/);
  await writeFile(worker, original);
  await rm(worker);
  await assert.rejects(verifySharedRelease(f.out), /missing or additional files/);
  await writeFile(worker, original);
  const extra = join(f.out, 'extra.json');
  await writeFile(extra, '{}');
  await assert.rejects(verifySharedRelease(f.out), /missing or additional files/);
  await rm(extra);
  await mkdir(join(f.out, 'evidence'));
  await assert.rejects(verifySharedRelease(f.out), /Unexpected release path/);
  await rm(join(f.out, 'evidence'), { recursive: true });
  const path = join(f.out, 'artifact-manifest.json'),
    manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.files.push(manifest.files[0]);
  await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(verifySharedRelease(f.out), /Duplicate release manifest path/);
});

test('staging rejects stale tests, private input files, symlinked build output and preexisting output without deleting it', async (t) => {
  const f = await fixture(t);
  const testOutput = join(f.sharedDist, 'run-service/test/stale.js');
  await f.write(testOutput, 'private');
  await assert.rejects(prepareSharedRelease(f), /Unexpected release path/);
  await rm(join(f.sharedDist, 'run-service/test'), { recursive: true });
  const extra = join(f.sharedDist, 'src/unexpected.js');
  await f.write(extra, 'unexpected');
  await assert.rejects(prepareSharedRelease(f), /Compiled output differs/);
  await rm(extra);
  const hidden = join(f.web, '.env');
  await f.write(hidden, 'synthetic');
  await assert.rejects(prepareSharedRelease(f), /Unexpected release path/);
  await rm(hidden);
  const alias = join(f.web, 'assets/alias-abcdef.js');
  await symlink(join(f.web, 'assets/test-D9e7Y123.js'), alias);
  await assert.rejects(prepareSharedRelease(f), /symlink or special file/);
  await rm(alias);
  await mkdir(f.out);
  const sentinel = join(f.out, 'existing');
  await writeFile(sentinel, 'preserve');
  await assert.rejects(prepareSharedRelease(f), { code: 'EEXIST' });
  assert.equal(await readFile(sentinel, 'utf8'), 'preserve');
});
