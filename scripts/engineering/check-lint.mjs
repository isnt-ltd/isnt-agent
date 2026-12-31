import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const baseline = JSON.parse(readFileSync(new URL('./lint-baseline.json', import.meta.url), 'utf8'));
const result = spawnSync(
  process.execPath,
  [
    resolve(root, 'node_modules/oxlint/bin/oxlint'),
    '--deny',
    'correctness',
    '--format',
    'json',
    'apps',
    'packages',
    'runtime-fixture/src',
    'runtime-fixture/run-service/src',
    'scripts/engineering',
  ],
  { cwd: root, encoding: 'utf8' },
);
if (result.error || result.signal || ![0, 1].includes(result.status)) {
  throw new Error('Lint execution failed: ' + (result.error ?? result.stderr ?? result.signal));
}
const report = JSON.parse(result.stdout);
if (!Array.isArray(report.diagnostics)) throw new Error('Invalid lint report');
const fingerprint = ({ filename, code, message }) => JSON.stringify([filename, code, message]);
const remaining = baseline.map(fingerprint);
const introduced = [];
for (const diagnostic of report.diagnostics) {
  const index = remaining.indexOf(fingerprint(diagnostic));
  if (index < 0) introduced.push(diagnostic);
  else remaining.splice(index, 1);
}
for (const { filename, code, message } of introduced) {
  console.error(filename + ': ' + code + ': ' + message);
}
const existing = report.diagnostics.length - introduced.length;
console.log(
  report.number_of_files +
    ' files linted; ' +
    existing +
    ' recorded baseline findings; ' +
    introduced.length +
    ' new findings.',
);
if (remaining.length)
  console.log(
    remaining.length +
      ' baseline findings are now absent; remove their entries when resolving the underlying issues.',
  );
if (introduced.length || remaining.length) process.exitCode = 1;
