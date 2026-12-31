import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { boundaryViolation, checkArchitecture, moduleReferences } from './check-architecture.mjs';

test('current workspace source and declarations follow the boundary graph', () => {
  assert.deepEqual(checkArchitecture(), []);
});

test('module references include imports, re-exports, type imports and literal runtime imports', () => {
  const source = [
    "import type { X } from '@isnt/contracts';",
    "export { X } from '@isnt/routing';",
    "type Y = import('@isnt/tools').Y;",
    "await import('@isnt/telemetry');",
    "require('node:fs');",
    "// import '@isnt/irrelevant';",
  ].join('\n');
  assert.deepEqual(moduleReferences(source, 'source.ts'), [
    { specifier: '@isnt/contracts', line: 1 },
    { specifier: '@isnt/routing', line: 2 },
    { specifier: '@isnt/tools', line: 3 },
    { specifier: '@isnt/telemetry', line: 4 },
    { specifier: 'node:fs', line: 5 },
  ]);
});

test('rejects server imports from the browser and private cross-workspace paths', () => {
  const path = resolve('apps/web/src/client.ts');
  assert.match(boundaryViolation('apps/web', path, '@isnt/server'), /Forbidden dependency/);
  assert.match(boundaryViolation('apps/web', path, 'node:fs'), /Node built-ins/);
  assert.match(boundaryViolation('apps/web', path, 'fs'), /Node built-ins/);
  assert.match(boundaryViolation('apps/web', path, '../../server/src/main.ts'), /cross-workspace/);
  assert.equal(boundaryViolation('apps/web', path, '@isnt/contracts/shared-run'), undefined);
  assert.equal(boundaryViolation('apps/web', path, './client/api.ts'), undefined);
});
