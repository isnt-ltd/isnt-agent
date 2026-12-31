// Developer qualification only. No scheduler connection, activity or provider.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  constants,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  fstatSync,
  lstatSync,
  readdirSync,
  realpathSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$(?![\s\S])/;
const gitId = /^[a-f0-9]{40}$(?![\s\S])/;
const id = /^[a-z0-9][a-z0-9_-]{0,63}$(?![\s\S])/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/;
const tenant = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$(?![\s\S])/;
const sdkVersion = '1.28.0';
const limits = Object.freeze({
  entries: 250,
  phases: 8,
  manifest: 256 * 1024,
  history: 2 * 1024 * 1024,
  total: 64 * 1024 * 1024,
  events: 10000,
});
const sourceRoot = resolve(import.meta.dirname, '..');
const exact = (value, keys) =>
  assert(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join() === [...keys].sort().join(),
    'manifest_shape',
  );
function readBounded(path, limit) {
  const handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(handle);
    assert(
      stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit,
      'bundle_file_bound',
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(handle, bytes, offset, bytes.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    assert.equal(offset, stat.size, 'bundle_file_drift');
    return bytes.subarray(0, offset);
  } finally {
    closeSync(handle);
  }
}
function privateDirectory(path) {
  assert(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path, 'bundle_path');
  const stat = lstatSync(path);
  assert(
    stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
    'bundle_private',
  );
}
function workflowIdentity(workflowId, type) {
  assert(typeof workflowId === 'string' && workflowId.length <= 128, 'history_identity');
  const parts = workflowId.split('/');
  if (type === 'reconcileEffect') {
    assert(
      parts.length === 2 && parts[0] === 'isnt-reconcile' && uuid.test(parts[1]),
      'history_identity',
    );
  } else {
    assert(
      ['reviewedUpdate', 'reviewedCapability', 'documentReport'].includes(type),
      'history_workflow_type',
    );
    assert(
      parts.length === 3 &&
        parts[0] === 'isnt-fixture' &&
        tenant.test(parts[1]) &&
        uuid.test(parts[2]),
      'history_identity',
    );
  }
}
export function loadScopedReplayBundle(bundle, manifestSha256) {
  assert(typeof manifestSha256 === 'string' && hex.test(manifestSha256), 'manifest_pin');
  privateDirectory(bundle);
  const manifestBytes = readBounded(join(bundle, 'manifest.json'), limits.manifest);
  assert.equal(sha(manifestBytes), manifestSha256, 'manifest_pin');
  const manifest = JSON.parse(manifestBytes);
  exact(manifest, ['version', 'mode', 'sdkVersion', 'negativeControl', 'entries']);
  assert(
    manifest.version === 1 && manifest.mode === 'synthetic' && manifest.sdkVersion === sdkVersion,
    'manifest_version',
  );
  assert(
    Array.isArray(manifest.entries) &&
      manifest.entries.length > 0 &&
      manifest.entries.length <= limits.entries,
    'manifest_count',
  );
  assert(
    typeof manifest.negativeControl === 'string' && id.test(manifest.negativeControl),
    'negative_control',
  );
  const files = new Set(['manifest.json']);
  const ids = new Set(),
    hashes = new Set(),
    phaseWorkflows = new Set(),
    phaseExecutions = new Set(),
    workflows = new Map(),
    executions = new Map();
  for (const entry of manifest.entries) {
    exact(entry, ['id', 'phase', 'workflowId', 'executionId', 'file', 'eventCount', 'sha256']);
    assert(
      typeof entry.id === 'string' &&
        id.test(entry.id) &&
        typeof entry.phase === 'string' &&
        id.test(entry.phase),
      'manifest_identity',
    );
    assert(
      entry.file === entry.id + '.json' && !files.has(entry.file) && !ids.has(entry.id),
      'manifest_duplicate_id',
    );
    assert(
      typeof entry.executionId === 'string' && uuid.test(entry.executionId),
      'manifest_execution',
    );
    assert(
      typeof entry.workflowId === 'string' && entry.workflowId.length <= 128,
      'manifest_workflow',
    );
    assert(
      Number.isSafeInteger(entry.eventCount) &&
        entry.eventCount > 0 &&
        entry.eventCount <= limits.events &&
        typeof entry.sha256 === 'string' &&
        hex.test(entry.sha256) &&
        !hashes.has(entry.sha256),
      'manifest_history',
    );
    assert(
      !phaseWorkflows.has(entry.phase + '\0' + entry.workflowId) &&
        !phaseExecutions.has(entry.phase + '\0' + entry.executionId),
      'manifest_duplicate_execution',
    );
    assert(
      !workflows.has(entry.workflowId) || workflows.get(entry.workflowId) === entry.executionId,
      'manifest_workflow_binding',
    );
    assert(
      !executions.has(entry.executionId) || executions.get(entry.executionId) === entry.workflowId,
      'manifest_execution_binding',
    );
    ids.add(entry.id);
    files.add(entry.file);
    hashes.add(entry.sha256);
    phaseWorkflows.add(entry.phase + '\0' + entry.workflowId);
    phaseExecutions.add(entry.phase + '\0' + entry.executionId);
    workflows.set(entry.workflowId, entry.executionId);
    executions.set(entry.executionId, entry.workflowId);
  }
  assert(ids.has(manifest.negativeControl), 'negative_control_missing');
  assert(
    new Set(manifest.entries.map((entry) => entry.phase)).size <= limits.phases,
    'manifest_phase_count',
  );
  assert.deepEqual(readdirSync(bundle).sort(), [...files].sort(), 'bundle_inventory');
  let total = 0;
  const entries = manifest.entries.map((entry) => {
    const bytes = readBounded(join(bundle, entry.file), limits.history);
    total += bytes.length;
    assert(total <= limits.total, 'bundle_total_bound');
    assert.equal(sha(bytes), entry.sha256, 'history_pin');
    const history = JSON.parse(bytes);
    exact(history, ['events']);
    assert(
      Array.isArray(history.events) && history.events.length === entry.eventCount,
      'history_count',
    );
    assert(
      history.events.every((event, index) => event && event.eventId === String(index + 1)),
      'history_event_order',
    );
    const start = history.events[0];
    assert.equal(start.eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', 'history_start');
    const attrs = start.workflowExecutionStartedEventAttributes;
    assert(
      attrs &&
        attrs.workflowId === entry.workflowId &&
        attrs.originalExecutionRunId === entry.executionId,
      'history_binding',
    );
    workflowIdentity(entry.workflowId, attrs.workflowType?.name);
    if (entry.id === manifest.negativeControl)
      assert.equal(attrs.workflowType?.name, 'reviewedUpdate', 'negative_control_type');
    return { ...entry, history };
  });
  assert.deepEqual(readdirSync(bundle).sort(), [...files].sort(), 'bundle_inventory');
  return { entries, negativeControl: manifest.negativeControl };
}
function fingerprints(root) {
  const rows = [];
  function scan(dir, relative = '') {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name),
        next = relative ? relative + '/' + name : name;
      const stat = lstatSync(path);
      if (stat.isDirectory()) scan(path, next);
      else {
        assert(stat.isFile(), 'source_file_required');
        rows.push([next, sha(readFileSync(path))]);
      }
    }
  }
  scan(root);
  return { files: rows.length, sha256: sha(JSON.stringify(rows)) };
}
function cmd(binary, args, cwd, env, timeout) {
  const result = spawnSync(binary, args, { cwd, env, timeout, stdio: 'ignore' });
  assert(!result.error && result.status === 0, 'candidate_build_failed');
}
function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() : null;
}
function sourceIdentity(root, revision, tree) {
  assert(gitId.test(revision) && gitId.test(tree), 'candidate_identity');
  const actualRoot = git(root, 'rev-parse', '--show-toplevel');
  if (actualRoot === null)
    return { custodianRevision: revision, custodianTree: tree, gitVerified: false };
  assert.equal(realpathSync(actualRoot), realpathSync(root), 'candidate_git_root');
  assert.equal(git(root, 'rev-parse', 'HEAD'), revision, 'candidate_revision');
  assert.equal(git(root, 'rev-parse', 'HEAD^{tree}'), tree, 'candidate_tree');
  assert.equal(
    git(root, 'status', '--porcelain=v1', '--untracked-files=all'),
    '',
    'candidate_dirty',
  );
  return { revision, tree, gitVerified: true };
}
function parseArgs(args) {
  assert(
    args.length === 10 &&
      args.every(
        (arg, i) =>
          i % 2 || ['--bundle', '--manifest-sha256', '--revision', '--tree', '--out'].includes(arg),
      ),
    'usage',
  );
  const pairs = new Map();
  for (let i = 0; i < args.length; i += 2) pairs.set(args[i], args[i + 1]);
  assert.equal(pairs.size, 5, 'usage');
  return Object.fromEntries([...pairs].map(([key, value]) => [key.slice(2), value]));
}
async function main(args) {
  const options = parseArgs(args);
  const out = options.out;
  assert(isAbsolute(out) && resolve(out) === out && basename(out).endsWith('.json'), 'output_path');
  privateDirectory(dirname(out));
  assert(dirname(out) !== options.bundle, 'output_separate');
  assert(!lstatIfExists(out), 'output_exists');
  const candidate = sourceIdentity(sourceRoot, options.revision, options.tree);
  const input = loadScopedReplayBundle(options.bundle, options['manifest-sha256']);
  const runtime = join(sourceRoot, 'runtime-fixture');
  const require = createRequire(join(runtime, 'package.json'));
  for (const name of ['worker', 'workflow', 'common'])
    assert.equal(
      require('@temporalio/' + name + '/package.json').version,
      sdkVersion,
      'sdk_version',
    );
  const sourceFingerprint = () => ({
    runtime: fingerprints(join(runtime, 'src')),
    buildInputs: sha(
      JSON.stringify(
        [
          'package.json',
          'package-lock.json',
          'runtime-fixture/package.json',
          'runtime-fixture/package-lock.json',
          'runtime-fixture/tsconfig.json',
          'runtime-fixture/run-service/tsconfig.json',
          'scripts/replay-scoped-histories.mjs',
        ].map((file) => [file, sha(readFileSync(join(sourceRoot, file)))]),
      ),
    ),
  });
  const sourceBefore = sourceFingerprint();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'isnt-scoped-history-replay-'));
  let report;
  try {
    symlinkSync(join(runtime, 'node_modules'), join(scratch, 'node_modules'), 'dir');
    const dist = join(scratch, 'dist');
    cmd(
      'npm',
      ['--prefix', runtime, 'run', 'build:shared', '--', '--outDir', dist],
      sourceRoot,
      {
        PATH: process.env.PATH,
        HOME: scratch,
        npm_config_offline: 'true',
        npm_config_update_notifier: 'false',
      },
      120000,
    );
    assert.deepEqual(sourceFingerprint(), sourceBefore, 'source_drift');
    const compiled = fingerprints(join(dist, 'src'));
    const { Worker, Runtime, DefaultLogger } = require('@temporalio/worker');
    const { DeterminismViolationError } = require('@temporalio/workflow');
    const { historyFromJSON } = require('@temporalio/common/lib/proto-utils');
    Runtime.install({
      logger: new DefaultLogger('ERROR', () => {}),
      telemetryOptions: { logging: { filter: { core: 'WARN', other: 'ERROR' }, forward: {} } },
    });
    const checks = [];
    const phases = [...new Set(input.entries.map((entry) => entry.phase))];
    for (const phase of phases) {
      const entries = input.entries.filter((entry) => entry.phase === phase);
      const expected = new Map(entries.map((entry) => [entry.workflowId, entry]));
      const histories = entries.map((entry) => ({
        workflowId: entry.workflowId,
        history: historyFromJSON(entry.history),
      }));
      for await (const result of Worker.runReplayHistories(
        { workflowsPath: join(dist, 'src', 'scoped-workflows.js') },
        histories,
      )) {
        const entry = expected.get(result.workflowId);
        assert(entry && result.runId === entry.executionId, 'replay_identity');
        expected.delete(result.workflowId);
        checks.push({
          id: entry.id,
          phase: entry.phase,
          sha256: entry.sha256,
          eventCount: entry.eventCount,
          passed: !result.error,
        });
      }
      assert.equal(expected.size, 0, 'replay_missing');
    }
    const negative = input.entries.find((entry) => entry.id === input.negativeControl);
    let incompatibleRejected = false;
    try {
      await Worker.runReplayHistory(
        { workflowsPath: join(dist, 'src', 'workflows-incompatible.js') },
        historyFromJSON(negative.history),
        negative.workflowId,
      );
    } catch (error) {
      if (!(error instanceof DeterminismViolationError)) throw error;
      incompatibleRejected = true;
    }
    assert.deepEqual(sourceFingerprint(), sourceBefore, 'source_drift');
    assert.deepEqual(fingerprints(join(dist, 'src')), compiled, 'compiled_drift');
    assert.deepEqual(
      sourceIdentity(sourceRoot, options.revision, options.tree),
      candidate,
      'candidate_drift',
    );
    report = {
      version: 1,
      scope: 'offline synthetic scoped Temporal history replay',
      candidate: { ...candidate, source: sourceBefore, compiled },
      sdkVersion,
      manifestSha256: options['manifest-sha256'],
      checks,
      negativeControl: { id: negative.id, incompatibleRejected },
      passed:
        checks.length === input.entries.length &&
        checks.every((check) => check.passed) &&
        incompatibleRejected,
      activityExecutions: 0,
      schedulerConnections: 0,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(
    JSON.stringify({
      passed: report.passed,
      histories: report.checks.length,
      incompatibleRejected: report.negativeControl.incompatibleRejected,
    }),
  );
  if (!report.passed) process.exitCode = 1;
}
function lstatIfExists(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch(() => {
    console.error('scoped_history_replay_failed');
    process.exitCode = 1;
  });
