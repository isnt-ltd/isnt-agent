import assert from 'node:assert/strict';
import { mkdir, writeFile, copyFile, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = (name) => ({ types: './dist/' + name + '.d.ts', default: './dist/' + name + '.js' });
const specs = {
  contracts: {
    description: 'Agent manifests, routed results and the scoped run client',
    modules: ['index', 'routed-result'],
    assets: ['src/shared-run.mjs', 'src/shared-run.d.mts'],
    exports: {
      './routed-result': entry('routed-result'),
      './shared-run': { types: './dist/shared-run.d.mts', default: './dist/shared-run.mjs' },
    },
  },
  telemetry: {
    description: 'Agent traces, redaction and a local JSONL sink',
    modules: ['index', 'node'],
    exports: { './node': entry('node') },
  },
  tools: {
    description: 'Bounded local screenshot comparison, offline OCR and synthetic lookup tools',
    modules: ['index', 'database', 'demo', 'diff', 'limits', 'ocr', 'png', 'schemas'],
    external: ['zod'],
  },
  evals: {
    description: 'Deterministic HTTP evaluations and a replayable model evaluation harness',
    modules: ['index', 'cli'],
    requires: ['contracts'],
    assets: [
      'fixtures/cases.json',
      'fixtures/tools.json',
      ...[
        'cli.mjs',
        'core.mjs',
        'engine.mjs',
        'worker.mjs',
        'results.mjs',
        'config.schema.json',
        'fixture.schema.json',
        'configs/replay.json',
        'configs/openai-live.json',
        'fixtures/smoke/1.0.0.lock.json',
        'fixtures/smoke/red.png',
        'fixtures/smoke/replay.json',
        'fixtures/smoke/suite.json',
      ].map((file) => 'model-harness/' + file),
    ],
    bin: { 'isnt-eval': 'dist/cli.js', 'isnt-model-eval': 'model-harness/cli.mjs' },
  },
  cli: {
    description: 'Validate, submit and inspect scoped agent runs and generate configuration',
    modules: ['developer', 'config'],
    requires: ['contracts'],
    barrel: ['developer', 'config'],
    bin: { 'isnt-agent': 'bin.mjs' },
  },
  server: {
    description: 'Local teaching API, turn runner and stores for Isn’t Agent',
    source: 'apps/server',
    requires: ['contracts', 'agent', 'tools', 'telemetry'],
    external: ['pg', '@types/pg'],
    modules: [
      'admission',
      'http',
      'memory-store',
      'migrate',
      'postgres-store',
      'public-model-profile',
      'public-source-extract',
      'routed-result',
      'routing-journal',
      'runner',
      'tool-proposal',
      'types',
    ],
    barrel: [
      'http',
      'memory-store',
      'migrate',
      'postgres-store',
      'routing-journal',
      'runner',
      'types',
      'public-model-profile',
      'public-source-extract',
    ],
    assets: [
      '001_initial',
      '002_route',
      '003_tools_routing',
      '004_routed_result',
      '005_routed_result_required_kind',
      '006_turn_admission_window',
      '007_queued_turn_sweep',
    ].map((file) => 'migrations/' + file + '.sql'),
  },
};

function compile(src, stage, modules) {
  const config = ts.readConfigFile(join(root, 'tsconfig.base.json'), ts.sys.readFile);
  const options = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root);
  const program = ts.createProgram(
    modules.map((name) => join(src, name + '.ts')),
    {
      ...options.options,
      rootDir: src,
      outDir: join(stage, 'dist'),
      declaration: true,
      noEmit: false,
      noEmitOnError: true,
      rewriteRelativeImportExtensions: true,
    },
  );
  const files = new Set(
    modules.flatMap((name) => ['dist/' + name + '.js', 'dist/' + name + '.d.ts']),
  );
  const output = new Map();
  const result = program.emit(undefined, (path, source) => {
    const file = relative(stage, path).replaceAll('\\', '/');
    assert(files.has(file), 'Unexpected output ' + file);
    const references = ts.preProcessFile(source, true, true).importedFiles;
    for (const { fileName, pos } of references.reverse()) {
      const rewritten = fileName
        .replace(/^@isnt\/routing$/, '@isntltd/agent')
        .replace(/^@isnt\//, '@isntltd/')
        .replace(/\.ts$/, '.js');
      if (rewritten === fileName) continue;
      const start = pos + 1;
      assert.equal(source.slice(start, start + fileName.length), fileName);
      source = source.slice(0, start) + rewritten + source.slice(start + fileName.length);
    }
    assert(!source.includes('@isnt/'), 'Private workspace import in ' + file);
    output.set(file, source);
  });
  const diagnostics = [...options.errors, ...result.diagnostics];
  if (diagnostics.length)
    throw new Error(
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (f) => f,
        getCurrentDirectory: () => root,
        getNewLine: () => '\n',
      }),
    );
  assert.equal(output.size, files.size);
  return output;
}

export async function buildLibraries(parent, sdk) {
  const manifests = [];
  for (const [name, spec] of Object.entries(specs)) {
    const directory = spec.source ?? 'packages/' + name;
    const source = join(root, directory);
    const stage = join(parent, name);
    await mkdir(stage);
    const files = compile(join(source, 'src'), stage, spec.modules);
    if (spec.barrel) {
      const exports = spec.barrel.map((mod) => "export * from './" + mod + ".js';\n").join('');
      files.set('dist/index.js', exports);
      files.set('dist/index.d.ts', exports);
    }
    for (const file of spec.assets ?? []) {
      files.set(file.replace(/^src\//, 'dist/'), await readFile(join(source, file)));
    }
    if (name === 'cli') files.set('bin.mjs', await readFile(new URL('./bin.mjs', import.meta.url)));
    for (const [file, content] of files) {
      await mkdir(dirname(join(stage, file)), { recursive: true });
      await writeFile(join(stage, file), content);
    }
    const original = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    const dependencies = {};
    for (const dep of spec.requires ?? []) dependencies['@isntltd/' + dep] = sdk.version;
    for (const dep of spec.external ?? []) {
      dependencies[dep] = original.dependencies[dep] ?? original.devDependencies[dep];
      assert(dependencies[dep]);
    }
    const manifest = {
      name: '@isntltd/' + name,
      version: sdk.version,
      description: spec.description,
      license: sdk.license,
      author: sdk.author,
      homepage: sdk.homepage,
      repository: { ...sdk.repository, directory },
      bugs: sdk.bugs,
      type: 'module',
      engines: sdk.engines,
      publishConfig: sdk.publishConfig,
      types: entry('index').types,
      exports: { '.': entry('index'), ...spec.exports },
      bin: spec.bin,
      files: [...files.keys()].sort(),
      dependencies,
    };
    await copyFile(join(root, 'LICENSE'), join(stage, 'LICENSE'));
    await copyFile(new URL('./' + name + '.md', import.meta.url), join(stage, 'README.md'));
    await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    manifests.push(manifest);
  }
  return manifests;
}
