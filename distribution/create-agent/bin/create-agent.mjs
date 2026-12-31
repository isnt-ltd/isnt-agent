#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';

const usage = 'Usage: npm create @isntltd/agent@latest my-agent [-- --template starter|full]';
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

async function create(args) {
  if (!args.length && process.stdin.isTTY && process.stdout.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const project = (await prompt.question('Project directory (my-agent) ')).trim() || 'my-agent';
      const choice =
        (
          await prompt.question(
            'Template — starter (routing only) or full (all packages) [starter] ',
          )
        ).trim() || 'starter';
      args = [project, '--template', choice];
    } finally {
      prompt.close();
    }
  }
  const [name, flag, template = 'starter'] = args;
  if (args.length === 1 && ['--help', '-h'].includes(name)) return console.log(usage);
  if (args.length === 1 && ['--version', '-v'].includes(name)) return console.log(version);
  if (
    !(
      args.length === 1 ||
      (args.length === 3 && flag === '--template' && ['starter', 'full'].includes(template))
    ) ||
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
  const full = template === 'full';
  if (full) {
    const components = JSON.parse(
      await readFile(new URL('../full/components.json', import.meta.url), 'utf8'),
    );
    manifest.dependencies = {
      ...Object.fromEntries(components.map((pkg) => [pkg, version])),
      react: '^19.2.0',
      'react-dom': '^19.2.0',
      zod: '^4.1.13',
    };
    manifest.scripts.test = 'node --test agent.test.ts application.test.ts';
    manifest.scripts.doctor = 'isnt-agent doctor';
    manifest.scripts['eval:verify'] = 'isnt-model-eval verify';
  }
  const files = new Map([
    ['package.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['.gitignore', 'node_modules/\n.env\n.env.*\n!.env.example\n'],
  ]);
  for (const file of ['agent.ts', 'agent.test.ts', 'explain.ts', 'main.ts', 'README.md']) {
    files.set(file, await readFile(new URL('../template/' + file, import.meta.url), 'utf8'));
  }

  if (full) {
    for (const file of ['application.ts', 'application.test.ts', 'README.md']) {
      files.set(file, await readFile(new URL('../full/' + file, import.meta.url), 'utf8'));
    }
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
