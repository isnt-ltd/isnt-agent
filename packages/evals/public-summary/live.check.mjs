import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { cases } from './cases.mjs';
import { evaluateLocal, liveConfiguration } from './live.mjs';
const env = {
  SUMMARY_API_BASE_URL: 'http://127.0.0.1:39999',
  SUMMARY_API_BEARER_TOKEN: 'offline-test-secret'
};
test('live configuration requires explicit opt-in, supplied token and literal loopback', () => {
  assert.throws(() => liveConfiguration([], env));
  for (const base of [
    'https://remote.example:443',
    'http://localhost:3001',
    'http://127.0.0.1:3001/api',
    'http://user:pass@127.0.0.1:3001',
    'http://127.0.0.1:3001/?host=remote'
  ])
    assert.throws(() => liveConfiguration(['--run-live'], { ...env, SUMMARY_API_BASE_URL: base }));
  assert.throws(() => liveConfiguration(['--run-live'], { ...env, SUMMARY_API_BEARER_TOKEN: '' }));
  assert.equal(liveConfiguration(['--run-live'], env).base, env.SUMMARY_API_BASE_URL);
});
test('offline transport control uses four sequential admissions, SSE and matching history', async () => {
  const calls = [],
    progress = [],
    session = randomUUID(),
    turn = randomUUID();
  let current = -1, requestId;
  const request = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, 'Bearer ' + env.SUMMARY_API_BEARER_TOKEN);
    assert(options.signal);
    assert(url.startsWith(env.SUMMARY_API_BASE_URL + '/api/'));
    if (url.endsWith('/config'))
      return Response.json({
        mode: 'public-local-model',
        workload: 'public-text-summary-v1',
        authentication: 'single-principal-bearer',
        model: 'offline-control',
        responseModel: 'offline-actual-v2',
        reasoningEffort: 'none',
        summaryPolicy: 'notice-facts-v2',
        deployment: 'offline-v1'
      });
    if (url.endsWith('/sessions')) {
      current++;
      return Response.json({ id: session });
    }
    const result = { kind: 'structured', value: { summary: cases[current].positive } };
    if (url.endsWith('/turns')) {
      const body = JSON.parse(options.body);
      assert.equal(body.message, cases[current].source);
      assert.equal(body.dataClass, 'public');
      requestId = body.requestId;
      return Response.json({ id: turn });
    }
    if (url.endsWith('/events'))
      return new Response('event: completed\ndata: ' + JSON.stringify({ result, turnId: turn, status: 'completed' }) + '\n\n');
    return Response.json({ id: session, turns: [{ id: turn, sessionId: session, requestId, message: cases[current].source, status: 'completed', result }] });
  };
  const report = await evaluateLocal(liveConfiguration(['--run-live'], env), {
    request,
    onProgress: (value) => progress.push(value)
  });
  assert.equal(report.model, 'offline-control');
  assert.equal(report.responseModel, 'offline-actual-v2');
  assert.equal(report.reasoningEffort, 'none');
  assert.equal(report.summaryPolicy, 'notice-facts-v2');
  assert.equal(current, 3);
  assert.equal(report.cases.length, 4);
  assert(report.cases.every((result) => result.passed && result.humanReviewRequired));
  assert.equal(calls.length, 17);
  assert.equal(progress.length, 8);
  const printed = JSON.stringify({ report, progress });
  assert(!printed.includes(env.SUMMARY_API_BEARER_TOKEN));
  for (const fixture of cases) assert(!printed.includes(fixture.source));
});
test('uncertain admission stops immediately without any implicit repeat', async () => {
  let calls = 0;
  const progress = [];
  await assert.rejects(
    evaluateLocal(liveConfiguration(['--run-live'], env), {
      onProgress: (value) => progress.push(value),
      request: async () => {
        calls++;
        if (calls === 1)
          return Response.json({
            mode: 'public-local-model',
            workload: 'public-text-summary-v1',
            authentication: 'single-principal-bearer'
          });
        if (calls === 2) return Response.json({ id: randomUUID() });
        throw new Error('synthetic_disconnect');
      }
    })
  );
  assert.equal(calls, 3);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].state, 'admission_pending');
  assert(progress[0].sessionId);
  assert(progress[0].requestId);
});

test('matching summary bytes cannot qualify another input or a different terminal outcome', async () => {
  for (const mismatch of ['input','terminal']) {
    const session = randomUUID(), turn = randomUUID();
    const result = {kind:'structured',value:{summary:cases[0].positive}};
    let requestId;
    const request = async (url, options) => {
      if (url.endsWith('/config')) return Response.json({mode:'public-local-model',workload:'public-text-summary-v1',authentication:'single-principal-bearer'});
      if (url.endsWith('/sessions')) return Response.json({id:session});
      if (url.endsWith('/turns')) { requestId = JSON.parse(options.body).requestId; return Response.json({id:turn}); }
      if (url.endsWith('/events')) return new Response('event: completed\ndata: '+JSON.stringify({turnId:turn,status:'completed',result})+'\n\n');
      return Response.json({id:session, turns:[{id:turn,sessionId:session,requestId,
        message:mismatch==='input'?'another public notice':cases[0].source,
        status:mismatch==='terminal'?'failed':'completed',result}]});
    };
    await assert.rejects(evaluateLocal(liveConfiguration(['--run-live'],env), {request}),
      mismatch === 'input' ? /fixture_history_mismatch/ : /terminal_history_mismatch/);
  }
});
