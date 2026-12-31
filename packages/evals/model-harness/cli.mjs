#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  ROOT,
  HARNESS_ROOT,
  OUTPUT_ROOT,
  privateJson,
  json,
  invariant,
  fixtureLock,
  loadFixtures,
  validateSuite,
  validateConfig,
  preflight,
  HarnessError,
  hash,
  promptfooDirectory,
} from './core.mjs';
import { compareResults, summarize } from './results.mjs';
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    suite: { type: 'string' },
    lock: { type: 'string' },
    config: { type: 'string' },
    recording: { type: 'string' },
    out: { type: 'string' },
    id: { type: 'string' },
    kind: { type: 'string' },
    baseline: { type: 'string' },
    candidate: { type: 'string' },
    live: { type: 'boolean' },
    'allow-protected': { type: 'boolean' },
    'retain-content': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
const command = positionals[0] ?? 'help';
const sample = resolve(HARNESS_ROOT, 'fixtures/smoke/suite.json'),
  sampleLock = resolve(HARNESS_ROOT, 'fixtures/smoke/1.0.0.lock.json');
const suitePath = resolve(values.suite ?? sample),
  lockPath = resolve(values.lock ?? sampleLock),
  configPath = resolve(values.config ?? resolve(HARNESS_ROOT, 'configs/replay.json'));
try {
  if (command === 'new') {
    invariant(
      values.out && values.id && ['text', 'image-text'].includes(values.kind ?? 'text'),
      'new_requires_id_and_out',
    );
    const kind = values.kind ?? 'text';
    const c = {
      id: values.id,
      version: '1.0.0',
      kind,
      classification: 'synthetic',
      critical: true,
      input: {
        text: 'Replace with a reviewed synthetic task.',
        ...(kind === 'image-text' ? { images: [{ path: 'image.png', mime: 'image/png' }] } : {}),
      },
      assertions: [
        { id: 'expected-output', type: 'equals', value: 'Replace with the expected answer.' },
      ],
    };
    const suite = validateSuite({ schemaVersion: 1, id: values.id, version: '1.0.0', cases: [c] });
    await privateJson(resolve(values.out), suite, { exclusive: true });
    console.log(JSON.stringify({ created: true, path: resolve(values.out), reviewRequired: true }));
  } else if (command === 'lock') {
    invariant(values.out, 'lock_requires_new_output_path');
    const lock = await fixtureLock(suitePath);
    await privateJson(resolve(values.out), lock, { exclusive: true });
    console.log(
      JSON.stringify({ locked: true, suiteHash: lock.suiteHash, path: resolve(values.out) }),
    );
  } else if (command === 'verify') {
    const f = await loadFixtures(suitePath, lockPath);
    console.log(
      JSON.stringify({
        verified: true,
        suiteId: f.suite.id,
        version: f.suite.version,
        cases: f.suite.cases.length,
        suiteHash: f.lock.suiteHash,
      }),
    );
  } else if (command === 'doctor') {
    const config = validateConfig(await json(configPath)),
      fixtures = await loadFixtures(suitePath, lockPath),
      plan = preflight(fixtures, config, {
        live: Boolean(values.live),
        allowProtected: Boolean(values['allow-protected']),
      });
    let installed = false;
    try {
      installed =
        JSON.parse(await readFile(resolve(promptfooDirectory(), 'package.json'), 'utf8'))
          .version === '0.128.0';
    } catch {}
    console.log(
      JSON.stringify({
        node: process.version,
        requiresNode26ForRun: Number(process.versions.node.split('.')[0]) < 26,
        promptfooInstalled: installed,
        credentialConfigured: Boolean(process.env.OPENAI_API_KEY),
        mode: values.live ? 'live' : 'replay',
        plan,
        providerCalls: 0,
        modelChecksRun: false,
      }),
    );
  } else if (command === 'run') {
    invariant(
      Number(process.versions.node.split('.')[0]) >= 26,
      'node26_required_for_permission_boundary',
    );
    const fixtures = await loadFixtures(suitePath, lockPath),
      config = validateConfig(await json(configPath)),
      live = Boolean(values.live);
    preflight(fixtures, config, { live, allowProtected: Boolean(values['allow-protected']) });
    invariant(!live || Boolean(process.env.OPENAI_API_KEY), 'openai_credential_not_configured');
    const recordingPath = live
      ? undefined
      : resolve(values.recording ?? resolve(HARNESS_ROOT, 'fixtures/smoke/replay.json'));
    const runId = randomUUID(),
      runDir = resolve(values.out ?? resolve(OUTPUT_ROOT, '.artifacts/runs'), runId);
    await mkdir(runDir, { recursive: false, mode: 0o700 }).catch(async (error) => {
      if (error.code !== 'ENOENT') throw error;
      await mkdir(dirname(runDir), { recursive: true, mode: 0o700 });
      await mkdir(runDir, { mode: 0o700 });
    });
    const cacheDir = resolve(OUTPUT_ROOT, '.cache/promptfoo');
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const request = {
      version: 1,
      runId,
      runDir,
      mode: live ? 'live' : 'replay',
      suitePath,
      lockPath,
      configPath,
      recordingPath,
      allowProtected: Boolean(values['allow-protected']),
      retainContent: Boolean(values['retain-content']),
    };
    const env = {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      ISNT_EVAL_REQUEST: JSON.stringify(request),
      CI: 'true',
      LOG_LEVEL: 'error',
      PROMPTFOO_CONFIG_DIR: cacheDir,
      PROMPTFOO_CACHE_PATH: resolve(cacheDir, 'cache'),
      PROMPTFOO_DISABLE_TELEMETRY: '1',
      PROMPTFOO_DISABLE_UPDATE: '1',
      PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: '1',
      PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: '1',
      PROMPTFOO_DISABLE_TEMPLATING: '1',
      REQUEST_TIMEOUT_MS: String(config.limits.timeoutMs),
      ISNT_PROMPTFOO_ROOT: promptfooDirectory(),
      ...(live ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}),
    };
    const parent = dirname(promptfooDirectory());
    const dependencies = basename(parent) === 'node_modules' ? parent : promptfooDirectory();
    const allowedReads = [
      ROOT,
      dependencies,
      cacheDir,
      runDir,
      dirname(suitePath),
      lockPath,
      configPath,
      ...(recordingPath ? [recordingPath] : []),
    ];
    const args = [
      '--permission',
      ...allowedReads.map((p) => '--allow-fs-read=' + p),
      '--allow-fs-write=' + runDir,
      '--allow-fs-write=' + cacheDir,
      ...(live ? ['--allow-net'] : []),
      fileURLToPath(new URL('worker.mjs', import.meta.url)),
    ];
    const child = spawnSync(process.execPath, args, {
      cwd: HARNESS_ROOT,
      env,
      encoding: 'utf8',
      timeout: config.limits.maxRunMs + 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const line = child.stdout
      ?.split('\n')
      .filter((x) => x.startsWith('ISNT_EVAL_RESULT '))
      .at(-1);
    if (!line) {
      await privateJson(resolve(runDir, 'report.json'), {
        schemaVersion: 1,
        runId,
        complete: false,
        status: 'failed',
        mode: request.mode,
        errorCode: 'worker_failed_or_timed_out',
      });
      console.log(
        JSON.stringify({
          complete: false,
          passed: false,
          runDir,
          errorCode: 'worker_failed_or_timed_out',
        }),
      );
      process.exitCode = 1;
    } else {
      console.log(line.slice('ISNT_EVAL_RESULT '.length));
      process.exitCode = child.status ?? 1;
    }
  } else if (command === 'baseline') {
    invariant(
      values.candidate && values.out,
      'baseline_requires_explicit_report_and_new_reference',
    );
    const reportPath = resolve(values.candidate),
      source = await readFile(reportPath, 'utf8'),
      report = JSON.parse(source);
    invariant(summarize(report, report.gatePolicy).passed, 'failing_baseline_cannot_be_promoted');
    const out = resolve(values.out);
    const reference = {
      schemaVersion: 1,
      kind: 'approved-eval-baseline',
      approvedAt: new Date().toISOString(),
      reportPath,
      reportSha256: hash(source),
      runId: report.runId,
      mode: report.mode,
      suiteHash: report.suiteHash,
      scoringHash: report.scoringHash,
    };
    await privateJson(out, reference, { exclusive: true });
    console.log(
      JSON.stringify({
        created: true,
        runId: report.runId,
        mode: report.mode,
        reference: out,
        reportSha256: reference.reportSha256,
      }),
    );
  } else if (command === 'compare') {
    invariant(values.baseline && values.candidate && values.out, 'compare_requires_explicit_paths');
    const reference = await json(resolve(values.baseline));
    invariant(
      reference.kind === 'approved-eval-baseline' && reference.schemaVersion === 1,
      'baseline_reference_required',
    );
    const baselineText = await readFile(reference.reportPath, 'utf8');
    invariant(hash(baselineText) === reference.reportSha256, 'baseline_hash_changed');
    const candidate = await json(resolve(values.candidate)),
      report = compareResults(JSON.parse(baselineText), candidate, candidate.gatePolicy);
    await privateJson(resolve(values.out), report, { exclusive: true });
    console.log(JSON.stringify(report));
    process.exitCode = report.passed ? 0 : 1;
  } else if (command === 'help' || values.help) {
    console.log(
      'Commands: new --id --kind text|image-text --out; lock --suite --out; verify --suite --lock; doctor --config; run --suite --lock --config [--recording|--live] [--out]; baseline --candidate --out; compare --baseline reference.json --candidate --out. No installs, service mutations, sharing or automatic baseline promotion.',
    );
  } else throw new HarnessError('unknown_command');
} catch (error) {
  console.error(
    JSON.stringify({
      passed: false,
      errorCode: error instanceof HarnessError ? error.message : 'invalid_request_or_io',
      command,
    }),
  );
  process.exitCode = 1;
}
