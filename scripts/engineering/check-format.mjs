import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { getFileInfo } from 'prettier';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Compare recorded bytes, independent of branch history and in exported source scaffolds.
const baseline = JSON.parse(
  readFileSync(new URL('./format-baseline.json', import.meta.url), 'utf8'),
);
const gitRoot = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' });
const isCheckout = gitRoot.status === 0 && resolve(gitRoot.stdout.trim()) === resolve(root);
const gitFiles = isCheckout
  ? spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
    })
  : null;
if (gitFiles && gitFiles.status !== 0) throw new Error('Unable to inventory repository files');
const changed = gitFiles
  ? gitFiles.stdout.split('\0').filter(Boolean)
  : globSync(
      [
        '*',
        '.prettierrc.json',
        '.github/**/*',
        '{apps,packages,docs,scripts,foundation,runtime-fixture}/**/*',
      ],
      {
        cwd: root,
        exclude: [
          '**/node_modules/**',
          '**/dist/**',
          '**/operator-dist/**',
          '**/shared-dist/**',
          '**/coverage/**',
          '**/.artifacts/**',
        ],
      },
    );
const files = [];
for (const path of [...new Set(changed)].sort()) {
  const absolute = resolve(root, path);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
  if (!/\.(?:[cm]?[jt]sx?|json|ya?ml|md|css|html)$/.test(path)) continue;
  if (
    /(^|\/)package-lock\.json$/.test(path) ||
    path.startsWith('.agents/') ||
    path === 'source-manifest.json'
  )
    continue;
  const info = await getFileInfo(absolute, { ignorePath: resolve(root, '.prettierignore') });
  if (!info.ignored && info.inferredParser) {
    const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    if (baseline[path] !== hash) files.push(path);
  }
}
if (files.length) {
  const result = spawnSync(
    process.execPath,
    [
      resolve(root, 'node_modules/prettier/bin/prettier.cjs'),
      process.argv.includes('--write') ? '--write' : '--check',
      '--',
      ...files,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  process.exitCode = result.status ?? 1;
} else {
  console.log('No changed files need formatting.');
}
