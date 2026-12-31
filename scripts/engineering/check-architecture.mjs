import { readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const boundaries = {
  'apps/server': ['@isnt/contracts', '@isnt/routing', '@isnt/telemetry', '@isnt/tools'],
  'apps/web': ['@isnt/contracts', '@isnt/web'],
  'packages/cli': ['@isnt/contracts'],
  'packages/contracts': [],
  'packages/evals': ['@isnt/contracts'],
  'packages/routing': [],
  'packages/telemetry': [],
  'packages/tools': [],
};
const browserSafe = new Set(['apps/web', 'packages/contracts']);
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/;

function* sourceFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (sourceExtension.test(entry.name)) yield path;
  }
}

export function moduleReferences(source, path) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const references = [];
  function visit(node) {
    let target;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      target = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      target = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      target = node.argument.literal;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      target = node.arguments[0];
    }
    if (target && ts.isStringLiteralLike(target)) {
      references.push({
        specifier: target.text,
        line: file.getLineAndCharacterOfPosition(target.getStart()).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return references;
}

export function boundaryViolation(workspace, path, specifier, repository = root) {
  if (browserSafe.has(workspace) && isBuiltin(specifier)) {
    return 'Browser and shared contracts may not import Node built-ins';
  }
  if (specifier.startsWith('.')) {
    const workspacePath = resolve(repository, workspace);
    const target = relative(workspacePath, resolve(dirname(path), specifier));
    if (target === '..' || target.startsWith(`..${sep}`))
      return 'Use the public workspace package instead of a cross-workspace relative path';
  }
  if (specifier.startsWith('@isnt/')) {
    const packageName = specifier.split('/').slice(0, 2).join('/');
    if (!boundaries[workspace].includes(packageName))
      return `Forbidden dependency on ${packageName}; preserve the documented component boundary`;
  }
  return undefined;
}

export function checkArchitecture(repository = root) {
  const discovered = ['apps', 'packages'].flatMap((parent) =>
    readdirSync(join(repository, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`),
  );
  const errors = [];
  for (const workspace of discovered) {
    if (!Object.hasOwn(boundaries, workspace)) {
      errors.push(`${workspace}: establish an explicit dependency boundary for new workspaces`);
      continue;
    }
    const manifest = JSON.parse(readFileSync(join(repository, workspace, 'package.json'), 'utf8'));
    for (const specifier of [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]) {
      const violation = boundaryViolation(
        workspace,
        join(repository, workspace, 'package.json'),
        specifier,
        repository,
      );
      if (violation) errors.push(`${workspace}/package.json: ${specifier}: ${violation}`);
    }
    for (const path of sourceFiles(join(repository, workspace, 'src'))) {
      for (const { specifier, line } of moduleReferences(readFileSync(path, 'utf8'), path)) {
        const violation = boundaryViolation(workspace, path, specifier, repository);
        if (violation)
          errors.push(`${relative(repository, path)}:${line}: ${specifier}: ${violation}`);
      }
    }
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkArchitecture();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Workspace architecture boundaries passed.');
  }
}
