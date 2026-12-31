#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const usage = 'Usage: npm create @isntltd/agent@latest my-agent';
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

async function create(args) {
  const [name] = args;
  if (args.length === 1 && ['--help', '-h'].includes(name)) return console.log(usage);
  if (args.length === 1 && ['--version', '-v'].includes(name)) return console.log(version);
  if (
    args.length !== 1 ||
    !/^[a-z0-9][a-z0-9_-]{0,213}$/.test(name) ||
    /^(node_modules|con|prn|aux|nul|com\d|lpt\d)$/.test(name)
  ) {
    throw new Error(
      `${usage}\nUse a new folder name with lowercase letters, digits, hyphens or underscores.`,
    );
  }

  const manifest = {
    name,
    version: '0.1.0',
    private: true,
    type: 'module',
    engines: { node: '>=24.0.0' },
    scripts: { start: 'node main.ts', test: 'node --test agent.test.ts' },
    dependencies: { '@isntltd/agent': version },
  };
  const files = new Map([
    ['package.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['.gitignore', 'node_modules/\n.env\n.env.*\n!.env.example\n'],
  ]);
  for (const file of ['agent.ts', 'agent.test.ts', 'explain.ts', 'main.ts', 'README.md']) {
    files.set(file, await readFile(new URL('../template/' + file, import.meta.url), 'utf8'));
  }

  // Reserve exactly one new child directory. Never follow an existing path or replace its files.
  try {
    await mkdir(name);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`${name} already exists. Choose a new directory.`);
    throw error;
  }
  for (const [file, content] of files) {
    await writeFile(join(name, file), content, { flag: 'wx' });
  }
  console.log(
    `Created ${name}. Run the local example with\n\n  cd ${name}\n  npm install\n  npm test\n  npm start`,
  );
}

try {
  await create(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
