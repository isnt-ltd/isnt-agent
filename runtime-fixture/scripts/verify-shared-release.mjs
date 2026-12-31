import assert from 'node:assert/strict';
import { access, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The release image uses this package layout independent of the build tree.
const root = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(join(root, 'package.json'));
async function verifyStep(label, check) {
  try {
    return await check();
  } catch (error) {
    console.error('ERROR: shared release verification ' + label);
    throw error;
  }
}
const { loadBrowserAssets, bundleWorkflowCode } = await verifyStep('runtime-entries', async () => {
  const { loadBrowserAssets } = require('./shared-dist/run-service/src/browser-assets.js');
  assert.equal(
    typeof require('./shared-dist/run-service/src/main.js').startSharedRuntime,
    'function',
  );
  const { bundleWorkflowCode } = require('@temporalio/worker');
  await access(join(root, 'shared-dist/run-service/src/main.js'));
  assert.equal(
    typeof require('./shared-dist/run-service/src/dispatcher-main.js').runSharedDispatcher,
    'function',
  );
  assert.equal(typeof require('./shared-dist/run-service/src/main.js').runSharedApi, 'function');
  assert.equal(
    typeof require('./shared-dist/run-service/src/dispatcher-main.js').runDispatcherProcess,
    'function',
  );
  assert.equal(typeof require('./shared-dist/src/worker.js').runSharedWorker, 'function');
  const application = require('./shared-dist/run-service/src/application.js');
  assert.equal(typeof application.defineApplication, 'function');
  assert.equal(typeof application.defineReport, 'function');
  const retirement = require('./shared-dist/src/report-retirement.js');
  for (const name of [
    'bindRetirementJournal',
    'bindProductionPolicy',
    'retirementAnchor',
    'retireReport',
    'retireReportBatch',
    'runReportRetirementSchedule',
    'reconcileRetirementJournal',
  ]) {
    assert.equal(typeof retirement[name], 'function');
  }
  const production = require('./shared-dist/src/store.js');
  assert.equal(typeof production.checkedScopedProductionPolicy, 'function');
  const database = require('./shared-dist/src/database-boundary.js');
  assert.equal(typeof database.readScopedOperationalSnapshot, 'function');
  assert.equal(database.scopedOperationalSnapshotCap, 1000);
  const runtimeProfile = require('./shared-dist/src/runtime-profile.js');
  assert.equal(typeof runtimeProfile.scopedDeploymentPolicy, 'function');
  const journal = require('./shared-dist/src/retirement-journal-postgres.js');
  assert.equal(typeof journal.provisionPostgresRetirementJournal, 'function');
  assert.equal(typeof journal.PostgresRetirementJournal, 'function');
  return { loadBrowserAssets, bundleWorkflowCode };
});
await verifyStep('telemetry', async () => {
  const telemetry = await import(pathToFileURL(join(root, 'observability/hook.mjs')).href);
  assert.equal(typeof telemetry.createFixtureTelemetry, 'function');
});
await verifyStep('browser-assets', async () => {
  const web = process.argv[3] ? resolve(process.argv[3]) : join(root, 'web');
  const serve = await loadBrowserAssets(web);
  function asset(path, expectedType) {
    let bytes;
    assert.equal(
      serve(new URL(path, 'http://127.0.0.1'), {
        writeHead(code, headers) {
          assert.equal(code, 200);
          if (expectedType) assert.equal(headers['content-type'], expectedType);
        },
        end(body) {
          bytes = body;
        },
      }),
      true,
    );
    assert.ok(bytes.length > 0);
    return bytes;
  }
  const html = asset('/shared-run.html?mode=scoped').toString('utf8');
  const fonts = new Set();
  let mark = false;
  for (const [, path] of html.matchAll(/(?:src|href)="(\/assets\/[A-Za-z0-9_.-]+\.(?:css|js))"/g)) {
    const body = asset(path);
    if (!path.endsWith('.css')) continue;
    for (const [url] of body
      .toString('utf8')
      .matchAll(/\/assets\/[A-Za-z0-9_.-]{1,231}\.(?:woff2|svg)/g)) {
      if (url.endsWith('.woff2')) {
        assert.equal(asset(url, 'font/woff2').toString('ascii', 0, 4), 'wOF2');
        fonts.add(url);
      } else {
        assert.match(asset(url, 'image/svg+xml').toString('utf8'), /<svg\b/);
        if (url.startsWith('/assets/mark-')) mark = true;
      }
    }
  }
  assert.ok(fonts.size >= 4 && mark, 'missing scoped workspace fonts or mark');
});
await verifyStep('runtime-entries', async () => {
  assert.ok(!(await readdir(join(root, 'shared-dist'))).includes('test'));
  assert.ok(!(await readdir(join(root, 'shared-dist/run-service'))).includes('test'));
});
await verifyStep('workflow-bundle', async () => {
  const result = await bundleWorkflowCode({
    workflowsPath: require.resolve('./shared-dist/src/scoped-workflows.js'),
  });
  assert.ok(result.code.length > 0);
});
console.log(
  'Shared release entries, scoped browser assets, telemetry hook and real SDK workflow bundling passed.',
);
