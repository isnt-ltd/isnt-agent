import { test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generate, createManifest, generateSource } from './generate.js';
test('all module combinations are represented and generation refuses overwrite', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'isnt-cli-'));
  try {
    for (const chat of [true, false])
      for (const review of [true, false]) {
        const path = join(temp, `${chat}-${review}`);
        await generate(path, { name: 'synthetic-agent', chat, review });
        expect(
          JSON.parse(await readFile(join(path, 'agent.config.json'), 'utf8')).features,
        ).toEqual({ chat, review, tools: true });
        expect(await readFile(join(path, '.env.example'), 'utf8')).toContain(
          'REVIEW_ENABLED=' + review,
        );
        expect(await readFile(join(path, 'README.md'), 'utf8')).toContain('opt-in --source option');
        await expect(lstat(join(path, 'package.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(generate(path, { name: 'other', chat, review })).rejects.toThrow();
      }
    expect(() => createManifest({ name: '../../unsafe', chat: true, review: true })).toThrow();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('tools can be disabled independently', () => {
  expect(
    createManifest({ name: 'no-tools', chat: true, review: true, tools: false }).features.tools,
  ).toBe(false);
});

const fixtureFiles = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'runtime-fixture/LICENSE',
  'package.json',
  'package-lock.json',
  'runtime-fixture/package.json',
  'runtime-fixture/package-lock.json',
  'runtime-fixture/tsconfig.json',
  'runtime-fixture/run-service/tsconfig.json',
  'runtime-fixture/run-service/src/main.ts',
  'runtime-fixture/src/worker.ts',
  'apps/web/shared-run.html',
  'apps/web/src/shared-run/scoped.tsx',
  'apps/web/vite.config.ts',
  'packages/contracts/src/shared-run.mjs',
  'scripts/scoped-browser.mjs',
  'scripts/verify-scoped-runs.mjs',
  'runtime-fixture/run-service/test/scoped-quality-observation.ts',
  'runtime-fixture/quality/scoped/manifest.json',
  'runtime-fixture/quality/scoped/manifest.lock.json',
  'runtime-fixture/quality/scoped/assertions.mjs',
  'runtime-fixture/quality/scoped/gate.mjs',
  'runtime-fixture/quality/scoped/test/gate.test.mjs',
];
async function write(root: string, path: string, content: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
async function fixture(root: string) {
  await mkdir(root);
  execFileSync('git', ['-C', root, 'init', '--quiet', '--template=']);
  await write(root, '.gitignore', 'dist/\nnode_modules/\n.artifacts/\n.env\n');
  for (const path of fixtureFiles) await write(root, path, 'fixture ' + path + '\n');
  execFileSync('git', ['-C', root, 'add', '.']);
}
const sourceOptions = { name: 'generated-agent', chat: false, review: false, tools: false };

test('source mode copies current tracked and unignored source, both lockfiles and safe manifest examples', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'isnt-scaffold-'));
  try {
    const root = join(temp, 'source');
    const target = join(temp, 'output');
    await fixture(root);
    await write(root, 'apps/web/src/shared-run/scoped.tsx', 'current local edit');
    await write(root, 'apps/web/src/extra.ts', 'current untracked source');
    await write(root, 'apps/web/src/privateer.ts', 'ordinary source name');
    await write(root, 'apps/web/src/captureless.ts', 'ordinary source name');
    const engineeringFiles = [
      '.prettierignore',
      '.prettierrc.json',
      'AGENTS.md',
      'CONTRIBUTING.md',
      'SECURITY.md',
      'packages/cli/src/developer.ts',
      'runtime-fixture/run-service/src/application.ts',
      'runtime-fixture/run-service/src/examples/region-agent.ts',
      'docs/developers/quickstart.md',
      'docs/developers/application-sdk.md',
    ];
    for (const path of engineeringFiles) await write(root, path, 'engineering ' + path);
    const landingAssets = [
      'docs/landing/assets/mark.svg',
      'docs/landing/assets/archivo-apostrophe.woff2',
      'docs/landing/assets/ibm-plex-mono-regular-latin.woff2',
      'docs/landing/assets/inter-tight-latin.woff2',
      'docs/landing/assets/Archivo-OFL.txt',
      'docs/landing/assets/IBMPlexMono-OFL.txt',
      'docs/landing/assets/Inter-Tight-OFL.txt',
      'apps/web/src/shared-run/brand/instrument-sans-latin.woff2',
      'apps/web/src/shared-run/brand/space-grotesk-latin.woff2',
      'apps/web/src/shared-run/brand/InstrumentSans-OFL.txt',
      'apps/web/src/shared-run/brand/SpaceGrotesk-OFL.txt',
    ];
    for (const path of landingAssets) await write(root, path, 'reviewed landing asset ' + path);
    const excluded = [
      '.env',
      '.env.example',
      '.github/workflows/release.yml',
      '.agents/private.json',
      '.agents/policy.json',
      'agents/example/server.ts',
      'deploy/example.yaml',
      'foundation/evidence.json',
      '.artifacts/collected.json',
      'apps/web/dist/tracked.js',
      'apps/web/node_modules/installed.js',
      'packages/evals/public-summary/holdout/fixtures.jsonl',
      'packages/evals/public-summary/capture-holdout.mjs',
      'runtime-fixture/quality/operator/capture.mjs',
      'scripts/capture-operator-foundation.mjs',
      'packages/evals/holdout.jsonl',
      'packages/evals/Oracle.jsonl',
      'packages/evals/Private-notes.md',
      'packages/evals/notes.private.md',
      'packages/evals/holdouts-v2/cases.json',
      'runtime-fixture/quality/Capture_results.json',
      'docs/private notes.md',
      'docs/cases.oracle.json',
      'docs/landing/assets/unreviewed.svg',
      'docs/landing/assets/unreviewed.woff2',
      'docs/landing/assets/unreviewed.txt',
      'docs/other.woff2',
    ];
    for (const path of excluded) await write(root, path, 'not for export');
    execFileSync('git', ['-C', root, 'add', '-f', 'apps/web/dist/tracked.js']);
    const generated = await generateSource(target, sourceOptions, root);
    for (const path of fixtureFiles) {
      expect(await readFile(join(generated, path), 'utf8')).toBe(
        path === 'apps/web/src/shared-run/scoped.tsx'
          ? 'current local edit'
          : 'fixture ' + path + '\n',
      );
    }
    for (const path of landingAssets) {
      expect(await readFile(join(generated, path), 'utf8')).toBe('reviewed landing asset ' + path);
    }
    expect(await readFile(join(generated, 'apps/web/src/extra.ts'), 'utf8')).toBe(
      'current untracked source',
    );
    for (const path of excluded.filter((path) => path !== '.env.example')) {
      await expect(lstat(join(generated, path))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await expect(lstat(join(generated, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(join(generated, 'agent.config.json'), 'utf8'))).toMatchObject({
      name: 'generated-agent',
      features: { chat: false, review: false, tools: false },
    });
    expect(await readFile(join(generated, '.env.example'), 'utf8')).not.toContain('not for export');
    expect(await readFile(join(generated, '.env.example'), 'utf8')).not.toMatch(/^DATABASE_URL=/m);
    const readme = await readFile(join(generated, 'README.md'), 'utf8');
    expect(readme).toContain('[MIT notice](LICENSE)');
    expect(readme).toContain('npm ci --prefix runtime-fixture');
    expect(readme).toContain('docs/developers/quickstart.md');
    expect(readme).toContain('docs/developers/application-sdk.md');
    expect(readme).toContain('npm run agent -- doctor');
    expect(readme).not.toContain('docker compose up --build');
    expect(readme).toContain('runtime-fixture/run-service/README.md#use-the-scoped-browser-page');
    expect(readme).toContain('runtime-fixture/run-service/REPORT_MODULES.md');
    expect(readme).toContain('runtime-fixture/run-service/REVIEWED_CAPABILITIES.md');
    expect(readme).toContain('test:scoped-runs -- --quality-out');
    expect(readme).toContain('cannot be used unchanged');
    expect((await lstat(generated)).mode & 0o777).toBe(0o700);
    const manifest = JSON.parse(await readFile(join(generated, 'source-manifest.json'), 'utf8'));
    expect(manifest.version).toBe(1);
    const manifestPaths = manifest.files.map((file: { path: string }) => file.path);
    expect(manifestPaths).toEqual(
      [
        ...fixtureFiles,
        ...engineeringFiles,
        ...landingAssets,
        '.gitignore',
        'apps/web/src/extra.ts',
        'apps/web/src/privateer.ts',
        'apps/web/src/captureless.ts',
      ].sort(),
    );
    for (const file of manifest.files) {
      expect(file.sha256).toBe(
        createHash('sha256')
          .update(await readFile(join(generated, file.path)))
          .digest('hex'),
      );
    }
    await expect(generateSource(target, sourceOptions, root)).rejects.toMatchObject({
      code: 'EEXIST',
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('source export refuses symlinks and potential credential files before creating the target', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'isnt-scaffold-denial-'));
  try {
    const root = join(temp, 'source');
    const target = join(temp, 'output');
    await fixture(root);
    await write(root, 'apps/web/src/credentials.json', 'sensitive example');
    await expect(generateSource(target, sourceOptions, root)).rejects.toThrow(
      'Potential credential',
    );
    await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await rm(join(root, 'apps/web/src/credentials.json'));
    await write(root, 'apps/web/src/private-key.pem', 'sensitive example');
    await expect(generateSource(target, sourceOptions, root)).rejects.toThrow(
      'Potential credential',
    );
    await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await rm(join(root, 'apps/web/src/private-key.pem'));
    await symlink(join(temp, 'external.ts'), join(root, 'apps/web/src/linked.ts'));
    await expect(generateSource(target, sourceOptions, root)).rejects.toThrow('refuses symlinks');
    await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      generateSource(join(root, 'apps/web/new-app'), sourceOptions, root),
    ).rejects.toThrow('outside');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
