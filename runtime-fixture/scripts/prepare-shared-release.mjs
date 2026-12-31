import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const manifestName = 'artifact-manifest.json';
const sbomName = 'runtime-production.sbom.json';
const fixedFiles = [
  'LICENSE',
  'package.json',
  'package-lock.json',
  'observability/hook.mjs',
  'observability/projection.mjs',
  'scripts/verify-shared-release.mjs',
  'scripts/prepare-shared-release.mjs',
];
const webEntries = [
  'LICENSE',
  'FONT-LICENSES.txt',
  'DEPENDENCIES.md',
  'index.html',
  'operator.html',
  'public-summary.html',
  'shared-run.html',
];
const requiredCompiled = [
  'src/worker.js',
  'src/scoped-workflows.js',
  'run-service/src/main.js',
  'run-service/src/dispatcher-main.js',
  'run-service/src/browser-assets.js',
];
const safeName = /^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/;
const gitSha = /^[a-f0-9]{40}$(?![\s\S])/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const expectedDirs = (paths) =>
  new Set(
    paths.flatMap((path) => {
      const parts = path.split('/');
      const dirs = [];
      for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join('/'));
      return dirs;
    }),
  );
function fail(message) {
  throw new Error(message);
}
function cleanSegment(name) {
  if (
    !safeName.test(name) ||
    ['node_modules', 'test', 'tests', 'private', 'evidence', 'holdout'].includes(name.toLowerCase())
  )
    fail('Unexpected release path: ' + name);
}
async function regularFile(path) {
  if (!(await lstat(path)).isFile()) fail('Release input must be a regular file');
  return path;
}
async function tree(root) {
  if (!(await lstat(root)).isDirectory()) fail('Release input must be a regular directory');
  const files = [],
    dirs = [];
  async function visit(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      cleanSegment(entry.name);
      const name = prefix + entry.name,
        path = join(directory, entry.name);
      if (entry.isDirectory()) {
        dirs.push(name);
        await visit(path, name + '/');
      } else if (entry.isFile()) files.push(name);
      else fail('Release input contains a symlink or special file: ' + name);
    }
  }
  await visit(root);
  return { files: files.sort(), dirs: dirs.sort() };
}
function samePaths(actual, expected, label) {
  assert.deepEqual(actual.slice().sort(), [...expected].sort(), label);
}
function checkNoEmptyDirs(inventory) {
  samePaths(
    inventory.dirs,
    expectedDirs(inventory.files),
    'Unexpected empty or non-artifact directory',
  );
}
async function expectedCompiled(runtimeRoot) {
  const files = [];
  for (const folder of ['src', 'run-service/src']) {
    const inventory = await tree(join(runtimeRoot, folder));
    for (const name of inventory.files) {
      if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue;
      const compiled = folder + '/' + name.replace(/\.ts$/, '.js');
      files.push(compiled, compiled + '.map');
    }
  }
  for (const required of requiredCompiled)
    if (!files.includes(required)) fail('Release entry source missing: ' + required);
  return files.sort();
}
function allowedCompiled(name) {
  return (
    !/\.(?:test|spec|check)\.js(?:\.map)?$/.test(name) &&
    /^(?:src|run-service\/src)\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.js(?:\.map)?$/.test(
      name,
    )
  );
}
function checkCompiled(inventory) {
  checkNoEmptyDirs(inventory);
  for (const name of inventory.files)
    if (!allowedCompiled(name)) fail('Unexpected compiled runtime file: ' + name);
  for (const required of requiredCompiled)
    if (!inventory.files.includes(required)) fail('Compiled release entry missing: ' + required);
}
function checkWeb(inventory) {
  checkNoEmptyDirs(inventory);
  for (const name of webEntries)
    if (!inventory.files.includes(name)) fail('Built web entry missing: ' + name);
  for (const name of inventory.files) {
    if (webEntries.includes(name)) continue;
    if (
      !/^assets\/[A-Za-z0-9][A-Za-z0-9._-]*-[A-Za-z0-9_-]{6,}\.(?:js|css|map|svg|png|jpe?g|webp|ico|woff2?|ttf)$/.test(
        name,
      )
    )
      fail('Unexpected built web file: ' + name);
  }
  if (!inventory.files.some((name) => name.startsWith('assets/') && name.endsWith('.js')))
    fail('Built web JavaScript missing');
}
function validateSource(source) {
  if (
    !source ||
    !gitSha.test(source.revision) ||
    !gitSha.test(source.tree) ||
    !/^[a-f0-9]{64}$(?![\s\S])/.test(source.workspaceLockSha256)
  )
    fail('Invalid source revision provenance');
}
function checkedSbom(bytes, pkg) {
  const sbom = JSON.parse(bytes.toString('utf8'));
  if (
    sbom.bomFormat !== 'CycloneDX' ||
    !Array.isArray(sbom.components) ||
    !sbom.components.length ||
    sbom.metadata?.component?.['bom-ref'] !== `${pkg.name}@${pkg.version}`
  )
    fail('Runtime lock SBOM is invalid');
  return sbom;
}
async function records(directory, paths) {
  return Promise.all(
    paths
      .slice()
      .sort()
      .map(async (path) => {
        const bytes = await readFile(await regularFile(join(directory, path)));
        return { path, size: bytes.length, sha256: sha256(bytes) };
      }),
  );
}
function inDirectory(path, root) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !rel.startsWith(sep));
}
async function copyArtifact(from, to) {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await copyFile(await regularFile(from), to, constants.COPYFILE_EXCL);
}
async function npmOutput(args, cwd) {
  // SBOM generation uses the lock alone. An empty private home/config/cache
  // prevents inherited npm credentials or registry options entering this step.
  const scratch = await mkdtemp(join(tmpdir(), 'isnt-sbom-'));
  try {
    const userconfig = join(scratch, 'user.npmrc'),
      globalconfig = join(scratch, 'global.npmrc');
    await writeFile(userconfig, '', { flag: 'wx', mode: 0o600 });
    await writeFile(globalconfig, '', { flag: 'wx', mode: 0o600 });
    return execFileSync('npm', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: scratch,
        npm_config_userconfig: userconfig,
        npm_config_globalconfig: globalconfig,
        npm_config_cache: join(scratch, 'cache'),
        npm_config_offline: 'true',
      },
    });
  } catch {
    fail('Offline npm release metadata command failed');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Stage only explicit runtime paths from an already compiled, fresh build. No dependency installation. */
export async function prepareSharedRelease({ runtimeRoot, sharedDist, web, out, source }) {
  validateSource(source);
  runtimeRoot = await realpath(runtimeRoot);
  sharedDist = resolve(sharedDist);
  web = resolve(web);
  out = join(await realpath(dirname(resolve(out))), basename(resolve(out)));
  for (const path of [runtimeRoot, await realpath(sharedDist), await realpath(web)]) {
    if (inDirectory(out, path) || inDirectory(path, out))
      fail('Release output must be separate from its inputs');
  }
  const compiled = await tree(sharedDist),
    builtWeb = await tree(web);
  checkCompiled(compiled);
  checkWeb(builtWeb);
  samePaths(
    compiled.files,
    await expectedCompiled(runtimeRoot),
    'Compiled output differs from current runtime sources',
  );
  // Refuse an existing target, including an empty directory or symlink. The
  // caller owns only the new directory after this mkdir succeeds.
  await mkdir(out, { mode: 0o700 });
  try {
    for (const name of fixedFiles) await copyArtifact(join(runtimeRoot, name), join(out, name));
    for (const name of compiled.files)
      await copyArtifact(join(sharedDist, name), join(out, 'shared-dist', name));
    for (const name of builtWeb.files) await copyArtifact(join(web, name), join(out, 'web', name));
    const pkg = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'));
    const lock = JSON.parse(await readFile(join(out, 'package-lock.json'), 'utf8'));
    if (lock.packages?.['']?.name !== pkg.name || lock.packages?.['']?.version !== pkg.version)
      fail('Runtime lock root mismatch');
    const sbomBytes = Buffer.from(
      await npmOutput(
        [
          'sbom',
          '--package-lock-only',
          '--omit=dev',
          '--sbom-format',
          'cyclonedx',
          '--offline',
          '--ignore-scripts',
        ],
        out,
      ),
    );
    const sbom = checkedSbom(sbomBytes, pkg);
    // npm's optional document identifiers vary on each invocation, and npm
    // names the root component after the staging directory. Keep the locked
    // dependency inventory deterministic; capture build time and invocation
    // identity in the release's external provenance instead.
    delete sbom.serialNumber;
    delete sbom.metadata.timestamp;
    sbom.metadata.component.name = pkg.name;
    await writeFile(join(out, sbomName), json(sbom), { flag: 'wx', mode: 0o600 });
    const inventory = await tree(out);
    checkNoEmptyDirs(inventory);
    const files = await records(out, inventory.files);
    const manifest = {
      version: 1,
      kind: 'isnt-shared-release',
      source: { ...source },
      build: {
        node: process.version,
        npm: (await npmOutput(['--version'], out)).trim(),
        platform: process.platform,
        arch: process.arch,
        runtimePackage: pkg.name,
        runtimeVersion: pkg.version,
        temporalSdk: lock.packages?.['node_modules/@temporalio/worker']?.version,
      },
      runtimeDependencies: {
        sbom: sbomName,
        method: 'npm-lock-only-omit-dev',
        format: sbom.bomFormat,
        specVersion: sbom.specVersion,
        components: sbom.components.length,
        lockSha256: files.find((file) => file.path === 'package-lock.json').sha256,
      },
      manifestExcludes: [manifestName],
      files,
    };
    await writeFile(join(out, manifestName), json(manifest), { flag: 'wx', mode: 0o600 });
    return await verifySharedRelease(out);
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
}

/** Verify the extracted source-independent package. No source tree or installed dependencies required. */
export async function verifySharedRelease(root) {
  root = resolve(root);
  const inventory = await tree(root);
  checkNoEmptyDirs(inventory);
  const manifestBytes = await readFile(await regularFile(join(root, manifestName)));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (
    manifest.version !== 1 ||
    manifest.kind !== 'isnt-shared-release' ||
    !Array.isArray(manifest.files)
  )
    fail('Invalid release manifest');
  validateSource(manifest.source);
  assert.deepEqual(manifest.manifestExcludes, [manifestName]);
  const actual = inventory.files.filter((path) => path !== manifestName);
  const expected = manifest.files.map((file) => file.path);
  if (new Set(expected).size !== expected.length) fail('Duplicate release manifest path');
  samePaths(actual, expected, 'Release contains missing or additional files');
  for (const name of [...fixedFiles, sbomName])
    if (!actual.includes(name)) fail('Required release file missing: ' + name);
  for (const name of actual)
    if (
      !fixedFiles.includes(name) &&
      name !== sbomName &&
      !name.startsWith('shared-dist/') &&
      !name.startsWith('web/')
    )
      fail('Unexpected release file: ' + name);
  checkCompiled(await tree(join(root, 'shared-dist')));
  checkWeb(await tree(join(root, 'web')));
  const computed = await records(root, actual);
  assert.deepEqual(computed, manifest.files, 'Release file size or SHA-256 mismatch');
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const sbom = checkedSbom(await readFile(join(root, sbomName)), pkg);
  assert.equal(manifest.build.runtimePackage, pkg.name);
  assert.equal(manifest.build.runtimeVersion, pkg.version);
  assert.equal(
    manifest.build.temporalSdk,
    lock.packages?.['node_modules/@temporalio/worker']?.version,
  );
  assert.deepEqual(manifest.runtimeDependencies, {
    sbom: sbomName,
    method: 'npm-lock-only-omit-dev',
    format: sbom.bomFormat,
    specVersion: sbom.specVersion,
    components: sbom.components.length,
    lockSha256: computed.find((file) => file.path === 'package-lock.json').sha256,
  });
  return {
    revision: manifest.source.revision,
    tree: manifest.source.tree,
    files: computed.length,
    manifestSha256: sha256(manifestBytes),
  };
}
async function gitSource(repo, revision) {
  const git = (args) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const actual = git(['rev-parse', 'HEAD']),
    tree = git(['rev-parse', 'HEAD^{tree}']);
  if (actual !== revision || git(['status', '--porcelain=v1', '--untracked-files=all']))
    fail('Release source must be the exact clean Git revision');
  return {
    revision: actual,
    tree,
    workspaceLockSha256: sha256(await readFile(join(repo, 'package-lock.json'))),
  };
}
async function main(args) {
  if (args.length === 2 && args[0] === '--verify') return verifySharedRelease(args[1]);
  const keys = ['--repo', '--shared-dist', '--web', '--out', '--revision'];
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      value = args[i + 1];
    if (!keys.includes(key) || !value || options.has(key))
      fail('Invalid release staging arguments');
    options.set(key, value);
  }
  if (options.size !== keys.length)
    fail(
      'Usage: prepare-shared-release.mjs --repo <checkout> --shared-dist <compiled> --web <built-web> --out <new-directory> --revision <commit>',
    );
  const repo = await realpath(options.get('--repo'));
  const out = join(
    await realpath(dirname(resolve(options.get('--out')))),
    basename(resolve(options.get('--out'))),
  );
  if (inDirectory(out, repo)) fail('Release output must be outside the checkout');
  const source = await gitSource(repo, options.get('--revision'));
  const result = await prepareSharedRelease({
    runtimeRoot: join(repo, 'runtime-fixture'),
    sharedDist: options.get('--shared-dist'),
    web: options.get('--web'),
    out,
    source,
  });
  try {
    assert.deepEqual(
      await gitSource(repo, options.get('--revision')),
      source,
      'Release source changed during staging',
    );
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
  return result;
}
if (
  process.argv[1] &&
  (await realpath(process.argv[1]).catch(() => null)) === fileURLToPath(import.meta.url)
) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Release preparation failed');
    process.exitCode = 1;
  }
}
