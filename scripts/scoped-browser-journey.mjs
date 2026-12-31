import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openOwnedBrowser } from './scoped-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const originalValue = 'Browser proposal one';
const revisedValue = 'Browser reviewed replacement';

async function eventually(probe, predicate, description, timeout = 35_000) {
  const end = Date.now() + timeout;
  do {
    const value = await probe();
    if (predicate(value)) return value;
    await delay(200);
  } while (Date.now() < end);
  throw new Error('Timed out: ' + description);
}

function loopback(url) {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'http:');
  assert(['127.0.0.1', '[::1]'].includes(parsed.hostname));
  assert.equal(parsed.username + parsed.password, '');
  return parsed.origin;
}

function eventsFrom(text) {
  return text
    .trim()
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .map((frame) => {
      const id = /(?:^|\n)id: (\d+)/.exec(frame);
      const event = /(?:^|\n)event: (\w+)/.exec(frame);
      const data = /(?:^|\n)data: (.+)/.exec(frame);
      assert(id && event && data, 'Malformed persisted event');
      assert.equal(event[1], 'run_event');
      const payload = JSON.parse(data[1]);
      assert(!Object.hasOwn(payload, 'id'), 'Event payload must not override the SSE cursor');
      return { id: Number(id[1]), ...payload };
    });
}

/**
 * Real browser clients, durable PostgreSQL state and destination receipts. The caller
 * supplies an isolated scoped service and loopback web origin, and owns their lifecycle.
 */
export async function verifyBrowserJourney({
  origin,
  tokens,
  targetUrl,
  evidenceDir,
  store,
  signal,
  unavailableReceipts,
  capability,
  reportEvidence,
  roleWithdrawal,
}) {
  origin = loopback(origin);
  targetUrl = loopback(targetUrl);
  await mkdir(evidenceDir, { recursive: true });
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const axeScript = require.resolve('axe-core/axe.min.js');
  const { version: axeVersion } = require('axe-core/package.json');
  const executablePath = process.env.CHROMIUM_EXECUTABLE;
  if (executablePath) assert(isAbsolute(executablePath));
  signal?.throwIfAborted();
  console.log('Browser checkpoint: launch Chromium');
  const { browser, close: closeBrowser } = await openOwnedBrowser(chromium, {
    signal,
    executablePath,
  });
  console.log('Browser checkpoint: Chromium launched');
  const blocked = [];
  const submissions = [];
  const commandPosts = [];
  let failedFirstRead = false;
  const snapshots = new WeakMap();
  const pageUrl = origin + '/shared-run.html?mode=scoped';
  const secrets = Object.values(tokens);
  const ensureSafe = (value) => {
    const serialized = JSON.stringify(value);
    assert(
      secrets.every((token) => !serialized.includes(token)),
      'Credential escaped into evidence',
    );
  };
  // Inspect Chromium's actual accessibility tree only in memory. The retained
  // result contains fixed assertion labels, never tree nodes, values or credentials.
  const axAssertions = [];
  const automatedAccessibility = {
    scope: 'axe-core WCAG checks in Chromium; no assistive technology or manual conformance audit',
    version: axeVersion,
    tags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'],
    explicitlyEnabledRules: ['target-size'],
    stages: [],
  };
  async function auditAxe(session, stage) {
    const result = await session.page.evaluate(
      async ({ tags, explicitlyEnabledRules }) => {
        const audit = await globalThis.axe.run(document, {
          runOnly: { type: 'tag', values: tags },
          rules: Object.fromEntries(explicitlyEnabledRules.map((id) => [id, { enabled: true }])),
        });
        return {
          version: globalThis.axe.version,
          violations: audit.violations.map((rule) => rule.id),
          incomplete: audit.incomplete.map((rule) => rule.id),
          passedRuleCount: audit.passes.length,
        };
      },
      {
        tags: automatedAccessibility.tags,
        explicitlyEnabledRules: automatedAccessibility.explicitlyEnabledRules,
      },
    );
    assert.equal(result.version, axeVersion);
    const evidence = {
      stage,
      violations: result.violations,
      incomplete: result.incomplete,
      passedRuleCount: result.passedRuleCount,
    };
    ensureSafe(evidence);
    automatedAccessibility.stages.push(evidence);
    assert(result.passedRuleCount > 0, 'No applicable axe checks: ' + stage);
    assert.deepEqual(result.violations, [], 'Accessibility violations: ' + stage);
    assert.deepEqual(
      result.incomplete,
      [],
      'Accessibility checks need manual resolution: ' + stage,
    );
  }

  let busyReviewGate;
  async function checkAX(session, stage, { present = [], absent = [], statusText } = {}) {
    const cdp = await session.context.newCDPSession(session.page);
    try {
      const tree = await cdp.send('Accessibility.getFullAXTree');
      ensureSafe(tree);
      const nodes = tree.nodes.filter((node) => !node.ignored);
      const match = (role, name) =>
        nodes.filter((node) => node.role?.value === role && node.name?.value === name);
      const property = (node, key) =>
        node.properties?.find((entry) => entry.name === key)?.value?.value;
      for (const { role, name, disabled, invalid } of present) {
        const found = match(role, name);
        assert(found.length > 0, `Accessibility ${stage}: missing ${role} ${name}`);
        if (disabled !== undefined) {
          assert(found.length === 1, `Accessibility ${stage}: nonunique ${role} ${name}`);
          assert.equal(
            property(found[0], 'disabled') === true,
            disabled,
            `Accessibility ${stage}: disabled state ${name}`,
          );
        }
        if (invalid !== undefined) {
          assert(found.length === 1, `Accessibility ${stage}: nonunique ${role} ${name}`);
          assert.equal(
            String(property(found[0], 'invalid')) === 'true',
            invalid,
            `Accessibility ${stage}: invalid state ${name}`,
          );
        }
      }
      for (const { role, name } of absent)
        assert.equal(
          match(role, name).length,
          0,
          `Accessibility ${stage}: unexpected ${role} ${name}`,
        );
      if (statusText) {
        const byId = new Map(tree.nodes.map((node) => [node.nodeId, node]));
        function hasText(node) {
          return (
            node.name?.value === statusText ||
            (node.childIds ?? []).some((id) => byId.has(id) && hasText(byId.get(id)))
          );
        }
        const status = nodes.find((node) => node.role?.value === 'status' && hasText(node));
        assert(Boolean(status), `Accessibility ${stage}: retirement status announcement absent`);
        assert.equal(
          property(status, 'live'),
          'polite',
          `Accessibility ${stage}: retirement status is not polite live`,
        );
      }
      axAssertions.push({
        stage,
        present,
        absent,
        ...(statusText && { statusAnnouncement: true }),
        credentialAbsent: true,
      });
    } finally {
      await cdp.detach();
    }
  }
  const getButton = (page, name) => page.getByRole('button', { name, exact: true });
  const getRunButton = (page, id) => page.locator('button[data-run-id="' + id + '"]');
  async function technical(page) {
    const details = page.locator('details.sr-technical');
    await details.waitFor();
    if (!(await details.evaluate((node) => node.open))) await details.locator('summary').click();
  }
  const getLabel = (page, name) => page.getByLabel(name, { exact: true });
  async function keyboardActivate(button, key = 'Enter') {
    await button.focus();
    assert.equal(await button.evaluate((element) => document.activeElement === element), true);
    await button.press(key);
  }
  async function open(role, link = pageUrl, viewport = { width: 1280, height: 900 }) {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });

    await context.route('**/*', async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) {
        blocked.push(role);
        return route.abort('blockedbyclient');
      }
      const pathname = new URL(request.url()).pathname;
      if (
        role === 'runner' &&
        !failedFirstRead &&
        submissions.length === 2 &&
        request.method() === 'GET' &&
        pathname === submissions[1].receipt.links.self
      ) {
        failedFirstRead = true;
        return route.fulfill({ status: 503, json: { error: 'controlled_read_unavailable' } });
      }
      const post = request.method() === 'POST';
      const submit = post && ['/v1/runs', '/v1/chat/commands'].includes(pathname);
      const command = post && /^\/v1\/runs\/[a-f0-9-]+\/commands$/.test(pathname);
      if (!submit && !command) return route.continue();
      const payload = request.postDataJSON();
      if (
        busyReviewGate &&
        role === 'reviewer' &&
        pathname === busyReviewGate.path &&
        payload.type === 'review.decide' &&
        payload.proposalDigest === busyReviewGate.digest
      ) {
        busyReviewGate.reached = true;
        await busyReviewGate.promise;
      }
      const response = await route.fetch({ maxRedirects: 0 });
      const receipt = await response.json();
      const record = { role, payload, pathname, status: response.status(), receipt };
      ensureSafe(record);
      if (submit) {
        submissions.push(record);
        if (submissions.length === 1) {
          // The real server committed the admission; the browser never receives its response.
          record.acknowledgmentLost = true;
          return route.abort('failed');
        }
      } else commandPosts.push(record);
      return route.fulfill({ response });
    });
    await context.addInitScript({ path: axeScript });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on('response', async (response) => {
      const url = new URL(response.url());
      if (
        url.origin === origin &&
        /^\/v1\/runs\/[a-f0-9-]+$/.test(url.pathname) &&
        response.request().method() === 'GET' &&
        response.ok()
      ) {
        try {
          snapshots.set(page, await response.json());
        } catch {
          /* page may close during response */
        }
      }
    });
    await page.goto(link);
    const session = { context, page, role };
    if (!automatedAccessibility.stages.length) {
      await getLabel(page, 'Access token').waitFor({ state: 'visible' });
      await getButton(page, 'Connect').waitFor({ state: 'visible' });
      await auditAxe(session, 'initial-connect');
    }
    await connect(session);
    if (new URL(link).searchParams.has('run')) await getButton(page, 'Open task').click();
    return session;
  }
  async function connect(session) {
    const { page, role } = session;
    const tokenField = getLabel(page, 'Access token');
    assert.equal(await tokenField.getAttribute('type'), 'password');
    await tokenField.fill(tokens[role]);
    if (role === 'runner' && !axAssertions.some((check) => check.stage === 'credential entry')) {
      await checkAX(session, 'credential entry', {
        present: [
          { role: 'textbox', name: 'Access token' },
          { role: 'button', name: 'Connect', disabled: false },
        ],
      });
    }
    await keyboardActivate(getButton(page, 'Connect'));
  }
  async function request(session, pathname, expected, { body, extraHeaders } = {}) {
    const response = await session.context.request.fetch(origin + pathname, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(session.role ? { authorization: 'Bearer ' + tokens[session.role] } : {}),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { data: body }),
      maxRedirects: 0,
      timeout: 10_000,
    });
    assert.equal(response.status(), expected, pathname);
    return response;
  }
  const json = async (...args) => (await request(...args)).json();
  async function readSnapshot(session, runPath, predicate, description) {
    return eventually(async () => json(session, runPath, 200), predicate, description);
  }
  async function seeRun(session, runPath, predicate, visibleValue) {
    await eventually(
      async () => {
        const current = snapshots.get(session.page);
        if (current && predicate(current)) return current;
        const refresh = getButton(session.page, 'Refresh task');
        const open = getButton(session.page, 'Open task');
        if ((await refresh.count()) && (await refresh.isEnabled())) await refresh.click();
        else if ((await open.count()) && (await open.isEnabled())) await open.click();
        return snapshots.get(session.page);
      },
      (value) => value && predicate(value),
      'browser snapshot',
    );
    if (visibleValue)
      await session.page
        .getByText(visibleValue, { exact: true })
        .first()
        .waitFor({ state: 'visible' });
    return snapshots.get(session.page);
  }
  async function stats(operationId, tenantId) {
    const response = await fetch(targetUrl + '/stats/' + tenantId + '/' + operationId, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function visibleReceipt(session, expected) {
    await session.page
      .getByRole('heading', { name: 'What happened' })
      .waitFor({ state: 'visible' });
    await session.page
      .getByText('The approved change has been confirmed.', { exact: true })
      .waitFor();
    assert.equal(
      await session.page.locator('.sr-confirmed dd').first().innerText(),
      expected.value,
    );
    await technical(session.page);
    const displayed = await session.page
      .getByLabel('Destination receipt', { exact: true })
      .locator('div')
      .evaluateAll((rows) =>
        Object.fromEntries(
          rows.map((row) => [
            row.querySelector('dt').textContent,
            row.querySelector('dd').textContent,
          ]),
        ),
      );
    assert.deepEqual(displayed, {
      'Operation ID': expected.operationId,
      Tenant: expected.tenantId,
      Record: expected.recordId,
      'Approved value': expected.value,
      'Receipt ID': String(expected.receiptId),
    });
  }
  async function cleanCapture(session, filename) {
    const expanded = session.page.locator('details.sr-technical[open] summary');
    if (await expanded.count()) await expanded.click();
    const persisted = await session.page.evaluate(() => ({
      location: location.href,
      text: document.body.innerText,
      storage: { ...localStorage, ...sessionStorage },
      cookies: document.cookie,
      exposedInputs: [...document.querySelectorAll('input:not([type=password]),textarea')].map(
        (input) => input.value,
      ),
    }));
    ensureSafe(persisted);
    assert(
      (await session.context.cookies()).every((cookie) =>
        secrets.every((token) => !cookie.value.includes(token)),
      ),
    );
    // Fixed fixture checkpoint names let a hosted failure identify the last
    // verified stage without logging browser content, identities or credentials.
    await auditAxe(session, filename);
    console.log('Browser checkpoint:', filename);
    await session.page.screenshot({
      path: join(evidenceDir, filename),
      fullPage: true,
      animations: 'disabled',
    });
  }

  try {
    signal?.throwIfAborted(); // Launch may have completed after an interruption.
    console.log('Browser checkpoint: open runner');
    const runner = await open('runner');
    console.log('Browser checkpoint: runner connected');
    await getButton(runner.page, 'Send for review').waitFor({ state: 'visible' });
    await checkAX(runner, 'runner admission controls', {
      present: [
        { role: 'textbox', name: 'Proposed value' },
        { role: 'textbox', name: 'Notice name' },
        { role: 'textbox', name: 'What the notice says' },
        { role: 'button', name: 'Send for review', disabled: true },
        { role: 'button', name: 'Check notice', disabled: true },
        { role: 'button', name: 'Disconnect', disabled: false },
      ],
      absent: [
        { role: 'textbox', name: 'Access token' },
        { role: 'button', name: 'Approve revision' },
      ],
    });
    await getLabel(runner.page, 'Proposed value').fill(originalValue);
    await getButton(runner.page, 'Send for review').click();
    const first = await eventually(
      () => submissions[0],
      Boolean,
      'committed lost admission response',
    );
    console.log('Browser checkpoint: initial admission observed');
    assert.equal(first.status, 202);
    assert.equal(first.acknowledgmentLost, true);
    await runner.page
      .getByRole('status')
      .filter({ hasText: 'The response was not received' })
      .waitFor({ state: 'visible' });
    // Re-enter the exact intent after a reload. Reconnecting alone must never submit it.
    await runner.page.reload();
    await connect(runner);
    await getLabel(runner.page, 'Proposed value').fill(originalValue);
    assert.equal(submissions.length, 1);
    await getButton(runner.page, 'Send for review').click();
    const retry = await eventually(() => submissions[1], Boolean, 'retried admission');
    console.log('Browser checkpoint: retry admission observed');
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.payload, first.payload);
    assert.deepEqual(retry.receipt, first.receipt);
    const runId = first.receipt.id;
    const runPath = first.receipt.links.self;
    await runner.page
      .getByRole('status')
      .filter({ hasText: 'controlled_read_unavailable' })
      .waitFor();
    assert.equal(new URL(runner.page.url()).searchParams.get('run'), runId);
    await runner.page.reload();
    await connect(runner);
    const original = await readSnapshot(
      runner,
      runPath,
      (run) => run.review?.proposalRevision === 1,
      'initial review',
    );
    await seeRun(runner, runPath, (run) => run.review?.proposalRevision === 1, originalValue);
    assert.equal(original.review.value, originalValue);
    assert.equal(original.review.operationId, first.receipt.operationId);
    assert(['normal', 'commit_then_hold'].includes(original.review.scenario));
    const { tenantId, proposalDigest: digest1, operationId: operation1 } = original.review;
    assert.deepEqual(await stats(operation1, tenantId), { effects: 0, dispatches: 0 });

    const link = await runner.page
      .getByRole('link', { name: 'Link to this task' })
      .getAttribute('href');
    const reviewerLink = new URL(link, origin).href;
    assert.equal(reviewerLink, pageUrl + '&run=' + runId);
    console.log('Browser checkpoint: original proposal visible');
    const reviewer = await open('reviewer');
    console.log('Browser checkpoint: reviewer connected');
    assert.equal(await getLabel(reviewer.page, 'Task link').inputValue(), '');
    const reviewerList = await json(reviewer, '/v1/runs', 200);
    const listedRun = reviewerList.runs.find((run) => run.id === runId);
    assert(listedRun);
    await eventually(
      () =>
        getLabel(reviewer.page, 'Task link').evaluate(
          (element) => document.activeElement === element,
        ),
      Boolean,
      'focus after connection',
    );
    const listedButton = getRunButton(reviewer.page, runId);
    assert.match(await listedButton.innerText(), /Record change/);
    await keyboardActivate(listedButton);
    const before = await seeRun(
      reviewer,
      runPath,
      (run) => run.review?.proposalRevision === 1,
      originalValue,
    );
    assert.equal(before.review.proposalDigest, digest1);
    await reviewer.page.getByText('#1', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(
      await reviewer.page.locator('details.sr-technical').evaluate((node) => node.open),
      false,
    );
    assert.equal(await reviewer.page.getByText(digest1, { exact: true }).isVisible(), false);
    assert.equal((await reviewer.page.locator('body').innerText()).includes(runId), false);
    await technical(reviewer.page);
    await reviewer.page.getByText(digest1, { exact: true }).waitFor({ state: 'visible' });
    await cleanCapture(reviewer, 'review-revision-1.png');

    const initialStream = eventsFrom(
      await (await request(reviewer, runPath + '/events?after=0', 200)).text(),
    );
    assert(initialStream.length >= 2);
    const cursor = initialStream.at(-1).id;

    await getLabel(runner.page, 'Revised value').fill(revisedValue);
    await getButton(runner.page, 'Save revision').click();
    const revision = await eventually(
      () => commandPosts.find((post) => post.role === 'runner'),
      Boolean,
      'submitted revision',
    );
    assert.equal(revision.payload.type, 'proposal.revise');
    assert.equal(revision.payload.expectedDigest, digest1);
    assert.equal(revision.payload.nextValue, revisedValue);
    assert.equal(revision.status, 202);
    const commandPath = revision.receipt.links.self;
    await eventually(
      () => json(runner, commandPath, 200),
      (result) => result.delivery?.status === 'applied',
      'revision applied',
    );
    const revised = await seeRun(
      runner,
      runPath,
      (run) => run.review?.proposalRevision === 2,
      revisedValue,
    );
    assert.equal(revised.review.value, revisedValue);
    const { proposalDigest: digest2, operationId: operation2 } = revised.review;
    assert.notEqual(digest2, digest1);
    assert.notEqual(operation2, operation1);

    // Reviewer still sees the original snapshot. Clicking its approval must send
    // the old bound digest and must fail rather than silently approving the replacement.
    await reviewer.page
      .getByText(originalValue, { exact: true })
      .first()
      .waitFor({ state: 'visible' });
    await keyboardActivate(getButton(reviewer.page, 'Approve revision'), 'Space');
    const stale = await eventually(
      () => commandPosts.find((post) => post.role === 'reviewer'),
      Boolean,
      'stale approval',
    );
    assert.equal(stale.payload.proposalDigest, digest1);
    assert.equal(stale.status, 409);
    assert.equal(stale.receipt.error, 'review_not_current');
    await reviewer.page
      .getByRole('status')
      .filter({ hasText: 'review_not_current' })
      .waitFor({ state: 'visible' });
    await cleanCapture(reviewer, 'stale-approval-denied.png');

    const denied = [];
    const approval = {
      version: 1,
      type: 'review.decide',
      decision: 'approve',
      proposalDigest: digest2,
      requestId: randomUUID(),
    };
    const selfReviewer = await open('selfReviewer', reviewerLink);
    await getButton(selfReviewer.page, 'Refresh tasks').click();
    await selfReviewer.page
      .getByText('No tasks available.', { exact: true })
      .waitFor({ state: 'visible' });
    assert.equal(await getRunButton(selfReviewer.page, runId).count(), 0);
    assert.deepEqual((await json(selfReviewer, '/v1/runs', 200)).runs, []);
    await seeRun(selfReviewer, runPath, (run) => run.review?.proposalRevision === 2, revisedValue);
    await getButton(selfReviewer.page, 'Approve revision').click();
    const self = await eventually(
      () => commandPosts.find((post) => post.role === 'selfReviewer'),
      Boolean,
      'self-review rejection',
    );
    assert.equal(self.status, 403);
    assert.equal(self.receipt.error, 'self_review_denied');
    await selfReviewer.page
      .getByRole('status')
      .filter({ hasText: 'self_review_denied' })
      .waitFor({ state: 'visible' });
    await cleanCapture(selfReviewer, 'self-review-denied.png');
    denied.push({ role: 'selfReviewer', status: self.status, code: self.receipt.error });
    for (const role of ['otherTenant', 'otherRunner']) {
      const peer = await open(role, reviewerLink);
      await peer.page
        .getByRole('status')
        .filter({ hasText: 'Task or receipt not found for this account.' })
        .waitFor({ state: 'visible' });
      await getButton(peer.page, 'Refresh tasks').click();
      await peer.page
        .getByText('No tasks available.', { exact: true })
        .waitFor({ state: 'visible' });
      assert.equal(await getRunButton(peer.page, runId).count(), 0);
      assert.deepEqual((await json(peer, '/v1/runs', 200)).runs, []);
      const peerText = await peer.page.locator('body').innerText();
      for (const privateData of [
        originalValue,
        revisedValue,
        digest1,
        digest2,
        operation1,
        operation2,
      ]) {
        assert(!peerText.includes(privateData), 'Scope denial exposed proposal fields');
      }
      await cleanCapture(peer, role + '-denied.png');
      assert.deepEqual(await json(peer, runPath, 404), { error: 'run_not_found' });
      assert.deepEqual(
        await json(peer, runPath + '/commands', 404, {
          body: { ...approval, requestId: randomUUID() },
        }),
        { error: 'run_not_found' },
      );
      assert.deepEqual(await json(peer, runPath + '/events?after=0', 404), {
        error: 'run_not_found',
      });
      denied.push({ role, status: 404, code: 'run_not_found' });
    }
    const unauthenticated = { context: runner.context };
    assert.deepEqual(await json(unauthenticated, runPath, 401), {
      error: 'authentication_required',
    });
    assert.deepEqual(
      await json(runner, runPath, 403, { extraHeaders: { 'x-fixture-identity': 'runner-a' } }),
      { error: 'fixture_identity_forbidden' },
    );
    assert.deepEqual(await stats(operation1, tenantId), { effects: 0, dispatches: 0 });
    assert.deepEqual(await stats(operation2, tenantId), { effects: 0, dispatches: 0 });
    assert.equal(
      (
        await store.pool.query(
          'SELECT count(*)::int AS count FROM runtime_decisions WHERE run_id=$1',
          [runId],
        )
      ).rows[0].count,
      0,
    );

    // Refresh is deliberate and review is bound to the new visible revision.
    await seeRun(reviewer, runPath, (run) => run.review?.proposalRevision === 2, revisedValue);
    await reviewer.page.getByText('#2', { exact: true }).waitFor({ state: 'visible' });
    await technical(reviewer.page);
    await reviewer.page.getByText(digest2, { exact: true }).waitFor({ state: 'visible' });
    await cleanCapture(reviewer, 'review-revision-2.png');
    await getButton(reviewer.page, 'Approve revision').click();
    const accepted = await eventually(
      () => commandPosts.filter((post) => post.role === 'reviewer')[1],
      Boolean,
      'explicit revision 2 approval',
    );
    assert.equal(accepted.status, 202);
    assert.equal(accepted.payload.proposalDigest, digest2);
    assert.notEqual(accepted.payload.requestId, stale.payload.requestId);
    const final = await readSnapshot(
      reviewer,
      runPath,
      (run) => run.terminal && run.status === 'succeeded',
      'terminal persisted receipt',
    );
    assert.equal(final.review, undefined);
    assert.equal(final.outcome.kind, 'effect-receipt');
    assert.equal(final.outcome.receipt.value, revisedValue);
    assert.equal(final.outcome.receipt.operationId, operation2);
    await seeRun(reviewer, runPath, (run) => run.terminal && run.status === 'succeeded');
    await visibleReceipt(reviewer, final.outcome.receipt);
    await cleanCapture(reviewer, 'final-receipt.png');

    const originalStats = await stats(operation1, tenantId);
    const revisedStats = await stats(operation2, tenantId);
    assert.deepEqual(originalStats, { effects: 0, dispatches: 0 });
    assert.deepEqual(revisedStats, { effects: 1, dispatches: 1 });
    const destination = await fetch(targetUrl + '/effects/' + tenantId + '/' + operation2, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(destination.status, 200);
    const independentReceipt = await destination.json();
    assert.deepEqual(independentReceipt, final.outcome.receipt);
    const effects = (
      await store.pool.query(
        'SELECT operation_id, status, epoch, result FROM runtime_effects WHERE run_id=$1 ORDER BY epoch',
        [runId],
      )
    ).rows;
    assert.equal(effects.length, 2);
    assert.equal(effects.find((effect) => effect.operation_id === operation1).status, 'superseded');
    assert.equal(effects.find((effect) => effect.operation_id === operation1).epoch, 0);
    assert.equal(effects.find((effect) => effect.operation_id === operation2).status, 'succeeded');
    assert.deepEqual(
      effects.find((effect) => effect.operation_id === operation2).result.receipt,
      independentReceipt,
    );
    const audit = (
      await store.pool.query(
        'SELECT principal, action FROM runtime_audit WHERE run_id=$1 ORDER BY id',
        [runId],
      )
    ).rows;
    const decisions = audit.filter((row) => ['admit', 'revise', 'approve'].includes(row.action));
    assert.deepEqual(
      decisions.map((row) => row.action),
      ['admit', 'revise', 'approve'],
    );
    assert.deepEqual(
      decisions.map((row) => row.principal.actorId),
      ['alex', 'alex', 'robin'],
    );
    assert.equal(decisions[2].principal.role, 'reviewer');
    const applied = await eventually(
      () => json(reviewer, accepted.receipt.links.self, 200),
      (result) => result.delivery?.status === 'applied',
      'accepted approval delivery',
    );
    assert.deepEqual(applied.result, { status: 'applied' });
    const replayedApproval = await json(reviewer, runPath + '/commands', 200, {
      body: accepted.payload,
    });
    assert.deepEqual(replayedApproval, accepted.receipt);
    assert.deepEqual(
      (
        await store.pool.query(
          'SELECT principal, action FROM runtime_audit WHERE run_id=$1 ORDER BY id',
          [runId],
        )
      ).rows,
      audit,
    );
    assert.deepEqual(await stats(operation1, tenantId), originalStats);
    assert.deepEqual(await stats(operation2, tenantId), revisedStats);

    // Reload removes the transient bearer. Reauthenticate and inspect persisted data.
    await reviewer.page.reload();
    snapshots.delete(reviewer.page);
    assert.equal(await getLabel(reviewer.page, 'Access token').inputValue(), '');
    await connect(reviewer);
    await getButton(reviewer.page, 'Open task').click();
    const reloaded = await seeRun(
      reviewer,
      runPath,
      (run) => run.terminal && run.status === 'succeeded',
    );
    assert.deepEqual(reloaded.outcome.receipt, independentReceipt);
    await visibleReceipt(reviewer, independentReceipt);
    await reviewer.page
      .getByRole('heading', { name: 'Persisted replay' })
      .waitFor({ state: 'visible' });
    await reviewer.page
      .getByText('run_event #' + cursor, { exact: true })
      .waitFor({ state: 'visible' });

    // A fresh browser context reconnects independently, including cursor replay.
    const mobile = await open('reviewer', reviewerLink, { width: 390, height: 844 });
    await seeRun(mobile, runPath, (run) => run.status === 'succeeded');
    await visibleReceipt(mobile, independentReceipt);
    const completeEvents = eventsFrom(
      await (await request(mobile, runPath + '/events?after=0', 200)).text(),
    );
    const resumedEvents = eventsFrom(
      await (await request(mobile, runPath + '/events?after=' + cursor, 200)).text(),
    );
    assert.deepEqual(completeEvents.slice(0, initialStream.length), initialStream);
    assert.deepEqual(
      resumedEvents,
      completeEvents.filter((event) => event.id > cursor),
    );
    assert(resumedEvents.length > 0);
    const persistedEvents = (
      await store.pool.query(
        'SELECT id,type,source_key,occurred_at FROM runtime_events WHERE run_id=$1 ORDER BY id',
        [runId],
      )
    ).rows;
    const traceId = createHash('sha256')
      .update('isnt-runtime/scoped-run-trace/v1\0' + runId.toLowerCase())
      .digest('hex')
      .slice(0, 32);
    assert(persistedEvents.every((event) => event.occurred_at instanceof Date));
    const persistedSuccesses = persistedEvents.filter((event) => event.type === 'succeeded');
    assert.deepEqual(
      persistedSuccesses.map((event) => event.source_key),
      ['effect/result', 'terminal'],
    );
    const [effectSuccess, runSuccess] = persistedSuccesses;
    assert(Number(effectSuccess.id) < Number(runSuccess.id));
    const successReplay = [
      {
        id: Number(effectSuccess.id),
        type: effectSuccess.type,
        sourceKey: effectSuccess.source_key,
        subject: 'effect',
        label: 'Effect succeeded',
      },
      {
        id: Number(runSuccess.id),
        type: runSuccess.type,
        sourceKey: runSuccess.source_key,
        subject: 'run',
        label: 'Run succeeded',
      },
    ];
    assert.deepEqual(
      completeEvents,
      persistedEvents.map((event) => {
        const success = successReplay.find((success) => success.id === Number(event.id));
        return {
          id: Number(event.id),
          runId,
          type: event.type,
          traceId,
          occurredAt: event.occurred_at.toISOString(),
          ...(success && { subject: success.subject }),
        };
      }),
    );
    const successResumeCursor = successReplay[0].id;
    const successResumedEvents = eventsFrom(
      await (await request(mobile, runPath + '/events?after=' + successResumeCursor, 200)).text(),
    );
    assert.deepEqual(
      successResumedEvents,
      completeEvents.filter((event) => event.id > successResumeCursor),
    );
    assert.deepEqual(
      successResumedEvents.filter((event) => event.type === 'succeeded'),
      [
        {
          id: successReplay[1].id,
          runId,
          type: 'succeeded',
          subject: 'run',
          traceId,
          occurredAt: runSuccess.occurred_at.toISOString(),
        },
      ],
    );
    assert.deepEqual(
      eventsFrom(
        await (
          await request(reviewer, runPath + '/events', 200, {
            extraHeaders: { 'Last-Event-ID': String(successResumeCursor) },
          })
        ).text(),
      ),
      successResumedEvents,
    );
    for (const event of completeEvents) {
      await mobile.page
        .getByText('run_event #' + event.id, { exact: true })
        .waitFor({ state: 'visible' });
      await reviewer.page
        .getByText('run_event #' + event.id, { exact: true })
        .waitFor({ state: 'visible' });
    }
    for (const { page } of [reviewer, mobile]) {
      await page.getByText(traceId, { exact: true }).waitFor({ state: 'visible' });
      assert.deepEqual(
        await page
          .locator('.sr-events time')
          .evaluateAll((rows) => rows.map((row) => row.dateTime)),
        completeEvents.map((event) => event.occurredAt),
      );
      for (const { id, label } of successReplay) {
        const row = page
          .locator('.sr-events > li')
          .filter({ has: page.getByText('run_event #' + id, { exact: true }) });
        assert.equal(await row.count(), 1, 'Duplicate replay row for event #' + id);
        await row.getByText(label, { exact: true }).waitFor({ state: 'visible' });
      }
      assert.deepEqual(
        await page.locator('.sr-events > li > strong').allTextContents(),
        completeEvents.map((event) => 'run_event #' + event.id),
      );
    }
    await cleanCapture(reviewer, 'reloaded-receipt.png');
    assert.deepEqual(
      eventsFrom(
        await (
          await request(mobile, runPath + '/events?after=' + completeEvents.at(-1).id, 200)
        ).text(),
      ),
      [],
    );
    const layout = await mobile.page.evaluate(() => ({
      viewportWidth: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyFontSize: getComputedStyle(document.body).fontSize,
    }));
    assert(layout.documentWidth <= layout.viewportWidth, 'Mobile page has horizontal overflow');
    assert(parseFloat(layout.bodyFontSize) >= 14, 'Mobile body text is too small');
    await cleanCapture(mobile, 'final-mobile.png');

    // A different proposal can be discovered and rejected without a shared UUID.
    const rejectedValue = 'Browser proposal to reject';
    await getLabel(runner.page, 'Proposed value').fill(rejectedValue);
    await getButton(runner.page, 'Send for review').click();
    const rejectedAdmission = await eventually(() => submissions[2], Boolean, 'second admission');
    assert.equal(rejectedAdmission.status, 202);
    const rejectedId = rejectedAdmission.receipt.id;
    const rejectedPath = rejectedAdmission.receipt.links.self;
    await readSnapshot(
      runner,
      rejectedPath,
      (run) => run.review?.proposalRevision === 1,
      'rejection review',
    );
    await getButton(runner.page, 'Refresh tasks').click();
    await getRunButton(runner.page, rejectedId).waitFor({ state: 'visible' });
    const rejectReviewer = await open('reviewer');
    assert.equal(await getLabel(rejectReviewer.page, 'Task link').inputValue(), '');
    await getRunButton(rejectReviewer.page, rejectedId).click();
    const rejectedReview = await seeRun(
      rejectReviewer,
      rejectedPath,
      (run) => run.review?.proposalRevision === 1,
      rejectedValue,
    );
    await getButton(rejectReviewer.page, 'Reject revision').click();
    const rejection = await eventually(
      () =>
        commandPosts.find(
          (post) =>
            post.role === 'reviewer' &&
            post.pathname === rejectedPath + '/commands' &&
            post.payload.decision === 'reject',
        ),
      Boolean,
      'explicit rejection',
    );
    assert.equal(rejection.status, 202);
    assert.equal(rejection.payload.type, 'review.decide');
    assert.equal(rejection.payload.proposalDigest, rejectedReview.review.proposalDigest);
    const rejectedFinal = await readSnapshot(
      rejectReviewer,
      rejectedPath,
      (run) => run.terminal && run.status === 'refused',
      'terminal refused run',
    );
    assert.deepEqual(rejectedFinal.outcome, { kind: 'refusal', reason: 'review_rejected' });
    assert.equal(rejectedFinal.review, undefined);
    await seeRun(
      rejectReviewer,
      rejectedPath,
      (run) => run.terminal && run.status === 'refused',
      'The reviewer declined this change.',
    );
    assert.equal(
      await rejectReviewer.page.getByLabel('Destination receipt', { exact: true }).count(),
      0,
    );
    const rejectionStats = await stats(rejectedFinal.operationId, rejectedReview.review.tenantId);
    assert.deepEqual(rejectionStats, { effects: 0, dispatches: 0 });
    const missingReceipt = await fetch(
      targetUrl + '/effects/' + rejectedReview.review.tenantId + '/' + rejectedFinal.operationId,
      { signal: AbortSignal.timeout(5000) },
    );
    assert.equal(missingReceipt.status, 404);
    await cleanCapture(rejectReviewer, 'rejected-run.png');
    await getButton(rejectReviewer.page, 'Refresh tasks').click();
    await getRunButton(rejectReviewer.page, rejectedId).waitFor({ state: 'visible' });
    await keyboardActivate(getButton(rejectReviewer.page, 'Disconnect'));
    await eventually(
      () =>
        getLabel(rejectReviewer.page, 'Access token').evaluate(
          (element) => document.activeElement === element,
        ),
      Boolean,
      'focus after disconnection',
    );
    assert.equal(
      await rejectReviewer.page.getByRole('region', { name: 'Available tasks' }).count(),
      0,
    );
    assert.equal(await getRunButton(rejectReviewer.page, rejectedId).count(), 0);

    const uncertainValue = 'Browser uncertain acknowledgment';
    await getLabel(runner.page, 'Proposed value').fill(uncertainValue);
    await getButton(runner.page, 'Send for review').click();
    const uncertainAdmission = await eventually(
      () => submissions[3],
      Boolean,
      'uncertain admission',
    );
    assert.equal(uncertainAdmission.status, 202);
    const uncertainId = uncertainAdmission.receipt.id;
    const uncertainPath = uncertainAdmission.receipt.links.self;
    const uncertainReview = await readSnapshot(
      runner,
      uncertainPath,
      (run) => run.review?.proposalRevision === 1,
      'uncertain proposal review',
    );
    unavailableReceipts.add(uncertainReview.operationId);
    const receiptReviewer = await open('reviewer');
    await getRunButton(receiptReviewer.page, uncertainId).click();
    await seeRun(
      receiptReviewer,
      uncertainPath,
      (run) => run.review?.proposalRevision === 1,
      uncertainValue,
    );
    await getButton(receiptReviewer.page, 'Approve revision').click();
    await readSnapshot(
      receiptReviewer,
      uncertainPath,
      (run) => run.terminal && run.status === 'unknown',
      'unknown outcome',
    );
    await seeRun(
      receiptReviewer,
      uncertainPath,
      (run) => run.terminal && run.status === 'unknown',
      'Unknown',
    );
    assert.deepEqual(await stats(uncertainReview.operationId, uncertainReview.review.tenantId), {
      effects: 1,
      dispatches: 1,
    });
    await cleanCapture(receiptReviewer, 'unknown-outcome.png');
    await getButton(receiptReviewer.page, 'Look up destination receipt').click();
    await readSnapshot(
      receiptReviewer,
      uncertainPath,
      (run) => run.reconciliation?.attempt?.result?.status === 'lookup_unavailable',
      'unavailable lookup',
    );
    await seeRun(
      receiptReviewer,
      uncertainPath,
      (run) => run.reconciliation?.attempt?.result?.status === 'lookup_unavailable',
    );
    unavailableReceipts.delete(uncertainReview.operationId);
    await getButton(receiptReviewer.page, 'Retry receipt lookup').click();
    const reconciled = await readSnapshot(
      receiptReviewer,
      uncertainPath,
      (run) => run.reconciliation?.attempt?.result?.status === 'receipt_found',
      'verified receipt',
    );
    await seeRun(
      receiptReviewer,
      uncertainPath,
      (run) => run.reconciliation?.attempt?.result?.status === 'receipt_found',
      'Destination receipt verified',
    );
    assert.match(
      await getRunButton(receiptReviewer.page, uncertainId).innerText(),
      /Needs follow-up/,
    );
    await technical(receiptReviewer.page);
    await receiptReviewer.page
      .getByText('Effect outcome unknown', { exact: true })
      .waitFor({ state: 'visible' });
    await receiptReviewer.page
      .getByText('Run outcome unknown', { exact: true })
      .waitFor({ state: 'visible' });
    assert.equal(reconciled.status, 'unknown');
    assert.deepEqual(reconciled.outcome, { kind: 'unknown' });
    const lateReceipt = reconciled.reconciliation.attempt.result.receipt;
    assert.equal(lateReceipt.value, uncertainValue);
    assert.equal(lateReceipt.operationId, uncertainReview.operationId);
    assert.deepEqual(await stats(lateReceipt.operationId, lateReceipt.tenantId), {
      effects: 1,
      dispatches: 1,
    });
    assert.equal(await getButton(receiptReviewer.page, 'Retry receipt lookup').count(), 0);
    await cleanCapture(receiptReviewer, 'receipt-reconciled.png');
    const reconnectedOwner = await open('runner', pageUrl + '&run=' + uncertainId);
    await seeRun(
      reconnectedOwner,
      uncertainPath,
      (run) => run.reconciliation?.attempt?.result?.status === 'receipt_found',
      'Destination receipt verified',
    );
    await reconnectedOwner.page
      .getByRole('heading', { name: 'Original workflow outcome' })
      .waitFor({ state: 'visible' });
    assert.equal(await getButton(reconnectedOwner.page, 'Look up destination receipt').count(), 0);
    assert.equal(await getButton(reconnectedOwner.page, 'Retry receipt lookup').count(), 0);
    const settled = await json(reconnectedOwner, uncertainPath, 200);
    assert.deepEqual(
      settled.reconciliation.attempt.result,
      reconciled.reconciliation.attempt.result,
    );
    await cleanCapture(reconnectedOwner, 'receipt-reconciled-after-reconnect.png');

    const reportText = 'Record: record-001\nObserved value: synthetic original';
    await getLabel(runner.page, 'Notice name').fill('inspection-note-browser');
    await getLabel(runner.page, 'What the notice says').fill(reportText);
    await keyboardActivate(getButton(runner.page, 'Check notice'));
    const reportAdmission = await eventually(
      () => submissions[4],
      Boolean,
      'background report admission',
    );
    assert.equal(reportAdmission.status, 202);
    assert.equal(reportAdmission.payload.workflow, 'document-report');
    assert.equal(reportAdmission.receipt.definition, 'document-report@1');
    assert(!Object.hasOwn(reportAdmission.receipt, 'operationId'));
    const reportId = reportAdmission.receipt.id,
      reportPath = reportAdmission.receipt.links.self;
    const report = await readSnapshot(
      runner,
      reportPath,
      (run) => run.outcome?.kind === 'document-report',
      'background report result',
    );
    assert.equal(report.outcome.report.status, 'matched');
    assert.equal(report.operationId, undefined);
    assert.equal(report.review, undefined);
    assert.equal(
      report.outcome.report.sourceEvidence.observedLine,
      'Observed value: synthetic original',
    );
    await seeRun(
      runner,
      reportPath,
      (run) => run.outcome?.kind === 'document-report',
      'These match',
    );
    await runner.page
      .getByRole('region', { name: 'Document report' })
      .waitFor({ state: 'visible' });
    await cleanCapture(runner, 'document-report.png');
    const reportReviewer = await open('reviewer');
    await getRunButton(reportReviewer.page, reportId).click();
    await seeRun(
      reportReviewer,
      reportPath,
      (run) => run.outcome?.kind === 'document-report',
      'These match',
    );
    assert.equal(await getButton(reportReviewer.page, 'Approve revision').count(), 0);
    assert.equal(await getButton(reportReviewer.page, 'Look up destination receipt').count(), 0);
    const storedReport = (
      await store.pool.query('SELECT execution_kind,result FROM runtime_runs WHERE id=$1', [
        reportId,
      ])
    ).rows[0];
    assert.equal(storedReport.execution_kind, 'document-report');
    assert.deepEqual(storedReport.result, report.outcome.report);
    assert.equal(
      (await store.pool.query('SELECT 1 FROM runtime_effects WHERE run_id=$1', [reportId]))
        .rowCount,
      0,
    );
    assert(
      !(await runner.page.evaluate(
        (text) => JSON.stringify(sessionStorage).includes(text),
        reportText,
      )),
    );
    await cleanCapture(reportReviewer, 'document-report-reviewer.png');

    await getLabel(runner.page, 'Proposed value').fill('Browser proposal to cancel');
    await getButton(runner.page, 'Send for review').click();
    const cancelAdmission = await eventually(
      () => submissions[5],
      Boolean,
      'cancellable admission',
    );
    const cancelId = cancelAdmission.receipt.id,
      cancelPath = cancelAdmission.receipt.links.self;
    await readSnapshot(
      runner,
      cancelPath,
      (run) => run.review?.proposalRevision === 1,
      'cancellable proposal',
    );
    const cancellable = await seeRun(
      runner,
      cancelPath,
      (run) => run.canCancel === true && run.review?.proposalRevision === 1,
      'Browser proposal to cancel',
    );
    await keyboardActivate(getButton(runner.page, 'Cancel task'), 'Space');
    const cancelPost = await eventually(
      () =>
        commandPosts.find(
          (post) =>
            post.pathname === cancelPath + '/commands' && post.payload.type === 'run.cancel',
        ),
      Boolean,
      'cancel command',
    );
    assert.equal(cancelPost.status, 202);
    assert.equal(cancelPost.payload.expectedDigest, cancellable.cancelDigest);
    const cancelledRun = await readSnapshot(
      runner,
      cancelPath,
      (run) => run.status === 'cancelled' && run.terminal,
      'cancelled outcome',
    );
    await seeRun(runner, cancelPath, (run) => run.status === 'cancelled' && run.terminal);
    assert.equal(await getButton(runner.page, 'Cancel task').count(), 0);
    const cancelStats = await stats(cancelledRun.operationId, cancellable.review.tenantId);
    assert.deepEqual(cancelStats, { effects: 0, dispatches: 0 });
    await cleanCapture(runner, 'cancelled-run.png');

    // An application-owned capability arrives through the actual headless API.
    // The browser and the same protected service operate on its compact workflow references.
    const initialArgs = { quantity: 5, note: 'inventory proposal' };
    const revisedArgs = { quantity: 9, note: 'inventory revision' };
    const customSubmit = {
      version: 1,
      workflow: 'reviewed-capability',
      requestId: randomUUID(),
      input: {
        capability: capability.capability,
        resource: capability.asset,
        args: initialArgs,
        evidence: [capability.reference],
        citations: capability.initialCitations,
      },
    };
    const otherCapabilityRunner = await open('otherTenantRunner');
    assert.deepEqual(await json(otherCapabilityRunner, '/v1/runs', 403, { body: customSubmit }), {
      error: 'reviewed_evidence_denied',
    });
    assert.equal(capability.catalogReads(), 0);
    const customAdmission = await json(runner, '/v1/runs', 202, { body: customSubmit });
    assert.equal(capability.catalogReads(), 1);
    capability.removeCatalogBytes();
    assert.equal(customAdmission.definition, 'reviewed-capability@1');
    assert.deepEqual(
      await json(runner, '/v1/chat/commands', 200, { body: customSubmit }),
      customAdmission,
    );
    assert.equal(capability.catalogReads(), 1);
    await request(runner, '/v1/runs', 409, {
      body: {
        ...customSubmit,
        input: { ...customSubmit.input, evidence: [{ ...capability.reference, revision: 8 }] },
      },
    });
    assert.equal(capability.catalogReads(), 1);
    const customId = customAdmission.id,
      customPath = customAdmission.links.self;
    const canonicalReviewed = (
      await store.pool.query('SELECT input FROM runtime_runs WHERE id=$1', [customId])
    ).rows[0].input;
    assert.deepEqual(canonicalReviewed.evidenceContext.snapshots, [
      { reference: capability.reference, content: capability.content },
    ]);
    const contextDigest = canonicalReviewed.evidenceContext.digest;
    assert.equal(canonicalReviewed.effect.contextDigest, contextDigest);
    async function visibleReviewedEvidence(session, expectedCitations) {
      await technical(session.page);
      const region = session.page.getByRole('region', { name: 'Reviewed argument citations' });
      for (const citation of expectedCitations) {
        const item = region.getByRole('listitem').filter({ hasText: citation.field });
        await item
          .getByText(citation.reference.sourceId + ' · ' + citation.reference.revision, {
            exact: true,
          })
          .waitFor({ state: 'visible' });
        await item
          .getByText(citation.startByte + '–' + citation.endByte + ' (end exclusive)', {
            exact: true,
          })
          .waitFor({ state: 'visible' });
        await item.getByText(citation.sha256, { exact: true }).waitFor({ state: 'visible' });
      }
      assert.deepEqual(
        JSON.parse(await getLabel(session.page, 'Reviewed evidence references').innerText()),
        [capability.reference],
      );
      await session.page
        .getByText('Evidence context digest', { exact: true })
        .waitFor({ state: 'visible' });
      await session.page.getByText(contextDigest, { exact: true }).waitFor({ state: 'visible' });
      assert(
        !(await session.page
          .locator('body')
          .innerText()
          .then((text) =>
            text.includes('synthetic reviewed content kept inside verified worker context'),
          )),
      );
    }
    const customLink = pageUrl + '&run=' + customId;
    const customRunner = await open('runner', customLink);
    const customReviewer = await open('reviewer');
    await getRunButton(customReviewer.page, customId).click();
    const customReview = await seeRun(
      customRunner,
      customPath,
      (run) => run.review?.kind === 'capability-review' && run.review.proposalRevision === 1,
    );
    const customFirst = customReview.review;
    assert.deepEqual(customFirst.capability, capability.capability);
    assert.deepEqual(customFirst.resource, capability.asset);
    assert.deepEqual(customFirst.args, initialArgs);
    assert.deepEqual(customFirst.evidence, [capability.reference]);
    assert.deepEqual(customFirst.citations, capability.initialCitations);
    assert.equal(customFirst.contextDigest, contextDigest);
    assert(!JSON.stringify(customReview).includes(capability.content));
    assert.deepEqual(
      (await seeRun(customReviewer, customPath, (run) => run.review?.proposalRevision === 1))
        .review,
      customFirst,
    );
    for (const session of [customRunner, customReviewer]) {
      await technical(session.page);
      assert.deepEqual(
        JSON.parse(await getLabel(session.page, 'Reviewed resource').innerText()),
        capability.asset,
      );
      assert.deepEqual(
        JSON.parse(await getLabel(session.page, 'Reviewed arguments').innerText()),
        initialArgs,
      );
      await technical(session.page);
      await session.page
        .getByText(customFirst.proposalDigest, { exact: true })
        .waitFor({ state: 'visible' });
      await visibleReviewedEvidence(session, capability.initialCitations);
    }
    assert.deepEqual(capability.record(), { version: 7, quantity: 1 });
    assert.deepEqual(capability.stats(customFirst.operationId), { effects: 0, dispatches: 0 });
    await cleanCapture(customReviewer, 'capability-revision-1.png');
    const beforeCustom = eventsFrom(
      await (await request(customReviewer, customPath + '/events?after=0', 200)).text(),
    );
    const customCursor = beforeCustom.at(-1).id;
    await request(customRunner, customPath + '/commands', 400, {
      body: {
        version: 1,
        type: 'proposal.revise-capability',
        requestId: randomUUID(),
        expectedDigest: customFirst.proposalDigest,
        args: revisedArgs,
        evidence: [{ ...capability.reference, revision: 8 }],
      },
    });
    const revisionField = getLabel(customRunner.page, 'Revised arguments (JSON object)');
    await revisionField.fill('[]');
    assert.equal(await getButton(customRunner.page, 'Save revision').isDisabled(), true);
    await checkAX(customRunner, 'invalid runner revision', {
      present: [
        {
          role: 'textbox',
          name: 'Revised arguments (JSON object)',
          disabled: false,
          invalid: true,
        },
        { role: 'button', name: 'Save revision', disabled: true },
        { role: 'button', name: 'Cancel task', disabled: false },
      ],
      absent: [
        { role: 'button', name: 'Approve revision' },
        { role: 'button', name: 'Reject revision' },
      ],
    });
    const citationField = getLabel(customRunner.page, 'Revised citations (JSON array)');
    assert.deepEqual(JSON.parse(await citationField.inputValue()), capability.initialCitations);
    await revisionField.fill(JSON.stringify(initialArgs));
    await citationField.fill(JSON.stringify(capability.revisedCitations));
    assert.equal(await getButton(customRunner.page, 'Save revision').isDisabled(), false);
    await revisionField.fill(JSON.stringify(revisedArgs));
    await citationField.fill('{}');
    assert.equal(await getButton(customRunner.page, 'Save revision').isDisabled(), true);
    assert.equal(await citationField.getAttribute('aria-invalid'), 'true');
    await citationField.fill(JSON.stringify(capability.revisedCitations));
    await checkAX(customRunner, 'valid runner revision', {
      present: [
        {
          role: 'textbox',
          name: 'Revised arguments (JSON object)',
          disabled: false,
          invalid: false,
        },
        {
          role: 'textbox',
          name: 'Revised citations (JSON array)',
          disabled: false,
          invalid: false,
        },
        { role: 'button', name: 'Save revision', disabled: false },
      ],
    });
    await keyboardActivate(getButton(customRunner.page, 'Save revision'));
    const customRevision = await eventually(
      () =>
        commandPosts.find(
          (post) =>
            post.pathname === customPath + '/commands' &&
            post.payload.type === 'proposal.revise-capability',
        ),
      Boolean,
      'capability revision',
    );
    assert.equal(customRevision.status, 202);
    assert.equal(customRevision.payload.expectedDigest, customFirst.proposalDigest);
    assert.deepEqual(customRevision.payload.args, revisedArgs);
    assert.deepEqual(customRevision.payload.citations, capability.revisedCitations);
    const customUpdated = await seeRun(
      customRunner,
      customPath,
      (run) => run.review?.proposalRevision === 2,
    );
    const customSecond = customUpdated.review;
    assert.deepEqual(customSecond.resource, capability.asset);
    assert.deepEqual(customSecond.args, revisedArgs);
    assert.deepEqual(customSecond.evidence, customFirst.evidence);
    assert.deepEqual(customSecond.citations, capability.revisedCitations);
    assert.equal(customSecond.contextDigest, contextDigest);
    assert(!JSON.stringify(customUpdated).includes(capability.content));
    assert.equal(capability.catalogReads(), 1);
    assert.deepEqual(
      (await store.pool.query('SELECT input FROM runtime_runs WHERE id=$1', [customId])).rows[0]
        .input,
      canonicalReviewed,
    );
    for (const table of ['runtime_proposals', 'runtime_revisions']) {
      const proposals = (
        await store.pool.query('SELECT input FROM ' + table + ' WHERE run_id=$1', [customId])
      ).rows;
      assert(proposals.length > 0);
      for (const { input } of proposals) {
        assert.equal(input.evidenceContext, undefined);
        assert(!JSON.stringify(input).includes(capability.content));
        assert.deepEqual(input.effect.evidence, [capability.reference]);
        assert.deepEqual(
          input.effect.citations,
          input.effect.operationId === customFirst.operationId
            ? capability.initialCitations
            : capability.revisedCitations,
        );
        assert.equal(input.effect.contextDigest, contextDigest);
      }
    }
    assert.notEqual(customFirst.operationId, customSecond.operationId);
    assert.notEqual(customFirst.proposalDigest, customSecond.proposalDigest);
    await technical(customRunner.page);
    assert.deepEqual(
      JSON.parse(await getLabel(customRunner.page, 'Reviewed arguments').innerText()),
      revisedArgs,
    );
    await eventually(
      () => json(customRunner, customRevision.receipt.links.self, 200),
      (result) => result.delivery?.status === 'applied',
      'capability revision delivery',
    );
    assert.deepEqual(
      await json(customRunner, customPath + '/commands', 200, { body: customRevision.payload }),
      customRevision.receipt,
    );

    // The disconnected review state still shows the old proposal until explicit refresh.
    await technical(customReviewer.page);
    assert.deepEqual(
      JSON.parse(await getLabel(customReviewer.page, 'Reviewed arguments').innerText()),
      initialArgs,
    );
    await keyboardActivate(getButton(customReviewer.page, 'Approve revision'), 'Space');
    const customStale = await eventually(
      () =>
        commandPosts.find(
          (post) => post.pathname === customPath + '/commands' && post.role === 'reviewer',
        ),
      Boolean,
      'stale capability approval',
    );
    assert.equal(customStale.status, 409);
    assert.equal(customStale.receipt.error, 'review_not_current');
    assert.equal(customStale.payload.proposalDigest, customFirst.proposalDigest);
    await customReviewer.page
      .getByRole('status')
      .filter({ hasText: 'review_not_current' })
      .waitFor({ state: 'visible' });
    const currentApproval = {
      version: 1,
      type: 'review.decide',
      decision: 'approve',
      proposalDigest: customSecond.proposalDigest,
      requestId: randomUUID(),
    };
    const customSelf = await open('selfReviewer', customLink);
    await seeRun(customSelf, customPath, (run) => run.review?.proposalRevision === 2);
    await keyboardActivate(getButton(customSelf.page, 'Approve revision'));
    const selfDenied = await eventually(
      () =>
        commandPosts.find(
          (post) => post.pathname === customPath + '/commands' && post.role === 'selfReviewer',
        ),
      Boolean,
      'self capability approval denial',
    );
    assert.equal(selfDenied.status, 403);
    assert.equal(selfDenied.receipt.error, 'self_review_denied');
    await customSelf.page
      .getByRole('status')
      .filter({ hasText: 'self_review_denied' })
      .waitFor({ state: 'visible' });
    const customDenied = [];
    for (const role of ['otherTenant', 'otherRunner']) {
      const peer = await open(role, customLink);
      await peer.page
        .getByRole('status')
        .filter({ hasText: 'Task or receipt not found for this account.' })
        .waitFor({ state: 'visible' });
      assert.equal(await getLabel(peer.page, 'Reviewed arguments').count(), 0);
      assert.equal(await getLabel(peer.page, 'Reviewed resource').count(), 0);
      assert.equal(
        await peer.page.getByRole('region', { name: 'Reviewed argument citations' }).count(),
        0,
      );
      assert.deepEqual(await json(peer, customPath, 404), { error: 'run_not_found' });
      assert.deepEqual(
        await json(peer, customPath + '/commands', 404, {
          body: { ...currentApproval, requestId: randomUUID() },
        }),
        { error: 'run_not_found' },
      );
      assert.deepEqual(await json(peer, customPath + '/events?after=0', 404), {
        error: 'run_not_found',
      });
      customDenied.push({ role, status: 404 });
    }
    assert.deepEqual(capability.stats(customFirst.operationId), { effects: 0, dispatches: 0 });
    assert.deepEqual(capability.stats(customSecond.operationId), { effects: 0, dispatches: 0 });
    assert.deepEqual(capability.record(), { version: 7, quantity: 1 });
    const currentCustom = await seeRun(
      customReviewer,
      customPath,
      (run) => run.review?.proposalRevision === 2,
    );
    assert.equal(currentCustom.review.proposalDigest, customSecond.proposalDigest);
    await technical(customReviewer.page);
    assert.deepEqual(
      JSON.parse(await getLabel(customReviewer.page, 'Reviewed arguments').innerText()),
      revisedArgs,
    );
    await technical(customReviewer.page);
    await customReviewer.page
      .getByText(customSecond.proposalDigest, { exact: true })
      .waitFor({ state: 'visible' });
    await visibleReviewedEvidence(customReviewer, capability.revisedCitations);
    await customReviewer.page.reload();
    snapshots.delete(customReviewer.page);
    await connect(customReviewer);
    await getButton(customReviewer.page, 'Open task').click();
    assert.equal(
      (await seeRun(customReviewer, customPath, (run) => run.review?.proposalRevision === 2)).review
        .proposalDigest,
      customSecond.proposalDigest,
    );
    await visibleReviewedEvidence(customReviewer, capability.revisedCitations);
    await cleanCapture(customReviewer, 'capability-revision-2.png');
    const pendingCapabilityMobile = await open('reviewer', customLink, { width: 390, height: 844 });
    await seeRun(pendingCapabilityMobile, customPath, (run) => run.review?.proposalRevision === 2);
    await visibleReviewedEvidence(pendingCapabilityMobile, capability.revisedCitations);
    assert.equal(
      await pendingCapabilityMobile.page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
      true,
    );
    await cleanCapture(pendingCapabilityMobile, 'capability-evidence-review-mobile.png');
    const reviewerActions = [
      { role: 'button', name: 'Approve revision', disabled: false },
      { role: 'button', name: 'Reject revision', disabled: false },
    ];
    for (const [session, stage] of [
      [customReviewer, 'revised reviewer desktop'],
      [pendingCapabilityMobile, 'revised reviewer mobile'],
    ]) {
      await checkAX(session, stage, {
        present: [
          ...reviewerActions,
          { role: 'heading', name: 'Proposed change' },
          { role: 'link', name: 'Link to this task' },
        ],
        absent: [
          { role: 'button', name: 'Save revision' },
          { role: 'button', name: 'Cancel task' },
          { role: 'textbox', name: 'Revised arguments (JSON object)' },
          { role: 'textbox', name: 'Revised citations (JSON array)' },
        ],
      });
    }
    busyReviewGate = {
      path: customPath + '/commands',
      digest: customSecond.proposalDigest,
      reached: false,
      ...Promise.withResolvers(),
    };
    await keyboardActivate(getButton(customReviewer.page, 'Approve revision'), 'Space');
    await eventually(() => busyReviewGate.reached, Boolean, 'held reviewer approval');
    await checkAX(customReviewer, 'approval pending', {
      present: reviewerActions.map((action) => ({ ...action, disabled: true })),
    });
    await cleanCapture(customReviewer, 'accessibility-approval-pending.png');
    busyReviewGate.resolve();
    const customApproved = await eventually(
      () =>
        commandPosts.find(
          (post) =>
            post.pathname === customPath + '/commands' &&
            post.role === 'reviewer' &&
            post.status === 202,
        ),
      Boolean,
      'current capability approval',
    );
    assert.equal(customApproved.payload.proposalDigest, customSecond.proposalDigest);
    const customTerminal = await seeRun(
      customReviewer,
      customPath,
      (run) => run.terminal && run.status === 'succeeded',
    );
    assert.equal(customTerminal.outcome.kind, 'effect-receipt');
    const customReceipt = customTerminal.outcome.receipt;
    assert.equal(customReceipt.kind, 'capability-receipt');
    assert.equal(customReceipt.proposalDigest, customSecond.proposalDigest);
    assert.equal(customReceipt.operationId, customSecond.operationId);
    assert.deepEqual(customReceipt, capability.receipt(customSecond.operationId));
    assert.deepEqual(capability.record(), { version: 8, quantity: 9 });
    assert.deepEqual(capability.stats(customFirst.operationId), { effects: 0, dispatches: 0 });
    assert.deepEqual(capability.stats(customSecond.operationId), { effects: 1, dispatches: 1 });
    assert.equal(capability.lookupReads(), 1);
    await technical(customReviewer.page);
    await customReviewer.page
      .getByRole('heading', { name: 'Receipt evidence' })
      .waitFor({ state: 'visible' });
    assert.deepEqual(
      JSON.parse(await getLabel(customReviewer.page, 'Receipt evidence').innerText()),
      customReceipt.evidence,
    );
    const appliedCustom = await eventually(
      () => json(customReviewer, customApproved.receipt.links.self, 200),
      (result) => result.delivery?.status === 'applied',
      'capability approval delivery',
    );
    assert.deepEqual(appliedCustom.result, { status: 'applied' });
    const customAudit = (
      await store.pool.query(
        'SELECT principal, action FROM runtime_audit WHERE run_id=$1 ORDER BY id',
        [customId],
      )
    ).rows;
    assert.deepEqual(
      customAudit
        .filter((row) => ['admit', 'revise', 'approve'].includes(row.action))
        .map((row) => [row.action, row.principal.actorId]),
      [
        ['admit', 'alex'],
        ['revise', 'alex'],
        ['approve', 'robin'],
      ],
    );
    assert.deepEqual(
      await json(customReviewer, customPath + '/commands', 200, { body: customApproved.payload }),
      customApproved.receipt,
    );
    assert.deepEqual(
      (
        await store.pool.query(
          'SELECT principal, action FROM runtime_audit WHERE run_id=$1 ORDER BY id',
          [customId],
        )
      ).rows,
      customAudit,
    );
    const customEffects = (
      await store.pool.query(
        'SELECT operation_id,status,epoch,result FROM runtime_effects WHERE run_id=$1',
        [customId],
      )
    ).rows;
    assert.equal(customEffects.length, 2);
    assert.equal(
      customEffects.find((row) => row.operation_id === customFirst.operationId).status,
      'superseded',
    );
    assert.deepEqual(
      customEffects.find((row) => row.operation_id === customSecond.operationId).result.receipt,
      customReceipt,
    );
    await cleanCapture(customReviewer, 'capability-receipt.png');
    await customReviewer.page.reload();
    snapshots.delete(customReviewer.page);
    await connect(customReviewer);
    await getButton(customReviewer.page, 'Open task').click();
    const reloadedCustom = await seeRun(
      customReviewer,
      customPath,
      (run) => run.terminal && run.status === 'succeeded',
    );
    assert.deepEqual(reloadedCustom.outcome.receipt, customReceipt);
    const customMobile = await open('reviewer', customLink, { width: 390, height: 844 });
    await seeRun(customMobile, customPath, (run) => run.terminal && run.status === 'succeeded');
    await technical(customMobile.page);
    await technical(customReviewer.page);
    assert.deepEqual(
      JSON.parse(await getLabel(customMobile.page, 'Receipt evidence').innerText()),
      customReceipt.evidence,
    );
    const customEvents = eventsFrom(
      await (await request(customMobile, customPath + '/events?after=0', 200)).text(),
    );
    const customResumed = eventsFrom(
      await (await request(customMobile, customPath + '/events?after=' + customCursor, 200)).text(),
    );
    assert.deepEqual(customEvents.slice(0, beforeCustom.length), beforeCustom);
    assert.deepEqual(
      customResumed,
      customEvents.filter((event) => event.id > customCursor),
    );
    assert(customResumed.length > 0);
    for (const session of [customReviewer, customMobile]) {
      for (const event of customEvents)
        await session.page
          .getByText('run_event #' + event.id, { exact: true })
          .waitFor({ state: 'visible' });
      assert.deepEqual(
        JSON.parse(await getLabel(session.page, 'Receipt evidence').innerText()),
        customReceipt.evidence,
      );
    }
    assert.equal(
      await customMobile.page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
      true,
    );
    assert.deepEqual(capability.stats(customSecond.operationId), { effects: 1, dispatches: 1 });
    assert.equal(capability.lookupReads(), 1);
    assert.equal(capability.catalogReads(), 1);
    assert.equal(capability.contextDispatches(), 1);
    const reviewedScheduler = capability.scheduler();
    assert.deepEqual(
      reviewedScheduler.filter((entry) => entry.name === 'start').map((entry) => entry.payload),
      [
        [
          {
            runId: customId,
            proposalDigest: customFirst.proposalDigest,
            expiresAt: canonicalReviewed.expiresAt,
          },
        ],
      ],
    );
    const payloads = JSON.stringify(reviewedScheduler);
    assert(!payloads.includes(capability.content));
    assert(!payloads.includes(capability.reference.sourceId));
    assert(!payloads.includes(contextDigest));
    assert(!JSON.stringify(customEvents).includes(capability.content));
    assert(!JSON.stringify(customTerminal).includes(capability.content));
    for (const [session, stage] of [
      [customReviewer, 'reconnected final desktop'],
      [customMobile, 'final mobile'],
    ]) {
      await checkAX(session, stage, {
        present: [
          { role: 'heading', name: 'What happened' },
          { role: 'region', name: 'Destination receipt' },
          { role: 'heading', name: 'Receipt evidence' },
          { role: 'heading', name: 'Persisted replay' },
          { role: 'StaticText', name: 'Run succeeded' },
        ],
        absent: [
          { role: 'button', name: 'Approve revision' },
          { role: 'button', name: 'Reject revision' },
          { role: 'textbox', name: 'Revised arguments (JSON object)' },
        ],
      });
    }
    await cleanCapture(customMobile, 'capability-receipt-mobile.png');

    // A pinned report arrives through the actual HTTP service. The worker cannot
    // acquire evidence again: the catalog becomes unavailable before module use.
    const evidenceCommand = {
      version: 1,
      workflow: 'document-report',
      requestId: randomUUID(),
      input: {
        ...reportEvidence.source,
        module: reportEvidence.module,
        evidence: [reportEvidence.reference],
      },
    };
    const otherEvidenceRunner = await open('otherTenantRunner');
    assert.deepEqual(await json(otherEvidenceRunner, '/v1/runs', 403, { body: evidenceCommand }), {
      error: 'report_evidence_denied',
    });
    assert.equal(reportEvidence.catalogReads(), 0);
    const evidenceAdmission = await json(runner, '/v1/runs', 202, { body: evidenceCommand });
    assert.equal(evidenceAdmission.definition, 'document-report@1');
    assert(!Object.hasOwn(evidenceAdmission, 'operationId'));
    assert.equal(reportEvidence.catalogReads(), 1);
    // Release even if a later HTTP assertion fails; no held activity survives shutdown.
    reportEvidence.release();
    assert.deepEqual(
      await json(runner, '/v1/chat/commands', 200, { body: evidenceCommand }),
      evidenceAdmission,
    );
    assert.equal(reportEvidence.catalogReads(), 1);
    const evidenceId = evidenceAdmission.id,
      evidencePath = evidenceAdmission.links.self;
    const evidenceLink = pageUrl + '&run=' + evidenceId;
    const evidenceReviewer = await open('reviewer');
    await getRunButton(evidenceReviewer.page, evidenceId).click();
    const evidenceRun = await seeRun(
      evidenceReviewer,
      evidencePath,
      (run) => run.terminal && run.outcome?.kind === 'module-report',
    );
    const evidenceResult = evidenceRun.outcome.report;
    assert.equal(evidenceRun.status, 'succeeded');
    assert.equal(evidenceRun.operationId, undefined);
    assert.equal(evidenceRun.review, undefined);
    assert.deepEqual(evidenceResult.module, reportEvidence.module);
    assert.deepEqual(evidenceResult.evidence, [reportEvidence.reference]);
    assert.deepEqual(evidenceResult.output, reportEvidence.expected);
    assert.deepEqual(evidenceResult.citations, reportEvidence.citations);
    assert.equal(
      evidenceResult.citationsDigest,
      reportEvidence.digest([
        'report-citations-v1',
        evidenceResult.contextDigest,
        evidenceResult.outputDigest,
        reportEvidence.citations,
      ]),
    );
    assert.equal(evidenceResult.outputDigest, reportEvidence.digest(reportEvidence.expected));
    assert.equal(
      evidenceResult.sourceDigest,
      reportEvidence.digest({ ...reportEvidence.source, evidence: [reportEvidence.reference] }),
    );
    const evidenceStored = (
      await store.pool.query(
        'SELECT input,result,principal,execution_kind FROM runtime_runs WHERE id=$1',
        [evidenceId],
      )
    ).rows[0];
    assert.equal(evidenceStored.execution_kind, 'document-report');
    assert.equal(evidenceStored.input.sourceDigest, reportEvidence.digest(evidenceCommand.input));
    assert.deepEqual(evidenceStored.result, evidenceResult);
    assert.deepEqual(evidenceStored.input.evidenceContext.snapshots, [
      { reference: reportEvidence.reference, content: reportEvidence.content },
    ]);
    assert.equal(evidenceResult.contextDigest, evidenceStored.input.evidenceContext.digest);
    assert.deepEqual(
      reportEvidence.starts().filter((args) => args[0] === evidenceId),
      [[evidenceId, evidenceStored.input.sourceDigest]],
    );
    assert(!JSON.stringify(reportEvidence.starts()).includes(reportEvidence.reference.sourceId));
    assert(!JSON.stringify(reportEvidence.starts()).includes(reportEvidence.content));
    assert(!JSON.stringify(evidenceRun).includes(reportEvidence.content));
    assert.equal(
      (await store.pool.query('SELECT 1 FROM runtime_effects WHERE run_id=$1', [evidenceId]))
        .rowCount,
      0,
    );
    assert.equal(reportEvidence.catalogReads(), 1);
    assert.equal(reportEvidence.moduleRuns(), 1);
    async function visibleEvidence(session) {
      const output = session.page.getByRole('region', { name: 'Report results' });
      await output.getByText('Expected quantity', { exact: true }).waitFor();
      await output.getByText('9', { exact: true }).waitFor();
      await output.getByText('Matched', { exact: true }).waitFor();
      await output.getByText('Yes', { exact: true }).waitFor();
      await technical(session.page);
      const region = session.page.getByRole('region', { name: 'Module report' });
      await region
        .getByRole('heading', { name: reportEvidence.module.id })
        .waitFor({ state: 'visible' });
      await region
        .getByText(evidenceResult.contextDigest, { exact: true })
        .waitFor({ state: 'visible' });
      await region
        .getByText(evidenceResult.sourceDigest, { exact: true })
        .waitFor({ state: 'visible' });
      assert.deepEqual(
        JSON.parse(await getLabel(session.page, 'Versioned evidence references').innerText()),
        [reportEvidence.reference],
      );
      assert.deepEqual(
        JSON.parse(await getLabel(session.page, 'Validated module result').innerText()),
        reportEvidence.expected,
      );
      assert(
        !(await region
          .innerText()
          .then((text) => text.includes('synthetic snapshot content kept off the public result'))),
      );
      const citationRegion = region.getByRole('region', { name: 'Evidence citations' });
      await citationRegion
        .getByRole('heading', { name: 'Evidence citations' })
        .waitFor({ state: 'visible' });
      await citationRegion
        .getByText(evidenceResult.citationsDigest, { exact: true })
        .waitFor({ state: 'visible' });
      for (const citation of reportEvidence.citations) {
        const entry = citationRegion.getByRole('listitem').filter({ hasText: citation.field });
        await entry.getByText(citation.sha256, { exact: true }).waitFor({ state: 'visible' });
        await entry
          .getByText(`${citation.startByte}–${citation.endByte} (end exclusive)`, { exact: true })
          .waitFor({ state: 'visible' });
      }
      assert.equal(await getButton(session.page, 'Approve revision').count(), 0);
    }
    await visibleEvidence(evidenceReviewer);
    await cleanCapture(evidenceReviewer, 'module-evidence-report.png');
    await evidenceReviewer.page.reload();
    snapshots.delete(evidenceReviewer.page);
    await connect(evidenceReviewer);
    await getButton(evidenceReviewer.page, 'Open task').click();
    const reloadedEvidence = await seeRun(
      evidenceReviewer,
      evidencePath,
      (run) => run.terminal && run.outcome?.kind === 'module-report',
    );
    assert.deepEqual(reloadedEvidence.outcome, evidenceRun.outcome);
    await visibleEvidence(evidenceReviewer);
    const evidenceEvents = eventsFrom(
      await (await request(evidenceReviewer, evidencePath + '/events?after=0', 200)).text(),
    );
    assert(evidenceEvents.length > 1);
    assert(!JSON.stringify(evidenceEvents).includes(reportEvidence.content));
    await technical(evidenceReviewer.page);
    for (const event of evidenceEvents)
      await evidenceReviewer.page
        .getByText('run_event #' + event.id, { exact: true })
        .waitFor({ state: 'visible' });
    await cleanCapture(evidenceReviewer, 'module-evidence-report-reloaded.png');
    const evidenceDenied = [];
    for (const role of ['otherTenant', 'otherRunner']) {
      const peer = await open(role, evidenceLink);
      await peer.page
        .getByRole('status')
        .filter({ hasText: 'Task or receipt not found for this account.' })
        .waitFor({ state: 'visible' });
      assert.equal(await getLabel(peer.page, 'Versioned evidence references').count(), 0);
      assert.equal(await getLabel(peer.page, 'Validated module result').count(), 0);
      assert.equal(await peer.page.getByRole('region', { name: 'Evidence citations' }).count(), 0);
      assert.deepEqual(await json(peer, evidencePath, 404), { error: 'run_not_found' });
      assert.deepEqual(await json(peer, evidencePath + '/events?after=0', 404), {
        error: 'run_not_found',
      });
      if (role === 'otherRunner') await request(peer, '/v1/runs', 409, { body: evidenceCommand });
      evidenceDenied.push({ role, status: 404 });
    }
    assert.equal(reportEvidence.catalogReads(), 1);
    assert.equal(reportEvidence.moduleRuns(), 1);

    // Insert a separate synthetic historical fixture into the launcher's own
    // disposable database. The original completed report remains untouched.
    const historicalId = randomUUID();
    const historicalCommand = { ...evidenceCommand, requestId: randomUUID() };
    const historicalInput = {
      ...evidenceStored.input,
      runId: historicalId,
      command: { ...evidenceStored.input.command, requestId: historicalCommand.requestId },
      evidenceContext: {
        ...evidenceStored.input.evidenceContext,
        digest: reportEvidence.digest([
          'evidence-context-v1',
          evidenceStored.input.tenantId,
          historicalId,
          evidenceStored.input.sourceDigest,
          historicalCommand.input.evidence,
        ]),
      },
    };
    const historical = {
      version: 1,
      kind: 'report-content-retired',
      runId: historicalId,
      tenantId: historicalInput.tenantId,
      requestId: historicalCommand.requestId,
      requestHash: reportEvidence.digest(historicalInput.command),
      owner: evidenceStored.principal.actorId,
      sourceDigest: historicalInput.sourceDigest,
      inputDigest: reportEvidence.digest(historicalInput),
      expiresAt: historicalInput.expiresAt,
      retiredAt: Date.now(),
      terminalStatus: 'succeeded',
      module: reportEvidence.module,
    };
    await store.tx(async (c) => {
      await c.query(
        'INSERT INTO runtime_runs(id,tenant_id,request_id,input,request_hash,principal,status,current_digest,execution_kind,report_epoch) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1)',
        [
          historicalId,
          historical.tenantId,
          historical.requestId,
          historical,
          historical.requestHash,
          evidenceStored.principal,
          historical.terminalStatus,
          historical.sourceDigest,
          'document-report',
        ],
      );
      await c.query('INSERT INTO shared_runs VALUES($1,$2,$3,$4)', [
        historicalId,
        'document-report',
        historical.owner,
        reportEvidence.digest(historicalCommand),
      ]);
      await c.query(
        "INSERT INTO runtime_outbox(id,kind,reference_id,dispatched,delivery_status) VALUES($1,'start',$2,true,'applied')",
        ['start/' + historicalId, historicalId],
      );
      for (const [key, type] of [
        ['admission', 'admitted'],
        ['terminal', 'succeeded'],
        ['retention', 'report_content_retired'],
      ])
        await c.query('INSERT INTO runtime_events(run_id,source_key,type) VALUES($1,$2,$3)', [
          historicalId,
          key,
          type,
        ]);
    });
    const historicalReceipt = await json(runner, '/v1/runs', 200, { body: historicalCommand });
    assert.equal(historicalReceipt.id, historicalId);
    assert.deepEqual(
      await json(runner, '/v1/chat/commands', 200, { body: historicalCommand }),
      historicalReceipt,
    );
    const retiredReviewer = await open('reviewer', pageUrl + '&run=' + historicalId);
    const retiredSnapshot = await seeRun(
      retiredReviewer,
      historicalReceipt.links.self,
      (run) => run.terminal && run.contentRetired,
    );
    assert.equal(retiredSnapshot.status, 'succeeded');
    assert.equal(retiredSnapshot.outcome, undefined);
    await retiredReviewer.page
      .getByText('Report content retired. Run status and audit history remain available.')
      .waitFor({ state: 'visible' });
    assert.equal(await getLabel(retiredReviewer.page, 'Validated module result').count(), 0);
    const historicalEvents = eventsFrom(
      await (
        await request(retiredReviewer, historicalReceipt.links.self + '/events?after=0', 200)
      ).text(),
    );
    assert.deepEqual(
      historicalEvents.map((event) => event.type),
      ['admitted', 'succeeded', 'report_content_retired'],
    );
    await technical(retiredReviewer.page);
    for (const event of historicalEvents)
      await retiredReviewer.page
        .getByText('run_event #' + event.id, { exact: true })
        .waitFor({ state: 'visible' });
    await checkAX(retiredReviewer, 'historical report content retired', {
      present: [
        { role: 'heading', name: 'Run snapshot' },
        { role: 'heading', name: 'Persisted replay' },
        { role: 'StaticText', name: 'Run succeeded' },
        { role: 'StaticText', name: 'report content retired' },
      ],
      statusText: 'Report content retired. Run status and audit history remain available.',
      absent: [
        { role: 'region', name: 'Module report' },
        { role: 'button', name: 'Approve revision' },
        { role: 'button', name: 'Reject revision' },
      ],
    });
    await cleanCapture(retiredReviewer, 'historical-report-content-retired.png');
    assert.equal(reportEvidence.catalogReads(), 1);
    assert.equal(reportEvidence.moduleRuns(), 1);
    assert.equal(
      (await store.pool.query('SELECT 1 FROM runtime_effects WHERE run_id=$1', [historicalId]))
        .rowCount,
      0,
    );
    assert.deepEqual(
      (await json(evidenceReviewer, evidencePath, 200)).outcome,
      evidenceRun.outcome,
    );

    const withdrawalAdmission = await json(runner, '/v1/runs', 202, {
      body: {
        version: 1,
        workflow: 'synthetic-update',
        requestId: randomUUID(),
        input: { value: 'Browser role withdrawal', scenario: 'normal' },
      },
    });
    const withdrawalPath = withdrawalAdmission.links.self;
    const withdrawalId = withdrawalAdmission.id;
    const withdrawalLink = pageUrl + '&run=' + withdrawalId;
    const withdrawalOwner = await open('runner', withdrawalLink);
    const withdrawalReviewer = await open('withdrawnReviewer', withdrawalLink);
    const withdrawalReview = await seeRun(
      withdrawalReviewer,
      withdrawalPath,
      (run) => run.review?.proposalRevision === 1,
      'Browser role withdrawal',
    );
    roleWithdrawal.arm(withdrawalId);
    await getButton(withdrawalReviewer.page, 'Approve revision').click();
    const withdrawalFinal = await readSnapshot(
      withdrawalOwner,
      withdrawalPath,
      (run) => run.terminal && run.status === 'failed',
      'terminal role withdrawal',
    );
    assert.deepEqual(withdrawalFinal.outcome, { kind: 'refusal', reason: 'role_revoked' });
    assert.equal(withdrawalFinal.operationId, withdrawalReview.review.operationId);
    assert.deepEqual(await json(withdrawalReviewer, withdrawalPath, 403), {
      error: 'role_revoked',
    });
    const withdrawalStats = await stats(withdrawalFinal.operationId, 'tenant-a');
    assert.deepEqual(withdrawalStats, { effects: 0, dispatches: 0 });
    await withdrawalOwner.page.reload();
    await connect(withdrawalOwner);
    await seeRun(
      withdrawalOwner,
      withdrawalPath,
      (run) => run.terminal && run.status === 'failed',
      'A required role was withdrawn.',
    );
    await technical(withdrawalOwner.page);
    await withdrawalOwner.page
      .getByText('Effect blocked by role withdrawal', { exact: true })
      .waitFor({ state: 'visible' });
    assert.equal(await withdrawalOwner.page.getByLabel('Destination receipt').count(), 0);
    const withdrawalEvents = eventsFrom(
      await (await request(withdrawalOwner, withdrawalPath + '/events?after=0', 200)).text(),
    );
    assert.deepEqual(
      withdrawalEvents.map((event) => event.type),
      ['admitted', 'awaiting_review', 'approved', 'effect_role_revoked', 'failed'],
    );
    await checkAX(withdrawalOwner, 'role withdrawal outcome', {
      present: [
        { role: 'heading', name: 'What happened' },
        { role: 'StaticText', name: 'A required role was withdrawn.' },
        { role: 'heading', name: 'Persisted replay' },
        { role: 'StaticText', name: 'Effect blocked by role withdrawal' },
      ],
      absent: [{ role: 'button', name: 'Approve revision' }],
    });
    await cleanCapture(withdrawalOwner, 'role-withdrawal.png');

    assert.deepEqual(blocked, [], 'Browser attempted requests outside isolated origin');

    const result = {
      browserVersion: browser.version(),
      runId,
      admissionRetryAcrossReload: true,
      recoveredLinkAfterReadFailure: failedFirstRead,
      lostAdmissionAcknowledgment: {
        requestId: first.payload.requestId,
        statuses: [first.status, retry.status],
        sameReceipt: true,
      },
      revisions: [
        { revision: 1, digest: digest1, operationId: operation1, ...originalStats },
        { revision: 2, digest: digest2, operationId: operation2, ...revisedStats },
      ],
      staleApproval: { status: stale.status, code: stale.receipt.error },
      duplicateApproval: {
        status: 200,
        sameReceipt: true,
        commandId: accepted.receipt.commandId,
        unchangedAudit: true,
        unchangedDestinationStats: true,
      },
      denied,
      unauthenticated: 401,
      fixtureIdentityDenied: 403,
      independentReceipt,
      audit: decisions,
      persistedEvents: completeEvents,
      resumeCursor: cursor,
      replayedEvents: resumedEvents.length,
      successReplay,
      successResumeCursor,
      successResumedEvents,
      replayDiagnostics: {
        traceId,
        committedEventTimes: completeEvents.map((event) => event.occurredAt),
      },
      accessibilityTree: {
        scope: 'Chromium CDP AX tree; no assistive technology or OS screen reader',
        assertions: axAssertions,
      },
      automatedAccessibility,
      keyboardNavigation: {
        connect: true,
        reviewDiscovery: true,
        reviewAction: true,
        reportSubmit: true,
        cancel: true,
        disconnectFocus: true,
      },
      discovery: {
        reviewerOpenedWithoutLink: true,
        runnerOwnRun: true,
        denied: ['selfReviewer', 'otherTenant', 'otherRunner'],
        clearedOnDisconnect: true,
      },
      rejection: {
        id: rejectedId,
        operationId: rejectedFinal.operationId,
        digest: rejection.payload.proposalDigest,
        status: rejectedFinal.status,
        receiptAbsent: true,
        ...rejectionStats,
      },
      reconciliation: {
        id: uncertainId,
        originalOutcome: reconciled.outcome,
        receipt: lateReceipt,
        ownerReconnect: true,
        effects: 1,
        dispatches: 1,
      },
      documentReport: {
        id: reportId,
        result: storedReport.result,
        operationAbsent: true,
        reviewerDiscovered: true,
      },
      cancellation: { id: cancelId, status: cancelledRun.status, ...cancelStats },
      reviewedCapability: {
        id: customId,
        capability: capability.capability,
        databaseAccess: 'tenant-map',
        scheduler: 'controlled',
        admissionRetry: true,
        revisionRetry: true,
        reviewedProposals: [customFirst, customSecond],
        duplicateApproval: true,
        duplicateActivityReplay: true,
        lostAcknowledgmentRecovered: true,
        revisions: [
          {
            digest: customFirst.proposalDigest,
            operationId: customFirst.operationId,
            ...capability.stats(customFirst.operationId),
          },
          {
            digest: customSecond.proposalDigest,
            operationId: customSecond.operationId,
            ...capability.stats(customSecond.operationId),
          },
        ],
        denied: [
          { role: 'staleReviewer', status: customStale.status },
          { role: 'selfReviewer', status: selfDenied.status },
          ...customDenied,
        ],
        record: capability.record(),
        receipt: customReceipt,
        lookupReads: capability.lookupReads(),
        evidence: {
          reference: capability.reference,
          contextDigest,
          catalogReads: capability.catalogReads(),
          verifiedFrozenContextDispatches: capability.contextDispatches(),
          schedulerPayloads: reviewedScheduler,
          immutableAcrossRevision: true,
          reviewerReload: true,
          pendingMobile: true,
          bytesAbsentFromPublicReviewAndScheduler: true,
        },
        events: customEvents,
        resumeCursor: customCursor,
        replayAfterReload: true,
        mobile: true,
      },
      pinnedReportEvidence: {
        id: evidenceId,
        result: evidenceResult,
        scope: 'controlled scheduler, protected tenant-map',
        catalogReads: reportEvidence.catalogReads(),
        moduleRuns: reportEvidence.moduleRuns(),
        duplicateAdmission: true,
        persistedSnapshotUsed: true,
        compactStart: reportEvidence.starts().find((args) => args[0] === evidenceId),
        effectRows: 0,
        crossTenantEvidenceAdmission: 403,
        denied: evidenceDenied,
        events: evidenceEvents,
        replayAfterReload: true,
      },
      retiredReport: {
        id: historicalId,
        terminal: true,
        contentRetired: true,
        exactReceiptRetry: true,
        events: historicalEvents,
        sourceResultUnchanged: true,
        effectRows: 0,
        catalogReads: reportEvidence.catalogReads(),
        moduleRuns: reportEvidence.moduleRuns(),
      },
      roleWithdrawal: {
        id: withdrawalId,
        operationId: withdrawalFinal.operationId,
        status: withdrawalFinal.status,
        outcome: withdrawalFinal.outcome,
        ...withdrawalStats,
        withdrawnReviewerDenied: 403,
        events: withdrawalEvents,
        replayAfterReload: true,
      },
      mobileLayout: layout,
      reloadVerified: true,
      screenshots: [
        'review-revision-1.png',
        'stale-approval-denied.png',
        'self-review-denied.png',
        'otherTenant-denied.png',
        'otherRunner-denied.png',
        'review-revision-2.png',
        'final-receipt.png',
        'reloaded-receipt.png',
        'final-mobile.png',
        'rejected-run.png',
        'unknown-outcome.png',
        'receipt-reconciled.png',
        'receipt-reconciled-after-reconnect.png',
        'document-report.png',
        'document-report-reviewer.png',
        'cancelled-run.png',
        'capability-revision-1.png',
        'capability-revision-2.png',
        'capability-receipt.png',
        'capability-receipt-mobile.png',
        'capability-evidence-review-mobile.png',
        'accessibility-approval-pending.png',
        'module-evidence-report.png',
        'module-evidence-report-reloaded.png',
        'historical-report-content-retired.png',
        'role-withdrawal.png',
      ],
    };
    ensureSafe(result);
    await writeFile(
      join(evidenceDir, 'browser-journey.json'),
      JSON.stringify(result, null, 2) + '\n',
    );
    console.log('Browser checkpoint: result JSON persisted');
    return result;
  } catch (error) {
    // Browser instrumentation can include action input in an error message.
    let message = error instanceof Error ? error.message : String(error);
    for (const token of secrets) message = message.split(token).join('[redacted]');
    throw new Error(message);
  } finally {
    busyReviewGate?.resolve();
    reportEvidence?.release();
    // Full screenshots and result JSON are awaited before server shutdown. Do
    // not wait for per-context close RPCs that could stall during teardown.
    await closeBrowser();
    console.log('Browser checkpoint: cleanup confirmed');
  }
}
