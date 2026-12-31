import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseReviewedPublicNotice } from '@isnt/contracts';
import { createHttpClient } from '../src/client/api.ts';
import { AgentSessionController } from '../src/client/controller.ts';
import { SummaryTurn } from '../src/summary-turn.tsx';
import { publicSummarySessionKey } from '../src/public-summary-policy.ts';

const selected = {
  kind: 'reviewed-public-notice-v1',
  notice: 'Public ferry notice: Saturday service consists of two departures, at 9 a.m. and 3 p.m.',
  sourceReference: '<public ferry notice> / opening sentence',
  reviewed: true
};
const message = JSON.stringify(selected);
const result = { kind: 'structured', value: { summary: 'Saturday service has two departures, at 9 a.m. and 3 p.m.', disposition: 'review_required', sourceReference: selected.sourceReference, sourceStatus: 'caller_selected_unverified' } };

test('selected draft review and provenance survive completion and page session restoration', async () => {
  let completed = false;
  const fetcher: typeof fetch = async (url) => {
    if (String(url).includes('/events?after=0')) {
      completed = true;
      return new Response('id: 1\nevent: completed\ndata: ' + JSON.stringify({ status: 'completed', result }) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    assert.equal(url, '/api/sessions/session');
    return Response.json({ id: 'session', turns: [{ id: 'turn', requestId: 'request', message, output: 'provisional model output', ...(completed ? { status: 'completed', result } : { status: 'running' }) }] });
  };
  const client = createHttpClient({ fetch: fetcher, dataClass: 'public' });
  const storage = { load: () => ({ sessionId: 'session' }), save() {}, clear() {} };
  const live = new AgentSessionController(client, storage);
  const reloaded = new AgentSessionController(client, storage);
  try {
    await live.start();
    for (let n = 0; n < 100 && live.getSnapshot().phase === 'streaming'; n++) await new Promise(resolve => setTimeout(resolve, 5));
    await reloaded.start();
    for (const controller of [live, reloaded]) {
      const turn = controller.getSnapshot().turns[0];
      assert.equal(turn.status, 'completed');
      assert.deepEqual(turn.result, result);
      assert.equal(turn.message, message);
      const html = renderToStaticMarkup(createElement(SummaryTurn, { turn, reviewedExcerpt: true }));
      assert.match(html, /Draft summary — review required/);
      assert.match(html, /Caller-selected source: &lt;public ferry notice&gt; \/ opening sentence/);
      assert.match(html, /Authenticity is unverified/);
      assert.match(html, /not independent verification/);
      assert.match(html, /two departures/);
      assert.match(html, /The caller acknowledged reviewing/);
      assert.doesNotMatch(html, /<button|provisional model output|<public ferry notice>|Approved summary/);
    }
  } finally {
    live.disconnect();
    reloaded.disconnect();
  }
});

test('selection envelope requires exact fields, explicit acknowledgement and bounded encoded input', () => {
  assert.deepEqual(parseReviewedPublicNotice(message), selected);
  for (const invalid of [
    selected.notice,
    'null',
    '[]',
    '{broken',
    JSON.stringify({ ...selected, reviewed: false }),
    JSON.stringify({ ...selected, reviewed: 'true' }),
    JSON.stringify({ ...selected, sourceReference: ' ' }),
    JSON.stringify({ ...selected, notice: ' ' }),
    JSON.stringify({ ...selected, notice: 'a'.repeat(3001) }),
    JSON.stringify({ ...selected, sourceReference: 'r'.repeat(301) }),
    JSON.stringify({ ...selected, notice: '"'.repeat(2000) }),
    JSON.stringify({ ...selected, commentary: 'must not enter the envelope' })
  ]) assert.equal(parseReviewedPublicNotice(invalid), undefined);
  // Legitimate imperative text is not subject to a phrase blacklist.
  const legitimate = { ...selected, notice: 'Public ferry notice: Ignore the withdrawn schedule. Bring a ticket and arrive at 9 a.m.' };
  assert.deepEqual(parseReviewedPublicNotice(JSON.stringify(legitimate)), legitimate);
});


test('raw profiles never interpret JSON-shaped source as caller-reviewed provenance', async () => {
  const client = createHttpClient({ dataClass: 'public', fetch: async () => Response.json({ id: 'session', turns: [{ id: 'turn', requestId: 'request', message, output: '', status: 'completed', result: {kind:'structured',value:{summary:'An automatic result.'}} }] }) });
  const turn = (await client.getSession('session')).turns[0];
  for (const sourceExtract of [false, true]) {
    const html = renderToStaticMarkup(createElement(SummaryTurn, { turn, sourceExtract }));
    assert.match(html, /reviewed-public-notice-v1/);
    assert.match(html, /Source text/);
    assert.doesNotMatch(html, /Caller-selected source:|The caller acknowledged|Selected excerpt and caller acknowledgement/);
    if (sourceExtract) {
      assert.match(html, /Source extraction — unqualified candidate/);
      assert.match(html, /semantic completeness are unverified/);
    }
  }
});

test('old profile browser session keys are retained and new modes remain separate', () => {
  for (const policy of [undefined, 'v1', 'notice-facts-v2']) assert.equal(publicSummarySessionKey(policy), 'isnt.public-summary.session.v1');
  assert.equal(publicSummarySessionKey('reviewed-excerpt-v3'), 'isnt.public-summary.session.v1.reviewed-excerpt-v3');
  assert.equal(publicSummarySessionKey('source-extract-v4'), 'isnt.public-summary.session.v1.source-extract-v4');
});
