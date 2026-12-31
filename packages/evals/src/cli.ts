#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runEvals } from './index.js';
try {
  const { values } = parseArgs({
    options: { 'base-url': { type: 'string', default: 'http://127.0.0.1:3001' } },
  });
  const checks = await runEvals(values['base-url']);
  const report = {
    schemaVersion: 1,
    mode: 'deterministic-http-postgres',
    fixtureVersion: 2,
    createdAt: new Date().toISOString(),
    passed: checks.every((c) => c.pass),
    checks,
  };
  const directory = pathToFileURL(resolve('.artifacts/evals') + '/');
  await mkdir(directory, { recursive: true });
  const json = JSON.stringify(report, null, 2) + '\n';
  await writeFile(new URL('latest.json', directory), json);
  await writeFile(new URL(`${report.createdAt.replace(/[:.]/g, '-')}.json`, directory), json);
  for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'} ${c.id}: ${c.detail}`);
  console.log(`Report: ${fileURLToPath(new URL('latest.json', directory))}`);
  if (!report.passed) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Evaluation failed');
  process.exitCode = 1;
}
