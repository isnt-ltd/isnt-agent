import assert from 'node:assert/strict';
import { copyFile, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export async function verifyConsumer(cwd, env, packages) {
  const run = async (command, ...args) => {
    try {
      return (await promisify(execFile)(command, args, { cwd, env, timeout: 120000 })).stdout;
    } catch (error) {
      throw new Error([error.message, error.stdout, error.stderr].join('\n'), { cause: error });
    }
  };
  const read = async (name) => JSON.parse(await readFile(join(cwd, name), 'utf8'));
  const manifest = await read('package.json');
  assert.equal(manifest.private, true);
  const components = packages.filter((item) => item.name !== '@isntltd/create-agent');
  assert.deepEqual(
    Object.keys(manifest.dependencies)
      .filter((name) => name.startsWith('@isntltd/'))
      .sort(),
    components.map((item) => item.name).sort(),
  );
  for (const { name, version } of components) assert.equal(manifest.dependencies[name], version);
  await run('npm', 'install', '--ignore-scripts');
  const lock = await read('package-lock.json');
  for (const { name, integrity } of components)
    assert.equal(lock.packages['node_modules/' + name].integrity, integrity, name);
  await run('npm', 'ci', '--offline', '--ignore-scripts');
  await run('npm', 'test');
  assert.match(await run('npm', 'start'), /Order 8 boxes/);
  assert.match(await run('npm', 'run', 'doctor'), /"ok": true/);
  assert.match(await run('npm', 'run', 'eval:verify'), /"verified":true/);
  await run(
    'npm',
    'install',
    '--ignore-scripts',
    '--no-save',
    'typescript@5.9.3',
    '@types/node@24',
    '@types/react@19',
    '@types/react-dom@19',
  );
  for (const name of ['libraries/smoke.mts', 'react/smoke.tsx', 'react/smoke.mjs'])
    await copyFile(new URL('./' + name, import.meta.url), join(cwd, name.split('/')[1]));
  await run(
    process.execPath,
    'node_modules/typescript/bin/tsc',
    '--noEmit',
    '--strict',
    '--allowImportingTsExtensions',
    '--noUncheckedSideEffectImports',
    '--module',
    'NodeNext',
    '--jsx',
    'react-jsx',
    '--target',
    'ESNext',
    'smoke.tsx',
    'smoke.mts',
    'application.test.ts',
    'agent.test.ts',
    'main.ts',
  );
  for (const script of [
    'smoke.mts',
    'smoke.mjs',
    fileURLToPath(new URL('./runtime/smoke.mjs', import.meta.url)),
  ])
    await run(process.execPath, script);
}
