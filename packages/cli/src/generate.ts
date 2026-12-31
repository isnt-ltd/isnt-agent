import { COPYFILE_EXCL } from 'node:constants';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentManifest } from '@isnt/contracts';

export interface GenerateOptions {
  name: string;
  chat: boolean;
  review: boolean;
  tools?: boolean;
}
export function createManifest(options: GenerateOptions): AgentManifest {
  if (typeof options.name !== 'string' || !/^[a-z][a-z0-9-]{0,62}$(?![\s\S])/.test(options.name))
    throw new Error(
      'Name must be lowercase letters, numbers and hyphens, starting with a letter (max 63).',
    );
  if (
    typeof options.chat !== 'boolean' ||
    typeof options.review !== 'boolean' ||
    (options.tools !== undefined && typeof options.tools !== 'boolean')
  )
    throw new Error('Feature flags must be boolean.');
  return {
    schemaVersion: 1,
    name: options.name,
    features: { chat: options.chat, review: options.review, tools: options.tools ?? true },
    runtime: { provider: 'local', persistence: 'postgres' },
  };
}
/** Generate a configuration bundle. Refuse overwrites and keep code generation explicit. */
export async function generate(destination: string, options: GenerateOptions): Promise<string> {
  const manifest = createManifest(options);
  const target = resolve(destination);
  await mkdir(target); // intentionally fails if any destination already exists
  await writeFile(resolve(target, 'agent.config.json'), JSON.stringify(manifest, null, 2) + '\n', {
    flag: 'wx',
  });
  await writeFile(
    resolve(target, '.env.example'),
    `CHAT_ENABLED=${manifest.features.chat}\nREVIEW_ENABLED=${manifest.features.review}\nVITE_CHAT_ENABLED=${manifest.features.chat}\nTOOLS_ENABLED=${manifest.features.tools}\nVITE_TOOLS_ENABLED=${manifest.features.tools}\n`,
    { flag: 'wx' },
  );
  await writeFile(
    resolve(target, 'README.md'),
    `# ${manifest.name}\n\nConfiguration bundle for Isn't Agent. This does not copy the starter's source or install dependencies.\n\nCopy agent.config.json to the existing starter root and apply the flags in .env.example to its environment. Rebuild the web app when changing VITE_CHAT_ENABLED or VITE_TOOLS_ENABLED.\n\nchat=false hides the teaching composer after the web rebuild and disables teaching chat submissions. Session history remains readable. The separate scoped service provides headless admission. review=false disables the teaching demo review gate; scoped authorization and review continue to apply.\n\nThe backend reads the root agent.config.json, with CHAT_ENABLED and REVIEW_ENABLED environment overrides. The web build reads VITE_CHAT_ENABLED. Use the opt-in --source option from the framework checkout to generate a runnable local source scaffold.\n`,
    { flag: 'wx' },
  );
  return target;
}

const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const rootFiles = new Set([
  '.dockerignore',
  '.gitignore',
  '.nvmrc',
  'Dockerfile',
  'nginx.conf',
  '.prettierignore',
  '.prettierrc.json',
  'AGENTS.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.base.json',
  'compose.yaml',
  'compose.run-service.yaml',
  'compose.runtime.yaml',
  'compose.telemetry.yaml',
]);
const workspaceRoots = new Set([
  'apps/server',
  'apps/web',
  'packages/cli',
  'packages/contracts',
  'packages/evals',
  'packages/routing',
  'packages/telemetry',
  'packages/tools',
]);
const runtimeRoots = new Set([
  'src',
  'run-service',
  'test',
  'scripts',
  'operator',
  'histories',
  'observability',
  'quality',
]);
const runtimeFiles = new Set([
  '.dockerignore',
  '.gitignore',
  'Dockerfile',
  'README.md',
  'LICENSE',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.release.json',
  'compose.operator.yaml',
  'compose.telemetry.yaml',
  'boundary-fix-verification.md',
]);
const sourceExtensions = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.js',
  '.jsx',
  '.mjs',
  '.json',
  '.jsonl',
  '.css',
  '.html',
  '.md',
  '.sql',
  '.yaml',
  '.yml',
  '.png',
]);
// Preserve the checked-in branded web assets and their font licenses.
const landingAssets = new Set([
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
]);
const requiredSource = [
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

function git(root: string, args: string[], input?: string, allowNoMatch = false): string {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(allowNoMatch && result.status === 1))
    throw new Error('Source export requires a readable Git checkout: ' + args[0]);
  return result.stdout;
}

function safeRelative(path: string): string[] {
  const parts = path.split('/');
  if (
    !path ||
    isAbsolute(path) ||
    path.includes('\\') ||
    parts.some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('Unsafe source path: ' + path);
  return parts;
}

function sourceCandidate(path: string): boolean {
  const parts = safeRelative(path);
  if (parts.length === 1) return rootFiles.has(path);
  const allowed =
    workspaceRoots.has(parts.slice(0, 2).join('/')) ||
    ['docs', 'scripts'].includes(parts[0]!) ||
    (parts[0] === 'runtime-fixture' &&
      (runtimeRoots.has(parts[1]!) || (parts.length === 2 && runtimeFiles.has(parts[1]!))));
  if (!allowed) return false;
  if (
    parts.some((part) =>
      /^(?:\.git|\.artifacts|node_modules|dist|operator-dist|shared-dist|coverage|artifacts|logs|\.cache)$/i.test(
        part,
      ),
    )
  )
    return false;
  const file = parts.at(-1)!;
  if (/^\.env(?:\.|$)/.test(file)) {
    if (file === '.env.example') return false; // The generated root example is reconstructed.
    throw new Error('Potential credential file in source paths: ' + path);
  }
  if (
    parts.some((part) =>
      /(?:^|[._-])(?:secrets?|credentials?|private[-_]key|api[-_]key|access[-_]token|service[-_]account)(?:[._-]|$)/i.test(
        part,
      ),
    ) ||
    /\.(?:pem|key|p12|pfx|kdbx|sqlite|db)$/i.test(file)
  )
    throw new Error('Potential credential or local data file in source paths: ' + path);
  if (
    parts.some((part) =>
      /(?:^|[._\s-])(?:private|holdouts?|oracles?|captures?)(?:[._\s-]|$)/i.test(part),
    )
  )
    return false;
  return (
    path === 'runtime-fixture/LICENSE' ||
    ['.gitignore', '.dockerignore', 'Dockerfile'].includes(file) ||
    sourceExtensions.has(extname(file)) ||
    landingAssets.has(path)
  );
}

async function regularSource(root: string, path: string): Promise<boolean> {
  const parts = safeRelative(path);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) throw new Error('Source export refuses symlinks: ' + path);
      if (index === parts.length - 1) {
        if (!entry.isFile()) throw new Error('Source export requires a regular file: ' + path);
      } else if (!entry.isDirectory())
        throw new Error('Source export requires a real source directory: ' + path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; // A tracked file was deleted locally.
      throw error;
    }
  }
  return true;
}

/** Export current local source bytes; the CLI always uses its own checkout root. */
export async function generateSource(
  destination: string,
  options: GenerateOptions,
  checkout = sourceRoot,
): Promise<string> {
  const manifest = createManifest(options);
  if (typeof destination !== 'string' || !destination.trim())
    throw new Error('A new destination directory is required.');
  const root = await realpath(checkout);
  const gitRoot = await realpath(git(root, ['rev-parse', '--show-toplevel']).trim());
  if (gitRoot !== root) throw new Error('Source export must use the checkout root.');
  const target = resolve(destination);
  const targetParent = await realpath(dirname(target));
  const output = resolve(targetParent, basename(target));
  if (output === root) throw new Error('Source export requires a new directory.');
  const within = relative(root, output);
  if (
    !isAbsolute(within) &&
    !within.startsWith('..' + sep) &&
    within !== '..' &&
    (workspaceRoots.has(within.split(sep).slice(0, 2).join('/')) ||
      ['runtime-fixture', 'docs', 'scripts'].includes(within.split(sep)[0]!))
  )
    throw new Error('Source export destination must be outside the framework source directories.');
  const listed = [
    ...new Set(
      git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
        .split('\0')
        .filter(Boolean),
    ),
  ];
  const ignored = new Set(
    git(
      root,
      ['check-ignore', '--no-index', '-z', '--stdin'],
      listed.join('\0') + '\0',
      true,
    ).split('\0'),
  );
  const files: string[] = [];
  for (const path of listed.sort()) {
    if (ignored.has(path) || !sourceCandidate(path)) continue;
    if (await regularSource(root, path)) files.push(path);
  }
  for (const required of requiredSource) {
    if (!files.includes(required))
      throw new Error('Source export is missing required source: ' + required);
  }

  // Create only after the inventory and source boundaries pass. Never overwrite a destination.
  await mkdir(output, { mode: 0o700 });
  const copied: { path: string; sha256: string }[] = [];
  for (const path of files) {
    const dest = resolve(output, path);
    await mkdir(dirname(dest), { recursive: true });
    if (!(await regularSource(root, path)))
      throw new Error('Source changed during export: ' + path);
    await copyFile(resolve(root, path), dest, COPYFILE_EXCL);
    copied.push({
      path,
      sha256: createHash('sha256')
        .update(await readFile(dest))
        .digest('hex'),
    });
  }
  await writeFile(
    resolve(output, 'source-manifest.json'),
    JSON.stringify({ version: 1, files: copied }, null, 2) + '\n',
    { flag: 'wx' },
  );
  await writeFile(resolve(output, 'agent.config.json'), JSON.stringify(manifest, null, 2) + '\n', {
    flag: 'wx',
  });
  await writeFile(
    resolve(output, '.env.example'),
    `# Choose a separately prepared teaching database and local ports before use.
# DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<isolated-port>/<database>
# PORT=<isolated-port>
# HOST=127.0.0.1
CHAT_ENABLED=${manifest.features.chat}
REVIEW_ENABLED=${manifest.features.review}
VITE_CHAT_ENABLED=${manifest.features.chat}
TOOLS_ENABLED=${manifest.features.tools}
VITE_TOOLS_ENABLED=${manifest.features.tools}
TELEMETRY_ENABLED=false
`,
    { flag: 'wx' },
  );
  await writeFile(
    resolve(output, 'README.md'),
    `# ${manifest.name}

Local Isn't Agent source scaffold. The teaching server, shared scoped service,
web page and tests use the framework source and pinned root/runtime lockfiles.
The application name is configured in agent.config.json. Package names remain
stable so the lockfiles stay reproducible. Keep the [MIT notice](LICENSE) and
[third-party notices](THIRD_PARTY_NOTICES.md) when redistributing this source.

## Install local dependencies

With Node 24 or newer, run these commands from the scaffold root:

\`\`\`sh
npm ci
npm ci --prefix runtime-fixture
\`\`\`

## Engineering checks

Start with the [developer quickstart](docs/developers/quickstart.md) and
[application SDK](docs/developers/application-sdk.md). Run
npm run agent -- doctor to check the locally installed prerequisites.

Read AGENTS.md and CONTRIBUTING.md for the inherited engineering guidance. The
scaffold includes the local formatting, lint and architecture checks. Run
npm run format:check, npm run lint and npm run test:architecture from the root.
Initialize its own Git repository and configure its CI, reviews and release
policy for the deployment. Repository-specific GitHub workflows are excluded.

## Exercise the scoped service

Install local PostgreSQL utilities before running the isolated demo or HTTP
checks. For the browser check, provide an installed Playwright module and
compatible Chromium executable. See [the scoped browser walkthrough](runtime-fixture/run-service/README.md#use-the-scoped-browser-page)
for setup, temporary credentials and runtime boundaries.

\`\`\`sh
npm run demo:scoped-browser
npm run test:scoped-runs
npm run test:scoped-browser
\`\`\`

The browser demo uses controlled Temporal delivery and a disposable local
database and destination. The HTTP and browser checks exercise the scoped
service with synthetic data. To retain a versioned offline graded record from
the same scoped tests, use npm run test:scoped-runs -- --quality-out with a new
absolute report path outside the scaffold. Follow the guide for the separate live Temporal
topology. This scaffold carries no production release qualification.

To extend the shared runtime, start with [the application-builder guide](docs/building-agents.md),
[report modules](runtime-fixture/run-service/REPORT_MODULES.md), and
[reviewed capabilities](runtime-fixture/run-service/REVIEWED_CAPABILITIES.md).

## Teaching app and feature flags

The teaching app requires a separately prepared database, isolated ports and
its own Compose project before use. The copied Compose examples use fixed
project names and ports, so configure those for the new local topology before
starting it. Historical fixture commands in the copied documentation also
assume fixed project names, addresses and ports and cannot be used unchanged
in this scaffold. The disposable scoped browser launcher above prepares its
own database and temporary credentials.

The chat, review and tools flags in .env.example configure the teaching
surface only. They never disable scoped authorization, review or operation
policy. The source export itself requires a Git checkout of the framework.

The source scaffold includes synthetic code and test inputs. Dependencies,
generated output, collected evidence, private holdout and capture files,
credentials and Git metadata are excluded. Review local changes before sharing the export.
source-manifest.json lists the copied source paths and SHA-256 digests.
`,
    { flag: 'wx' },
  );
  return output;
}
