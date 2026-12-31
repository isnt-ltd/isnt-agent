import { execFileSync } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixture = join(root, 'runtime-fixture');
const descriptions = {
  runtime: 'Scoped run API, application definitions and durable execution for Isn’t Agent',
  review: 'Reviewed capabilities, exact proposal checks and receipt reconciliation for Isn’t Agent',
  temporal: 'Temporal worker, dispatcher and workflow authoring for Isn’t Agent',
  'storage-postgres': 'PostgreSQL run ledger and tenant database boundaries for Isn’t Agent',
};
const entries = {
  index: [
    'run-service/src/application',
    'run-service/src/service',
    'run-service/src/api',
    'run-service/src/main',
    'run-service/src/auth',
  ],
  reports: ['src/report-modules'],
  review: ['src/reviewed-capabilities'],
  temporal: [
    'src/worker',
    'src/worker-lifecycle',
    'src/dispatch',
    'run-service/src/dispatcher-main',
    'src/runtime-profile',
  ],
  'storage-postgres': [
    'src/store',
    'src/database-boundary',
    'src/database-config',
    'src/retirement-journal-postgres',
  ],
  telemetry: ['src/telemetry', 'src/telemetry-config', 'src/run-trace'],
  contracts: ['src/contracts'],
  definitions: ['src/definitions'],
  evidence: ['src/evidence', 'src/evidence-choices'],
  retirement: ['src/report-retirement'],
  workflows: ['src/scoped-workflows'],
  'workflow-authoring': ['src/workflow-authoring'],
};
const entry = (name) => ({ types: './dist/' + name + '.d.ts', default: './dist/' + name + '.js' });
async function compile(stage) {
  const temp = await mkdtemp(join(tmpdir(), 'isnt-runtime-'));
  try {
    await mkdir(join(temp, 'run-service'));
    await copyFile(
      join(root, 'packages/contracts/src/shared-run.d.mts'),
      join(temp, 'run-service/client.d.mts'),
    );
    for (const name of ['src', 'run-service/src', 'node_modules'])
      await symlink(join(fixture, name), join(temp, name), 'dir');
    for (const [name, modules] of Object.entries(entries)) {
      await writeFile(
        join(temp, name + '.ts'),
        modules.map((path) => "export * from './" + path + "';\n").join(''),
      );
    }
    // Worker and telemetry entry points are selected by require.resolve at runtime.
    const config = {
      extends: join(fixture, 'tsconfig.json'),
      compilerOptions: {
        rootDir: temp,
        outDir: join(stage, 'dist'),
        declaration: true,
        sourceMap: false,
      },
      include: [],
      files: [
        ...Object.keys(entries).map((name) => name + '.ts'),
        'src/telemetry-exporter.ts',
        'src/workflows-v1.ts',
      ],
    };
    await writeFile(join(temp, 'tsconfig.json'), JSON.stringify(config));
    execFileSync(process.execPath, [join(fixture, 'node_modules/typescript/bin/tsc'), '-p', temp], {
      stdio: 'inherit',
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  await mkdir(join(stage, 'observability'));
  for (const name of ['hook.mjs', 'projection.mjs'])
    await copyFile(join(fixture, 'observability', name), join(stage, 'observability', name));
  for (const ext of ['mjs', 'd.mts'])
    await copyFile(
      join(root, 'packages/contracts/src/shared-run.' + ext),
      join(stage, 'dist/run-service/client.' + ext),
    );
}

export async function buildRuntime(packagesDir, version) {
  const source = JSON.parse(await readFile(join(fixture, 'package.json'), 'utf8'));
  const deps = Object.fromEntries(
    Object.entries(source.dependencies).filter(
      ([key]) => key.startsWith('@temporalio/') || ['pg', 'zod'].includes(key),
    ),
  );
  for (const key of ['@types/pg', '@types/node']) deps[key] = source.devDependencies[key];
  const manifests = [];
  for (const [name, description] of Object.entries(descriptions)) {
    const stage = resolve(packagesDir, name);
    await mkdir(stage);
    const runtime = name === 'runtime';
    const exports = { '.': entry('index') };
    if (runtime) {
      await compile(stage);
      for (const key of Object.keys(entries)) if (key !== 'index') exports['./' + key] = entry(key);
      exports['./client'] = {
        types: './dist/run-service/client.d.mts',
        default: './dist/run-service/client.mjs',
      };
    } else {
      await mkdir(join(stage, 'dist'));
      const paths = { index: name };
      if (name === 'temporal')
        Object.assign(paths, {
          workflows: 'workflows',
          'workflow-authoring': 'workflow-authoring',
        });
      for (const [file, subpath] of Object.entries(paths)) {
        const target = '@isntltd/runtime/' + subpath;
        await writeFile(
          join(stage, 'dist', file + '.js'),
          "module.exports = require('" + target + "');\n",
        );
        await writeFile(join(stage, 'dist', file + '.d.ts'), "export * from '" + target + "';\n");
        if (file !== 'index') exports['./' + file] = entry(file);
      }
    }
    const files = (await readdir(stage, { recursive: true, withFileTypes: true }))
      .filter((item) => item.isFile())
      .map((item) => join(item.parentPath, item.name).slice(stage.length + 1))
      .sort();
    const manifest = {
      name: '@isntltd/' + name,
      version,
      description,
      license: 'MIT',
      author: "Isn't Limited",
      homepage: 'https://isnt.ltd/isnt-agent/',
      repository: {
        type: 'git',
        url: 'git+https://github.com/isnt-ltd/isnt-agent.git',
        directory: 'distribution/runtime',
      },
      bugs: { url: 'https://github.com/isnt-ltd/isnt-agent/issues' },
      engines: { node: '>=24.0.0' },
      publishConfig: { access: 'public' },
      type: 'commonjs',
      main: exports['.'].default,
      types: exports['.'].types,
      exports,
      files,
      dependencies: runtime ? deps : { '@isntltd/runtime': version },
    };
    await copyFile(join(root, 'LICENSE'), join(stage, 'LICENSE'));
    await copyFile(new URL('./' + name + '.md', import.meta.url), join(stage, 'README.md'));
    await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    manifests.push(manifest);
  }
  return manifests;
}
