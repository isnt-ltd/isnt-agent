import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const web = join(repo, 'apps/web/src');
const sources = [
  'index.ts',
  'client/api.ts',
  'client/controller.ts',
  'client/index.ts',
  'client/sse.ts',
  'client/storage.ts',
  'client/tool-events.ts',
  'client/types.ts',
  'components/AgentWorkspace.tsx',
  'components/ToolCards.tsx',
  'operator/ComparisonViewer.tsx',
  'operator/FieldEditor.tsx',
  'operator/LookupInput.tsx',
  'operator/OperatorConsole.tsx',
  'operator/Panels.tsx',
  'operator/ReviewPanel.tsx',
  'operator/error.ts',
  'operator/index.ts',
  'operator/model.ts',
  'operator/types.ts',
  'shared-run/model.ts',
  'shared-run/scoped.tsx',
  'shared-run/submissions.ts',
];
const modules = new Set(
  sources.flatMap((source) => [
    'dist/' + source.replace(/\.tsx?$/, '.js'),
    'dist/' + source.replace(/\.tsx?$/, '.d.ts'),
  ]),
);

const styles = {
  'styles.css': 'styles.css',
  'operator.css': 'operator/operator.css',
  'scoped.css': 'shared-run/shared-run.css',
};
const assets = {
  'inter-tight-latin.woff2': 'docs/landing/assets/inter-tight-latin.woff2',
  'archivo-apostrophe.woff2': 'docs/landing/assets/archivo-apostrophe.woff2',
  'instrument-sans-latin.woff2': 'apps/web/src/shared-run/brand/instrument-sans-latin.woff2',
  'space-grotesk-latin.woff2': 'apps/web/src/shared-run/brand/space-grotesk-latin.woff2',
  'mark.svg': 'docs/landing/assets/mark.svg',
  'Inter-Tight-OFL.txt': 'docs/landing/assets/Inter-Tight-OFL.txt',
  'Archivo-OFL.txt': 'docs/landing/assets/Archivo-OFL.txt',
  'InstrumentSans-OFL.txt': 'apps/web/src/shared-run/brand/InstrumentSans-OFL.txt',
  'SpaceGrotesk-OFL.txt': 'apps/web/src/shared-run/brand/SpaceGrotesk-OFL.txt',
};
const files = [
  ...modules,
  ...Object.keys(styles).map((style) => 'dist/' + style),
  ...Object.keys(assets).map((asset) => 'dist/assets/' + asset),
  'dist/styles.d.ts',
  'NOTICE.md',
].sort();

const clientExports = [
  "export { AgentSessionController } from './controller.ts';",
  "export type { AgentState, AgentPhase } from './controller.ts';",
  "export { createHttpClient, ApiError } from './api.ts';",
  "export { createBrowserSessionStorage } from './storage.ts';",
  "export { parseEventStream, streamTurnEvents, StreamError } from './sse.ts';",
  "export { applyToolEvent, restoreToolCards, restorePublicTool, parseToolResult } from './tool-events.ts';",
  "export type * from './types.ts';",
].join('\n');

const external = new Set([
  'react',
  'react/jsx-runtime',
  '@isntltd/contracts',
  '@isntltd/contracts/routed-result',
  '@isntltd/contracts/shared-run',
]);

function exportsFor(name) {
  return { types: './dist/' + name + '.d.ts', import: './dist/' + name + '.js' };
}

function manifestFor(version) {
  return {
    name: '@isntltd/react',
    version,
    description: "React workspaces and clients for Isn't Agent",
    type: 'module',
    types: './dist/index.d.ts',
    exports: {
      '.': exportsFor('index'),
      './client': exportsFor('client/index'),
      './operator': exportsFor('operator/index'),
      './scoped': exportsFor('shared-run/scoped'),
      ...Object.fromEntries(
        Object.keys(styles).map((style) => [
          './' + style,
          { types: './dist/styles.d.ts', default: './dist/' + style },
        ]),
      ),
    },
    files,
    sideEffects: ['**/*.css'],
    dependencies: { '@isntltd/contracts': version },
    peerDependencies: { react: '^19.2.0', 'react-dom': '^19.2.0' },
    license: 'MIT',
    author: "Isn't Limited",
    homepage: 'https://isnt.ltd/isnt-agent/',
    repository: {
      type: 'git',
      url: 'git+https://github.com/isnt-ltd/isnt-agent.git',
      directory: 'distribution/react',
    },
    bugs: { url: 'https://github.com/isnt-ltd/isnt-agent/issues' },
    publishConfig: { access: 'public' },
  };
}

async function sourceOverrides() {
  // The web app houses the shared error with the mock adapter. Keep the error for real
  // host clients and exclude the adapter and its fixtures from the public module graph.
  const mockPath = join(web, 'operator/mock-client.ts');
  const mockText = await readFile(mockPath, 'utf8');
  const mock = ts.createSourceFile(mockPath, mockText, ts.ScriptTarget.Latest, true);
  const error = mock.statements.find(
    (node) => ts.isClassDeclaration(node) && node.name?.text === 'OperatorError',
  );
  if (!error) throw new Error('Could not find OperatorError in the web workspace');
  const overrides = new Map([
    [join(web, 'operator/error.ts'), error.getText(mock)],
    [join(web, 'client/index.ts'), clientExports],
  ]);
  for (const name of ['operator/index.ts', 'operator/ReviewPanel.tsx']) {
    const file = join(web, name);
    const source = await readFile(file, 'utf8');
    if (!source.includes("'./mock-client.ts'")) {
      throw new Error('Could not find the operator error import in ' + name);
    }
    overrides.set(
      file,
      source
        .replace('createMockOperatorClient, OperatorError', 'OperatorError')
        .replace("'./mock-client.ts'", "'./error.ts'"),
    );
  }
  // Preserve the scoped workspace helpers while leaving the standalone inspector
  // and reference-page form out of the npm package.
  const scopedHelpers = ['validRunId', 'refusalLabel', 'replayLabel'];
  const modelFile = join(web, 'shared-run/model.ts');
  const model = ts.createSourceFile(
    modelFile,
    await readFile(modelFile, 'utf8'),
    ts.ScriptTarget.Latest,
  );
  const scopedModel = model.statements.filter((node) => {
    if (ts.isFunctionDeclaration(node)) return scopedHelpers.includes(node.name?.text);
    return (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some((declaration) =>
        scopedHelpers.includes(declaration.name.getText(model)),
      )
    );
  });
  if (scopedModel.length !== scopedHelpers.length) throw new Error('Missing scoped model helper');
  overrides.set(
    modelFile,
    "import type { ScopedRunEventData } from '@isnt/contracts/shared-run';\n" +
      scopedModel.map((node) => node.getText(model)).join('\n'),
  );
  const submissionsFile = join(web, 'shared-run/submissions.ts');
  const submissionsSource = await readFile(submissionsFile, 'utf8');
  const submissions = ts.createSourceFile(
    submissionsFile,
    submissionsSource,
    ts.ScriptTarget.Latest,
  );
  const example = submissions.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'regionExample',
  );
  if (!example) throw new Error('Could not find the scoped reference-page form');
  overrides.set(
    submissionsFile,
    submissionsSource.slice(0, example.getFullStart()) + submissionsSource.slice(example.end),
  );
  return overrides;
}

function checkDiagnostics(diagnostics) {
  if (diagnostics.length) {
    throw new Error(
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => repo,
        getNewLine: () => '\n',
      }),
    );
  }
}

function rewriteImports(file, source) {
  const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(
    source,
    true,
    true,
  );
  if (referencedFiles.length || typeReferenceDirectives.length) {
    throw new Error('Unexpected reference in ' + file);
  }
  for (const { fileName, pos } of importedFiles.reverse()) {
    const specifier = fileName
      .replace(/^@isnt\/contracts(?=\/|$)/, '@isntltd/contracts')
      .replace(/\.tsx?$/, '.js');
    const target = posix.join(posix.dirname(file), specifier);
    if (!(external.has(specifier) || (specifier.startsWith('.') && modules.has(target)))) {
      throw new Error('Unexpected import in ' + file + ': ' + fileName);
    }
    if (specifier !== fileName) {
      const start = pos + 1;
      const end = start + fileName.length;
      if (source.slice(start, end) !== fileName) {
        throw new Error('Could not rewrite import in ' + file + ': ' + fileName);
      }
      source = source.slice(0, start) + specifier + source.slice(end);
    }
  }
  return source;
}

async function compile(stage) {
  const config = ts.readConfigFile(join(web, '../tsconfig.json'), ts.sys.readFile);
  if (config.error) checkDiagnostics([config.error]);
  const { options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(web), {
    rootDir: web,
    outDir: join(stage, 'dist'),
    noEmit: false,
    declaration: true,
    rewriteRelativeImportExtensions: true,
  });
  checkDiagnostics(errors);

  const host = ts.createCompilerHost(options);
  const { readFile: readSource, fileExists: exists, getSourceFile: getSource } = host;
  const overrides = await sourceOverrides();
  host.getCurrentDirectory = () => repo;
  host.readFile = (file) => overrides.get(file) ?? readSource(file);
  host.fileExists = (file) => overrides.has(file) || exists(file);
  host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) =>
    overrides.has(file)
      ? ts.createSourceFile(file, overrides.get(file), languageVersion)
      : getSource(file, languageVersion, onError, shouldCreateNewSourceFile);

  const program = ts.createProgram(
    sources.map((source) => join(web, source)),
    options,
    host,
  );
  checkDiagnostics(ts.getPreEmitDiagnostics(program));
  const output = new Map();
  const result = program.emit(undefined, (path, source) => {
    const file = relative(stage, path).split('\\').join('/');
    if (!modules.has(file)) throw new Error('Unexpected compiler output: ' + file);
    output.set(file, rewriteImports(file, source));
  });
  checkDiagnostics(result.diagnostics);
  if (result.emitSkipped || output.size !== modules.size) {
    throw new Error('TypeScript did not emit the expected React package files');
  }
  return output;
}

async function copyStyles(stage) {
  for (const [name, original] of Object.entries(styles)) {
    const source = await readFile(join(web, original), 'utf8');
    const assetBase = dirname(join(web, original));
    const css = source.replace(/url\((['"]?)([^)'"]+)\1\)/g, (_, quote, url) => {
      const localPath = url.replace(/\?no-inline$/, '');
      const name = posix.basename(localPath);
      if (
        !Object.hasOwn(assets, name) ||
        resolve(assetBase, localPath) !== join(repo, assets[name])
      ) {
        throw new Error('Unexpected asset in ' + original + ': ' + url);
      }
      return 'url(' + quote + './assets/' + name + quote + ')';
    });
    await writeFile(join(stage, 'dist', name), css);
  }
  await writeFile(join(stage, 'dist/styles.d.ts'), 'export {};\n');
  await mkdir(join(stage, 'dist/assets'));
  for (const [name, original] of Object.entries(assets)) {
    await copyFile(join(repo, original), join(stage, 'dist/assets', name));
  }
}

export async function buildReact(packagesDir, version) {
  if (!isAbsolute(packagesDir)) throw new Error('React package staging parent must be absolute');
  const stage = join(packagesDir, 'react');
  const manifest = manifestFor(version);
  const output = await compile(stage);

  await mkdir(stage);
  try {
    for (const [file, source] of output) {
      const path = join(stage, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
    }
    await copyStyles(stage);
    for (const file of ['README.md', 'NOTICE.md']) {
      await copyFile(new URL(file, import.meta.url), join(stage, file));
    }
    await copyFile(join(repo, 'LICENSE'), join(stage, 'LICENSE'));
    await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return manifest;
}
