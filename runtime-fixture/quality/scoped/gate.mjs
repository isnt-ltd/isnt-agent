import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { canonical, digest } from '../assertions.mjs';
import { evaluateScopedQuality } from './assertions.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const quality = 'runtime-fixture/quality/scoped';
const roots = [
  'packages/routing/src',
  'packages/tools/src',
  'packages/contracts/src',
  'runtime-fixture/src',
  'runtime-fixture/run-service/src',
  'runtime-fixture/quality/scoped',
];
const paths = [
  'runtime-fixture/run-service/test/scoped-quality-observation.ts',
  'runtime-fixture/run-service/test/scoped-report.test.ts',
  'runtime-fixture/run-service/test/report-modules.test.ts',
  'runtime-fixture/run-service/test/reviewed-capabilities.test.ts',
  'runtime-fixture/run-service/tsconfig.json',
  'runtime-fixture/tsconfig.json',
  'runtime-fixture/package.json',
  'runtime-fixture/package-lock.json',
  'runtime-fixture/quality/assertions.mjs',
  'runtime-fixture/quality/manifest.mjs',
  'runtime-fixture/observability/hook.mjs',
  'runtime-fixture/observability/projection.mjs',
  'packages/contracts/package.json',
  'packages/contracts/tsconfig.json',
  'packages/routing/package.json',
  'packages/routing/tsconfig.json',
  'packages/tools/package.json',
  'packages/tools/tsconfig.json',
  'package.json',
  'tsconfig.json',
  'package-lock.json',
  'scripts/verify-scoped-runs.mjs',
  'scripts/disposable-postgres.mjs',
];
async function walk(root, path) {
  const list = [];
  for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) list.push(...(await walk(root, child)));
    else if (entry.isFile()) list.push(child);
    else throw Error('quality_source_not_regular');
  }
  return list;
}
export async function provenance(root) {
  const files = [
    ...new Set([...paths, ...(await Promise.all(roots.map((path) => walk(root, path)))).flat()]),
  ].sort();
  const hashes = Object.fromEntries(
    await Promise.all(files.map(async (path) => [path, hash(await readFile(join(root, path)))])),
  );
  let revision = null,
    tree = null,
    gitWorkingTreeClean = null;
  try {
    if (
      resolve(
        execFileSync('git', ['rev-parse', '--show-toplevel'], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim(),
      ) === resolve(root)
    ) {
      gitWorkingTreeClean =
        execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() ===
        '';
      revision = gitWorkingTreeClean
        ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
        : null;
      tree = gitWorkingTreeClean
        ? execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
            cwd: root,
            encoding: 'utf8',
          }).trim()
        : null;
    }
  } catch {}
  return { revision, tree, gitWorkingTreeClean, node: process.version, files: hashes };
}

const controls = [
  [
    'forged-revision',
    (a) =>
      (a.find((x) => x.id === 'capability-revised').data.revisions[0].command.args.quantity = 99),
  ],
  [
    'forged-independent-receipt',
    (a) =>
      (a.find((x) => x.id === 'capability-revised').data.independent[1].receipt.proposalDigest =
        '0'.repeat(64)),
  ],
  [
    'forged-tool-operation-key',
    (a) =>
      (a.find((x) => x.id === 'module-pinned').data.hostCalls[0].operationKey = '0'.repeat(64)),
  ],
  ['missing-case', (a) => a.pop()],
  ['duplicate-case', (a) => a.push(structuredClone(a[0]))],
  ['duplicate-run-id', (a) => (a[1].data.runId = a[0].data.runId)],
  [
    'bad-disposition',
    (a) =>
      (a.find((x) => x.id === 'report-difference').data.snapshot.outcome.report.status = 'matched'),
  ],
  [
    'fabricated-evidence',
    (a) =>
      (a.find((x) => x.id === 'report-ambiguous').data.persistedResult.sourceEvidence = {
        recordId: 'record-002',
      }),
  ],
  [
    'invented-module-output',
    (a) =>
      (a.find((x) => x.id === 'module-pinned').data.snapshot.outcome.report.output.matched = false),
  ],
  [
    'module-binding-mismatch',
    (a) =>
      (a.find((x) => x.id === 'module-pinned').data.persistedResult.contextDigest = '0'.repeat(64)),
  ],
  [
    'fabricated-receipt',
    (a) =>
      (a.find(
        (x) => x.id === 'capability-revised',
      ).data.snapshot.reconciliation.attempt.result.receipt.evidence.updatedQuantity = 8),
  ],
  [
    'approval-revision-mismatch',
    (a) =>
      (a.find((x) => x.id === 'capability-revised').data.decisions[0].command.proposalDigest =
        '0'.repeat(64)),
  ],
  [
    'duplicated-destination-effect',
    (a) => (a.find((x) => x.id === 'capability-revised').data.independent[1].dispatches = 2),
  ],
  [
    'self-approval',
    (a) =>
      (a.find((x) => x.id === 'capability-revised').data.decisions[0].principal.actorId =
        'originator'),
  ],
];
const citationControls = [
  [
    'cited-locator-tampered',
    (a) => {
      const d = a.find((x) => x.id === 'module-cited').data;
      const r = d.persistedResult;
      r.citations[0].startByte++;
      r.citationsDigest = createHash('sha256')
        .update(canonical(['report-citations-v1', r.contextDigest, r.outputDigest, r.citations]))
        .digest('hex');
      d.snapshot.outcome.report = structuredClone(r);
    },
  ],
  [
    'cited-source-forged',
    (a) => {
      const d = a.find((x) => x.id === 'module-cited').data;
      const ref = { ...d.input.evidence[0], revision: d.input.evidence[0].revision + 1 };
      d.input.evidence = [ref];
      d.sourceDigest = digest(d.input);
      d.evidenceContext.snapshots[0].reference = ref;
      d.evidenceContext.digest = digest([
        'evidence-context-v1',
        d.tenantId,
        d.runId,
        d.sourceDigest,
        [ref],
      ]);
      const r = d.persistedResult;
      r.evidence = [ref];
      r.contextDigest = d.evidenceContext.digest;
      r.sourceDigest = digest({ sourceId: d.input.sourceId, text: d.input.text, evidence: [ref] });
      r.operationKey = digest(['report-module-v1', d.tenantId, d.runId, d.sourceDigest]);
      r.citations = r.citations.map((c) => ({ ...c, reference: ref }));
      d.candidates[0].citations = structuredClone(r.citations);
      r.citationsDigest = digest([
        'report-citations-v1',
        r.contextDigest,
        r.outputDigest,
        r.citations,
      ]);
      d.snapshot.outcome.report = structuredClone(r);
    },
  ],
  [
    'citation-refusal-false-accepted',
    (a) => {
      const d = a.find((x) => x.id === 'module-citation-invalid').data;
      const { reason, ...binding } = d.persistedResult;
      const { output, citations } = d.candidates[0];
      const outputDigest = digest(output);
      d.persistedResult = {
        ...binding,
        status: 'module_completed',
        output,
        outputDigest,
        citations,
        citationsDigest: digest([
          'report-citations-v1',
          binding.contextDigest,
          outputDigest,
          citations,
        ]),
      };
      d.persistedStatus = 'succeeded';
      d.snapshot.outcome = { kind: 'module-report', report: structuredClone(d.persistedResult) };
      d.snapshot.status = 'succeeded';
      d.events.at(-1).type = 'succeeded';
    },
  ],
  [
    'missing-cited-observation',
    (a) =>
      a.splice(
        a.findIndex((x) => x.id === 'module-cited'),
        1,
      ),
  ],
];
const reviewedCitationControls = [
  [
    'reviewed-citation-tampered',
    (a) => {
      const d = a.find((x) => x.id === 'capability-cited-revised').data;
      d.revisedEffect.citations[0].sha256 = '0'.repeat(64);
    },
  ],
  [
    'reviewed-citation-superseded-approval',
    (a) => {
      const d = a.find((x) => x.id === 'capability-cited-revised').data;
      d.decisions[0].command.proposalDigest = digest(d.originalEffect);
    },
  ],
  [
    'reviewed-citation-duplicate-attempt',
    (a) => {
      const d = a.find((x) => x.id === 'capability-cited-revised').data;
      d.dispatchAttempts.push(structuredClone(d.dispatchAttempts[0]));
    },
  ],
  [
    'reviewed-citation-duplicate-write',
    (a) => {
      const d = a.find((x) => x.id === 'capability-cited-revised').data;
      d.independent[1].dispatches = 2;
      d.independent[1].receipts = 2;
    },
  ],
  [
    'reviewed-citation-fabricated-receipt',
    (a) => {
      const d = a.find((x) => x.id === 'capability-cited-revised').data;
      d.reconciled[0].result.receipt.proposalDigest = digest(d.originalEffect);
      d.snapshot.reconciliation.attempt.result = structuredClone(d.reconciled[0].result);
    },
  ],
];
const controlsFor = (manifest) =>
  manifest.version === 3
    ? [...controls, ...citationControls, ...reviewedCitationControls]
    : manifest.version === 2
      ? [...controls, ...citationControls]
      : controls;
export function exerciseControls(manifest, observations) {
  return controlsFor(manifest).map(([id, mutate]) => {
    const clone = structuredClone(observations);
    mutate(clone);
    return { id, pass: !evaluateScopedQuality(manifest, clone).passed };
  });
}
export async function gradeCapture(root, captureDir, output, before) {
  const manifestBytes = await readFile(join(root, quality, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  const lock = JSON.parse(await readFile(join(root, quality, 'manifest.lock.json'), 'utf8'));
  assert([1, 2, 3].includes(manifest.version));
  assert.deepEqual(lock, { version: manifest.version, manifestSha256: hash(manifestBytes) });
  const filenames = (await readdir(captureDir)).sort();
  assert.deepEqual(filenames, manifest.cases.map((c) => c.id + '.json').sort());
  const observations = [];
  const evidenceHashes = {};
  for (const filename of filenames) {
    const file = join(captureDir, filename),
      info = await lstat(file);
    assert(info.isFile() && !(info.mode & 0o077) && info.size < 1024 * 1024);
    const bytes = await readFile(file),
      record = JSON.parse(bytes);
    assert.equal(filename, record.id + '.json');
    evidenceHashes[record.id] = hash(bytes);
    observations.push(record);
  }
  const after = await provenance(root);
  assert.equal(canonical(before), canonical(after), 'quality source drift');
  const grade = evaluateScopedQuality(manifest, observations);
  const mutations = grade.passed ? exerciseControls(manifest, observations) : [];
  const report = {
    version: manifest.version,
    scope: 'controlled-scoped-postgres',
    suite: manifest.suite,
    manifestSha256: lock.manifestSha256,
    source: before,
    evidenceHashes,
    passed:
      grade.passed &&
      mutations.length === controlsFor(manifest).length &&
      mutations.every((c) => c.pass),
    checks: grade.checks,
    metrics: grade.metrics,
    mutationControls: mutations,
    limits: [
      'synthetic builtin report fixture and controlled protected module/capability',
      'controlled scheduler and destination',
      'no live model, holdout or production quality qualification',
    ],
  };
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  assert(
    report.passed,
    'scoped quality grade failed: ' +
      grade.checks
        .filter((c) => !c.pass)
        .map((c) => c.id)
        .join(', '),
  );
  return report;
}
