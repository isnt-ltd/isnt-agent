import { createHash } from 'node:crypto';
import { readFile, realpath, lstat, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, relative, isAbsolute, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import metadata from '../package.json' with { type: 'json' };
const installed = metadata.name === '@isntltd/evals';
export const ROOT = fileURLToPath(new URL(installed ? '../' : '../../../', import.meta.url));
export const HARNESS_ROOT = fileURLToPath(new URL('./', import.meta.url));
export const OUTPUT_ROOT = installed ? process.cwd() : HARNESS_ROOT;
export const ENGINE_VERSION = 'promptfoo@0.128.0';
export const GRADER_VERSION = 'isnt-model-evals/1';
export const promptfooDirectory = () =>
  resolve(
    process.env.ISNT_PROMPTFOO_ROOT ||
      (installed
        ? resolve('node_modules/promptfoo')
        : resolve(ROOT, 'runtime-fixture/quality/node_modules/promptfoo')),
  );
export const canonical = (v) =>
  Array.isArray(v)
    ? '[' + v.map(canonical).join(',') + ']'
    : v !== null && typeof v === 'object'
      ? '{' +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canonical(v[k]))
          .join(',') +
        '}'
      : JSON.stringify(v);
export const hash = (v) =>
  createHash('sha256')
    .update(typeof v === 'string' || Buffer.isBuffer(v) ? v : canonical(v))
    .digest('hex');
export class HarnessError extends Error {
  constructor(code) {
    super(code);
    this.name = 'HarnessError';
  }
}
export function invariant(ok, code) {
  if (!ok) throw new HarnessError(code);
}
export function exact(value, required, optional = []) {
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'object_required');
  invariant(
    required.every((k) => Object.hasOwn(value, k)) &&
      Object.keys(value).every((k) => [...required, ...optional].includes(k)),
    'unexpected_or_missing_fields',
  );
}
export function label(v) {
  invariant(typeof v === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(v), 'invalid_label');
  return v;
}
export function text(v, max = 12000) {
  invariant(typeof v === 'string' && v.length > 0 && v.length <= max, 'invalid_text');
  return v;
}
const version = (v) =>
  invariant(typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v), 'semver_required');
const unit = (v) => invariant(Number.isFinite(v) && v >= 0 && v <= 1, 'invalid_threshold');
export async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
export async function privateJson(path, value, { exclusive = false } = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', {
    mode: 0o600,
    flag: exclusive ? 'wx' : 'w',
  });
}
export function validateSuite(suite) {
  exact(suite, ['schemaVersion', 'id', 'version', 'cases']);
  invariant(suite.schemaVersion === 1, 'suite_version');
  label(suite.id);
  version(suite.version);
  invariant(
    Array.isArray(suite.cases) && suite.cases.length > 0 && suite.cases.length <= 500,
    'invalid_cases',
  );
  invariant(new Set(suite.cases.map((c) => c.id)).size === suite.cases.length, 'duplicate_case_id');
  for (const c of suite.cases) {
    exact(
      c,
      ['id', 'version', 'kind', 'classification', 'critical', 'input', 'assertions'],
      ['reference', 'rubric', 'tags', 'protection'],
    );
    label(c.id);
    version(c.version);
    invariant(['text', 'image-text'].includes(c.kind), 'invalid_case_kind');
    invariant(
      ['synthetic', 'public', 'protected'].includes(c.classification),
      'classification_required',
    );
    invariant(typeof c.critical === 'boolean', 'critical_required');
    exact(c.input, ['text'], ['images']);
    text(c.input.text);
    const images = c.input.images ?? [];
    invariant(
      Array.isArray(images) &&
        images.length <= 4 &&
        (c.kind === 'image-text' ? images.length > 0 : images.length === 0),
      'image_case_mismatch',
    );
    for (const image of images) {
      exact(image, ['path', 'mime']);
      text(image.path, 240);
      invariant(
        ['image/png', 'image/jpeg', 'image/webp'].includes(image.mime),
        'unsupported_media',
      );
      invariant(
        !isAbsolute(image.path) &&
          !image.path.split(/[\\/]/).includes('..') &&
          !image.path.includes('://'),
        'local_image_required',
      );
    }
    invariant(
      Array.isArray(c.assertions) && c.assertions.length > 0 && c.assertions.length <= 20,
      'assertions_required',
    );
    invariant(
      new Set(c.assertions.map((a) => a.id)).size === c.assertions.length,
      'duplicate_assertion_id',
    );
    for (const a of c.assertions) {
      label(a.id);
      invariant(
        ['equals', 'contains', 'is-json', 'json-field'].includes(a.type),
        'unsupported_assertion',
      );
      exact(a, ['id', 'type', 'value']);
      if (['equals', 'contains'].includes(a.type)) text(a.value, 12000);
      if (a.type === 'is-json')
        invariant(
          a.value && typeof a.value === 'object' && !Array.isArray(a.value),
          'json_schema_required',
        );
      if (a.type === 'json-field') {
        exact(a.value, ['path', 'equals']);
        invariant(
          Array.isArray(a.value.path) &&
            a.value.path.length > 0 &&
            a.value.path.every(
              (k) =>
                typeof k === 'string' && !['__proto__', 'constructor', 'prototype'].includes(k),
            ),
          'invalid_json_path',
        );
      }
    }
    if (c.reference !== undefined) text(c.reference);
    if (c.rubric !== undefined) {
      exact(c.rubric, ['id', 'version', 'text', 'threshold']);
      label(c.rubric.id);
      invariant(!c.assertions.some((a) => a.id === c.rubric.id), 'duplicate_rubric_id');
      version(c.rubric.version);
      text(c.rubric.text, 4000);
      unit(c.rubric.threshold);
      text(c.reference);
    }
    if (c.tags !== undefined)
      invariant(
        Array.isArray(c.tags) &&
          c.tags.every((t) => typeof t === 'string' && /^[a-z0-9_-]{1,40}$/.test(t)),
        'invalid_tags',
      );
    if (c.classification === 'protected') {
      exact(c.protection, ['approvalReference', 'allowedTargetAliases']);
      label(c.protection.approvalReference);
      invariant(
        Array.isArray(c.protection.allowedTargetAliases) &&
          c.protection.allowedTargetAliases.length > 0,
        'protected_targets_required',
      );
      c.protection.allowedTargetAliases.forEach(label);
    } else invariant(c.protection === undefined, 'unexpected_protection');
  }
  return suite;
}
export async function media(suitePath, image) {
  const base = await realpath(dirname(suitePath)),
    path = resolve(base, image.path);
  invariant(!(await lstat(path)).isSymbolicLink(), 'image_symlink_refused');
  const actual = await realpath(path),
    rel = relative(base, actual);
  invariant(!rel.startsWith('..') && !isAbsolute(rel), 'image_outside_fixture_root');
  const bytes = await readFile(actual);
  invariant(bytes.length > 0 && bytes.length <= 5 * 1024 * 1024, 'image_size_limit');
  const detected = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : bytes[0] === 255 && bytes[1] === 216
      ? 'image/jpeg'
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        ? 'image/webp'
        : undefined;
  invariant(detected === image.mime, 'image_signature_mismatch');
  return {
    path: image.path,
    mime: image.mime,
    sha256: hash(bytes),
    bytes: bytes.length,
    dataUri: `data:${image.mime};base64,${bytes.toString('base64')}`,
  };
}
export async function fixtureLock(suitePath) {
  const source = await readFile(suitePath, 'utf8'),
    suite = validateSuite(JSON.parse(source)),
    cases = [];
  for (const c of suite.cases) {
    const assets = [];
    for (const image of c.input.images ?? []) {
      const { dataUri, ...asset } = await media(suitePath, image);
      assets.push(asset);
    }
    cases.push({ id: c.id, version: c.version, caseHash: hash({ case: c, assets }), assets });
  }
  const identity = {
    schemaVersion: 1,
    suiteId: suite.id,
    version: suite.version,
    sourceSha256: hash(source),
    cases,
  };
  return { ...identity, suiteHash: hash(identity) };
}
export async function loadFixtures(suitePath, lockPath) {
  const suite = validateSuite(await json(suitePath)),
    lock = await json(lockPath),
    current = await fixtureLock(suitePath);
  invariant(canonical(lock) === canonical(current), 'fixture_lock_mismatch');
  invariant(
    suite.cases.every(
      (c) =>
        hash({ case: c, assets: lock.cases.find((r) => r.id === c.id)?.assets }) ===
        lock.cases.find((r) => r.id === c.id)?.caseHash,
    ),
    'fixture_changed_during_load',
  );
  return { suite, lock, suitePath };
}
export function validateConfig(c) {
  exact(c, ['schemaVersion', 'id', 'targets', 'judge', 'trials', 'limits', 'gate']);
  invariant(c.schemaVersion === 1, 'config_version');
  label(c.id);
  invariant(
    c.judge === null || (typeof c.judge === 'object' && !Array.isArray(c.judge)),
    'invalid_judge_config',
  );
  invariant(
    Array.isArray(c.targets) && c.targets.length > 0 && c.targets.length <= 8,
    'targets_required',
  );
  invariant(
    new Set(c.targets.map((t) => t.alias)).size === c.targets.length,
    'duplicate_target_alias',
  );
  invariant(
    !c.judge || !c.targets.some((t) => t.alias === c.judge.alias),
    'judge_alias_must_be_distinct',
  );
  for (const p of [...c.targets, ...(c.judge ? [c.judge] : [])]) {
    exact(p, ['alias', 'providerId', 'capabilities', 'maxOutputTokens'], ['parameters']);
    label(p.alias);
    invariant(
      typeof p.providerId === 'string' &&
        /^openai:responses:[A-Za-z0-9_.-]{1,120}$/.test(p.providerId),
      'explicit_openai_responses_provider_required',
    );
    invariant(!p.providerId.includes('REPLACE'), 'model_id_not_configured');
    invariant(
      Array.isArray(p.capabilities) &&
        p.capabilities.includes('text') &&
        p.capabilities.every((x) => ['text', 'image'].includes(x)),
      'invalid_capabilities',
    );
    invariant(
      Number.isSafeInteger(p.maxOutputTokens) &&
        p.maxOutputTokens >= 64 &&
        p.maxOutputTokens <= 4096,
      'output_token_limit',
    );
    if (p.parameters) {
      exact(p.parameters, [], ['temperature', 'seed', 'reasoningEffort']);
      if (p.parameters.temperature !== undefined)
        invariant(
          Number.isFinite(p.parameters.temperature) &&
            p.parameters.temperature >= 0 &&
            p.parameters.temperature <= 2,
          'invalid_temperature',
        );
      if (p.parameters.seed !== undefined)
        invariant(Number.isSafeInteger(p.parameters.seed), 'invalid_seed');
      if (p.parameters.reasoningEffort !== undefined)
        invariant(
          ['none', 'minimal', 'low', 'medium', 'high'].includes(p.parameters.reasoningEffort),
          'invalid_reasoning_effort',
        );
    }
  }
  invariant(
    Number.isSafeInteger(c.trials) && c.trials >= 1 && c.trials <= 10,
    'invalid_trial_count',
  );
  exact(c.limits, ['maxCalls', 'timeoutMs', 'maxRunMs', 'maxObservedCostUsd']);
  invariant(
    Number.isSafeInteger(c.limits.maxCalls) && c.limits.maxCalls > 0 && c.limits.maxCalls <= 10000,
    'invalid_call_limit',
  );
  invariant(
    Number.isSafeInteger(c.limits.timeoutMs) &&
      c.limits.timeoutMs >= 100 &&
      c.limits.timeoutMs <= 120000,
    'invalid_timeout',
  );
  invariant(
    Number.isSafeInteger(c.limits.maxRunMs) &&
      c.limits.maxRunMs >= c.limits.timeoutMs &&
      c.limits.maxRunMs <= 3600000,
    'invalid_run_timeout',
  );
  invariant(
    Number.isFinite(c.limits.maxObservedCostUsd) && c.limits.maxObservedCostUsd > 0,
    'cost_stop_required',
  );
  validatePolicy(c.gate);
  return c;
}
export function validatePolicy(policy) {
  exact(policy, ['minCasePassRate', 'maxRegressions', 'maxMeanScoreDrop']);
  unit(policy.minCasePassRate);
  unit(policy.maxMeanScoreDrop);
  invariant(
    Number.isSafeInteger(policy.maxRegressions) && policy.maxRegressions >= 0,
    'invalid_regression_limit',
  );
  return policy;
}
export function preflight(fixtures, config, { live = false, allowProtected = false } = {}) {
  validateConfig(config);
  const { suite } = fixtures;
  if (live)
    invariant(
      [...config.targets, ...(config.judge ? [config.judge] : [])].every(
        (p) => !p.providerId.includes('synthetic-'),
      ),
      'recording_config_cannot_run_live',
    );
  const needsJudge = suite.cases.some((c) => c.rubric);
  invariant(!needsJudge || config.judge, 'explicit_judge_required');
  const calls = suite.cases.reduce(
    (n, c) => n + config.targets.length * config.trials * (1 + Number(Boolean(c.rubric))),
    0,
  );
  invariant(calls <= config.limits.maxCalls, 'insufficient_call_budget');
  for (const c of suite.cases) {
    for (const p of [...config.targets, ...(c.rubric ? [config.judge] : [])]) {
      invariant(
        c.kind !== 'image-text' || p.capabilities.includes('image'),
        'image_capability_missing',
      );
      if (c.classification === 'protected') {
        invariant(!live || allowProtected, 'protected_live_not_approved');
        invariant(
          c.protection.allowedTargetAliases.includes(p.alias),
          'protected_provider_not_approved',
        );
      }
    }
  }
  return {
    scheduledRows: suite.cases.length * config.targets.length * config.trials,
    maxLogicalCalls: calls,
    needsJudge,
  };
}
export function configIdentity(config) {
  return hash(config);
}
export function scoringIdentity(fixtures, config) {
  return hash({
    version: GRADER_VERSION,
    cases: fixtures.suite.cases.map((c) => ({
      id: c.id,
      assertions: c.assertions,
      rubric: c.rubric ?? null,
    })),
    judge: config.judge,
  });
}
