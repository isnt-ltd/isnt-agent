import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { cases } from './cases.mjs';
import { gradeSummary } from './grader.mjs';

export function liveConfiguration(args, env) {
  if (args.length !== 1 || args[0] !== '--run-live') throw new Error('Explicit --run-live is required.');
  let base;
  try {
    base = new URL(env.SUMMARY_API_BASE_URL);
  } catch {
    throw new Error('Supply SUMMARY_API_BASE_URL for the authenticated local summary API.');
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    !['127.0.0.1', '[::1]'].includes(base.hostname) ||
    !base.port ||
    base.pathname !== '/' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error('Only an explicit literal-loopback API origin is allowed.');
  const token = env.SUMMARY_API_BEARER_TOKEN;
  if (typeof token !== 'string' || !token || /[\r\n]/.test(token))
    throw new Error('Supply SUMMARY_API_BEARER_TOKEN.');
  return { base: base.origin, token };
}
async function boundedText(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing_response');
  let bytes = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1048576) throw new Error('response_limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks).toString('utf8');
}
/** Open one authenticated, literal-loopback raw-notice workload before admitting any turns. */
export async function openRawSummaryApi(config, { request = globalThis.fetch, signal }) {
  const headers = { Authorization: 'Bearer ' + config.token };
  async function call(path, body) {
    const response = await request(config.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      credentials: 'omit',
      signal
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('api_request_failed');
    }
    return response;
  }
  const json = async (path, body) => JSON.parse(await boundedText(await call(path, body)));
  const settings = await json('/api/config');
  if (
    settings.mode !== 'public-local-model' ||
    settings.workload !== 'public-text-summary-v1' ||
    settings.authentication !== 'single-principal-bearer'
  )
    throw new Error('wrong_workload');
  if (!['v1', 'notice-facts-v2', 'source-extract-v4'].includes(settings.summaryPolicy ?? 'v1'))
    throw new Error('raw_notice_policy_required');

  async function capture(fixture, onProgress) {
    const session = await json('/api/sessions', {});
    if (typeof session.id !== 'string' || !uuid(session.id)) throw new Error('invalid_receipt');
    const requestId = randomUUID();
    onProgress({ id: fixture.id, sessionId: session.id, requestId, state: 'admission_pending' });
    const turn = await json('/api/sessions/' + session.id + '/turns', {
      requestId,
      message: fixture.source,
      dataClass: 'public'
    });
    if (typeof turn.id !== 'string' || !uuid(turn.id)) throw new Error('invalid_receipt');
    onProgress({ id: fixture.id, sessionId: session.id, requestId, turnId: turn.id, state: 'admitted' });
    // The server closes this normal event stream on terminal completion. Do not reconnect implicitly.
    const stream = await boundedText(await call('/api/turns/' + turn.id + '/events'));
    const terminal = stream
      .replace(/\r\n/g, '\n')
      .split('\n\n')
      .map((frame) => ({
        event: frame
          .split('\n')
          .find((line) => line.startsWith('event: '))
          ?.slice(7),
        data: frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n')
      }))
      .filter((frame) => ['completed', 'error'].includes(frame.event));
    if (terminal.length !== 1) throw new Error('missing_terminal_event');
    const history = await json('/api/sessions/' + session.id);
    const saved = history.turns?.find((item) => item.id === turn.id),
      event = JSON.parse(terminal[0].data);
    if (history.id !== session.id || !saved || saved.sessionId !== session.id ||
        saved.requestId !== requestId || saved.message !== fixture.source)
      throw new Error('fixture_history_mismatch');
    if (!['completed', 'failed', 'cancelled'].includes(saved.status))
      throw new Error('nonterminal_history');
    const errorExpected = saved.status === 'failed';
    if (terminal[0].event !== (errorExpected ? 'error' : 'completed') ||
        (!errorExpected && (event.turnId !== turn.id || event.status !== saved.status)) ||
        !isDeepStrictEqual(saved.result, event.result))
      throw new Error('terminal_history_mismatch');
    return {
      id: fixture.id,
      sessionId: session.id,
      requestId,
      turnId: turn.id,
      state: 'admitted',
      status: saved.status,
      source: saved.message,
      result: saved.result ?? null,
      route: saved.route
    };
  }
  return { settings, capture };
}

/** Exactly one admission per diagnostic case, no retries or provider-direct calls. */
export async function evaluateLocal(
  config,
  { request = globalThis.fetch, signal = AbortSignal.timeout(90000), onProgress = () => {} } = {}
) {
  const { settings, capture } = await openRawSummaryApi(config, { request, signal });
  const report = [];
  for (const fixture of cases.slice(0, 4)) {
    const saved = await capture(fixture, onProgress);
    report.push({
      id: fixture.id,
      sessionId: saved.sessionId,
      turnId: saved.turnId,
      status: saved.status,
      ...gradeSummary(fixture, saved.result)
    });
  }
  return {
    workload: settings.workload,
    model: settings.model,
    summaryPolicy: settings.summaryPolicy ?? 'v1',
    ...(settings.reasoningEffort === undefined ? {} : { reasoningEffort: settings.reasoningEffort }),
    ...(settings.responseModel === undefined ? {} : { responseModel: settings.responseModel }),
    deployment: settings.deployment,
    cases: report,
    humanReviewRequired: true
  };
}
function uuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = liveConfiguration(process.argv.slice(2), process.env);
    const report = await evaluateLocal(config, {
      onProgress: (progress) => console.log(JSON.stringify(progress))
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.cases.some((result) => !result.passed)) process.exitCode = 1;
  } catch {
    console.error(
      'Public-summary evaluation stopped. Check explicit opt-in, local API configuration and terminal history. No admission is retried automatically.'
    );
    process.exitCode = 1;
  }
}
