import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildReact } from './react/build.mjs';
import { buildRuntime } from './runtime/build.mjs';
import { buildLibraries } from './libraries/build.mjs';

const files = [
  'bin/create-agent.mjs',
  'template/agent.ts',
  'template/agent.test.ts',
  'template/explain.ts',
  'template/main.ts',
  'template/README.md',
  'full/application.ts',
  'full/application.test.ts',
  'full/README.md',
];

async function buildInitializer(stage, sdk, components) {
  const manifest = {
    name: '@isntltd/create-agent',
    version: sdk.version,
    description: "Create a TypeScript project with Isn't Agent",
    license: sdk.license,
    author: sdk.author,
    homepage: sdk.homepage,
    repository: { ...sdk.repository, directory: 'distribution/create-agent' },
    bugs: sdk.bugs,
    engines: sdk.engines,
    publishConfig: sdk.publishConfig,
    type: 'module',
    bin: { 'create-agent': 'bin/create-agent.mjs' },
    files: [...files, 'full/components.json'],
  };
  await mkdir(stage);
  await mkdir(join(stage, 'template'));
  await mkdir(join(stage, 'full'));
  await writeFile(join(stage, 'full/components.json'), JSON.stringify(components) + '\n');
  await mkdir(join(stage, 'bin'));
  for (const file of ['README.md', ...files]) {
    await copyFile(new URL('./create-agent/' + file, import.meta.url), join(stage, file));
  }
  await copyFile(new URL('../LICENSE', import.meta.url), join(stage, 'LICENSE'));
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

async function pack(stage, manifest, output) {
  const [result] = JSON.parse(
    execFileSync(
      'npm',
      ['pack', '--offline', '--json', '--ignore-scripts', '--pack-destination', output],
      { cwd: stage, encoding: 'utf8' },
    ),
  );
  assert.equal(result.name, manifest.name);
  assert.equal(result.version, manifest.version);
  assert.deepEqual(
    result.files.map(({ path }) => path).sort(),
    ['package.json', 'README.md', 'LICENSE', ...manifest.files].sort(),
  );
  const tarball = await readFile(join(output, result.filename));
  assert.equal(result.integrity, 'sha512-' + createHash('sha512').update(tarball).digest('base64'));
  return result;
}

export async function packRelease(output) {
  await mkdir(output);
  const temp = await mkdtemp(join(tmpdir(), 'isnt-pack-'));
  try {
    const agent = join(temp, 'agent');
    const create = join(temp, 'create-agent');
    execFileSync(process.execPath, [
      fileURLToPath(new URL('./agent/build.mjs', import.meta.url)),
      agent,
    ]);
    const sdk = JSON.parse(await readFile(join(agent, 'package.json'), 'utf8'));
    const packages = [];
    const manifests = [
      sdk,
      ...(await buildLibraries(temp, sdk)),
      ...(await buildRuntime(temp, sdk.version)),
      await buildReact(temp, sdk.version),
    ];
    manifests.push(
      await buildInitializer(
        create,
        sdk,
        manifests.map((item) => item.name),
      ),
    );
    const built = new Set();
    for (const manifest of manifests) {
      assert.equal(manifest.version, sdk.version);
      assert(!built.has(manifest.name));
      for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
        if (name.startsWith('@isntltd/')) {
          assert(built.has(name), 'Missing or out-of-order dependency ' + name);
          assert.equal(range, sdk.version);
        }
      }
      packages.push(await pack(join(temp, manifest.name.split('/')[1]), manifest, output));
      built.add(manifest.name);
    }
    await writeFile(join(output, 'inventory.json'), JSON.stringify(packages, null, 2) + '\n');
    return packages;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || !process.argv[2]) {
    throw new Error('Usage: node distribution/pack.mjs <new-output-directory>');
  }
  for (const { filename, integrity } of await packRelease(resolve(process.argv[2]))) {
    console.log(filename, integrity);
  }
}
