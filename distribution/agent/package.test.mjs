import { version } from '../version.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import * as source from '../../packages/routing/src/index.ts';

const build = fileURLToPath(new URL('./build.mjs', import.meta.url));
const tsc = fileURLToPath(import.meta.resolve('typescript/lib/tsc.js'));

test('packs and runs the routing SDK in a standalone Node and TypeScript project', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'isnt-agent-npm-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const stage = join(temp, 'staged agent');
  const consumer = join(temp, 'consumer');
  const options = { cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
  const node = (args, cwd = temp) => execFileSync(process.execPath, args, { ...options, cwd });
  const npm = (args, cwd = temp) =>
    execFileSync(
      'npm',
      [...args, '--offline', '--ignore-scripts', '--cache', join(temp, 'cache')],
      {
        ...options,
        cwd,
      },
    );

  node([build, stage]);
  const manifest = await readFile(join(stage, 'package.json'), 'utf8');
  const metadata = JSON.parse(manifest);
  assert.equal(metadata.name, '@isntltd/agent');
  assert.equal(metadata.version, version);
  assert.equal(metadata.publishConfig.access, 'public');
  assert.equal(metadata.license, 'MIT');
  assert.equal(metadata.dependencies, undefined);
  assert.equal(metadata.scripts, undefined);
  assert.throws(() => node([build, stage]), { stderr: /EEXIST/ });
  assert.equal(await readFile(join(stage, 'package.json'), 'utf8'), manifest);

  const [tarball] = JSON.parse(npm(['pack', stage, '--json']));
  const inventory = tarball.files.map(({ path }) => path).sort();
  assert.deepEqual(inventory, ['LICENSE', 'README.md', 'package.json', ...metadata.files].sort());
  assert.ok(metadata.files.every((file) => /^dist\/[a-z]+\.(d\.ts|js)$/.test(file)));
  await mkdir(consumer);
  await writeFile(join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  npm(['install', '--no-audit', '--no-fund', join(temp, tarball.filename)], consumer);

  const installed = join(consumer, 'node_modules', '@isntltd', 'agent');
  assert.deepEqual(
    await readFile(join(installed, 'LICENSE')),
    await readFile(new URL('../../LICENSE', import.meta.url)),
  );
  const readme = await readFile(join(installed, 'README.md'), 'utf8');
  const example = readme.match(/```js\n([\s\S]+?)\n```/);
  assert.ok(example, 'The installed README must have a runnable JavaScript example');
  await writeFile(join(consumer, 'example.mjs'), example[1]);
  assert.match(
    node(['--no-experimental-strip-types', 'example.mjs'], consumer),
    /Synthetic mock response/,
  );

  await writeFile(
    join(consumer, 'runtime.mjs'),
    `import assert from 'node:assert/strict';
import * as sdk from '@isntltd/agent';
const { DeterministicMockAdapter, LOCAL_POLICY, MOCK_CATALOG, MemoryRoutingJournal,
  createResponsesHttpTransport, runRoutedTurn } = sdk;
assert.deepEqual(Object.keys(sdk).sort(), ${JSON.stringify(Object.keys(source).sort())});
assert.throws(() => import.meta.resolve('@isntltd/agent/dist/index.js'), {
  code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
});
const collect = (options) => Array.fromAsync(runRoutedTurn(options));
const options = {
  input: { turnId: 'npm-smoke', messages: [{ role: 'user', content: 'Example', dataClass: 'synthetic' }] },
  policy: LOCAL_POLICY, catalog: MOCK_CATALOG, adapters: [new DeterministicMockAdapter()],
  journal: new MemoryRoutingJournal(),
};
const events = await collect(options);
assert.equal(events[0].type, 'route');
assert.equal(events.at(-1).type, 'completed');
assert.deepEqual(await collect({ ...options, adapters: [], afterSequence: 1 }), events.slice(1));
const denied = { ...options.input, turnId: 'denied', messages: [
  { role: 'user', content: 'Synthetic denial fixture', dataClass: 'restricted' },
] };
await assert.rejects(collect({ ...options, input: denied }), { code: 'data_class_denied' });
assert.equal(await options.journal.read(denied.turnId), undefined);
assert.throws(() => createResponsesHttpTransport({
  endpoint: 'https://other.example.com/v1/responses',
  allowedOrigin: 'https://service.example.com',
}), { code: 'provider_endpoint_denied' });
`,
  );
  node(['--no-experimental-strip-types', 'runtime.mjs'], consumer);

  await writeFile(
    join(consumer, 'types.ts'),
    `import { runRoutedTurn } from '@isntltd/agent';
import type { ChatRequest, HttpTransportTiming, RoutedEvent, RunTurnOptions } from '@isntltd/agent';
export async function* events(options: RunTurnOptions): AsyncGenerator<RoutedEvent> {
  yield* runRoutedTurn(options);
}
export type TransportFixture = Pick<ChatRequest, 'model'> & Pick<HttpTransportTiming, 'elapsedMs'>;
// @ts-expect-error A routed turn requires input, policy, catalog, adapters and a journal.
runRoutedTurn({});
`,
  );
  node(
    [tsc, '--noEmit', '--strict', '--module', 'NodeNext', '--target', 'ES2022', 'types.ts'],
    consumer,
  );
});
