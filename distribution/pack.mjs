import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const files = [
  'bin/create-agent.mjs',
  'template/agent.ts',
  'template/agent.test.ts',
  'template/explain.ts',
  'template/main.ts',
  'template/README.md',
];

async function buildInitializer(stage, sdk) {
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
    files,
  };
  await mkdir(stage);
  await mkdir(join(stage, 'template'));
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
    const initializer = await buildInitializer(create, sdk);
    const packages = [await pack(agent, sdk, output), await pack(create, initializer, output)];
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
