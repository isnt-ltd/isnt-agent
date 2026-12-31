import { version } from '../version.mjs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const modules = [
  'capabilities',
  'compatible',
  'delegation',
  'http',
  'index',
  'mock',
  'openai',
  'policy',
  'reservation',
  'runtime',
  'schema',
  'types',
];
const files = modules.flatMap((name) => [`dist/${name}.js`, `dist/${name}.d.ts`]);
const allowed = new Set(files);
const manifest = {
  name: '@isntltd/agent',
  version,
  description: 'Policy-driven model routing and turn replay for Node.js agents',
  type: 'module',
  exports: { '.': { import: { types: './dist/index.d.ts', default: './dist/index.js' } } },
  types: './dist/index.d.ts',
  files,
  engines: { node: '>=24.0.0' },
  license: 'MIT',
  author: "Isn't Limited",
  homepage: 'https://isnt.ltd/isnt-agent/',
  repository: {
    type: 'git',
    url: 'git+https://github.com/isnt-ltd/isnt-agent.git',
    directory: 'distribution/agent',
  },
  bugs: { url: 'https://github.com/isnt-ltd/isnt-agent/issues' },
  keywords: ['agent', 'model-routing', 'policy', 'replay', 'typescript'],
  publishConfig: { access: 'public' },
};

const diagnosticHost = {
  getCanonicalFileName: (file) => file,
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  getNewLine: () => '\n',
};

function checkDiagnostics(diagnostics) {
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, diagnosticHost));
}

function checkAndRewriteImports(file, source) {
  const refs = ts.preProcessFile(source, true, true);
  if (refs.referencedFiles.length || refs.typeReferenceDirectives.length) {
    throw new Error(`Unexpected type reference in ${file}`);
  }
  // TypeScript rewrites runtime imports but retains .ts specifiers in declarations.
  for (const { fileName, pos } of refs.importedFiles.reverse()) {
    const specifier = file.endsWith('.d.ts') ? fileName.replace(/\.ts$/, '.js') : fileName;
    if (specifier.startsWith('node:') && isBuiltin(specifier)) continue;
    if (
      !specifier.startsWith('./') ||
      !specifier.endsWith('.js') ||
      !allowed.has(`dist/${specifier.slice(2)}`)
    ) {
      throw new Error(`Unexpected import in ${file}: ${fileName}`);
    }
    if (specifier !== fileName) {
      const start = pos + 1;
      const end = start + fileName.length;
      if (source.slice(start, end) !== fileName) {
        throw new Error(`Could not rewrite declaration import in ${file}: ${fileName}`);
      }
      source = source.slice(0, start) + specifier + source.slice(end);
    }
  }
  return source;
}

function compile(stage) {
  const configPath = fileURLToPath(new URL('./tsconfig.json', import.meta.url));
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) checkDiagnostics([config.error]);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath), {
    outDir: resolve(stage, 'dist'),
  });
  checkDiagnostics(parsed.errors);

  const host = ts.createCompilerHost(parsed.options);
  host.getCurrentDirectory = () => dirname(configPath);
  const program = ts.createProgram(parsed.fileNames, parsed.options, host);
  checkDiagnostics(ts.getPreEmitDiagnostics(program));
  const output = new Map();
  const result = program.emit(undefined, (path, source) => {
    const file = relative(stage, path).replaceAll('\\', '/');
    if (!allowed.has(file)) throw new Error(`Unexpected compiler output: ${file}`);
    output.set(file, checkAndRewriteImports(file, source));
  });
  checkDiagnostics(result.diagnostics);
  if (result.emitSkipped || output.size !== files.length) {
    throw new Error('TypeScript did not emit the expected package files');
  }
  return output;
}

async function build(args) {
  if (args.length !== 1 || !args[0]) {
    throw new Error('Usage: node distribution/agent/build.mjs <new-staging-directory>');
  }
  const stage = resolve(args[0]);
  const license = await readFile(new URL('../../LICENSE', import.meta.url));
  if (!license.toString('utf8').startsWith('MIT License')) {
    throw new Error('The repository LICENSE must be the MIT license');
  }
  const output = compile(stage);

  // mkdir reserves the output path and rejects existing directories and symlinks.
  await mkdir(stage);
  try {
    await mkdir(resolve(stage, 'dist'));
    for (const [file, source] of output) await writeFile(resolve(stage, file), source);
    await writeFile(resolve(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(resolve(stage, 'LICENSE'), license);
    await copyFile(new URL('./README.md', import.meta.url), resolve(stage, 'README.md'));
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  console.log(`Staged ${manifest.name}@${manifest.version} in ${stage}`);
}

await build(process.argv.slice(2));
