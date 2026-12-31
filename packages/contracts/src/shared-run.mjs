const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function loopbackOrigin(base) {
  if (
    typeof base !== 'string' ||
    !/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/.test(base)
  )
    throw new Error('bearer_loopback_origin_required');
  try {
    return new URL(base).origin;
  } catch {
    throw new Error('bearer_loopback_origin_required');
  }
}

/** An application host may explicitly pin one canonical HTTPS origin. */
function trustedHttpsOrigin(base, trusted) {
  try {
    if (
      typeof base !== 'string' ||
      typeof trusted !== 'string' ||
      base !== trusted ||
      base.length > 2048
    )
      throw new Error();
    const parsed = new URL(base);
    const host = parsed.hostname;
    const validHost = host.startsWith('[')
      ? /^\[[0-9a-f:.]+\]$/.test(host)
      : host.length <= 253 &&
        host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    if (parsed.protocol !== 'https:' || parsed.origin !== base || !validHost) throw new Error();
    return base;
  } catch {
    throw new Error('bearer_trusted_https_origin_required');
  }
}

/** Browser and headless callers share one transport. Scoped credentials stay in memory and on the selected origin. */
export function runClient(base = '', options = {}) {
  const {
    identity = 'runner-a',
    entry = 'headless',
    fetch: request = globalThis.fetch,
    bearerToken,
  } = options;
  if (!['chat', 'headless'].includes(entry)) throw new Error('unsupported_entry');
  const scoped = 'bearerToken' in options;
  if (scoped) {
    if ('identity' in options) throw new Error('fixture_identity_forbidden');
    if (typeof bearerToken !== 'string' || !/^[A-Za-z0-9_-]{43,256}$/.test(bearerToken))
      throw new Error('invalid_bearer_token');
    base =
      'trustedHttpsOrigin' in options
        ? trustedHttpsOrigin(base, options.trustedHttpsOrigin)
        : loopbackOrigin(base);
  } else if ('trustedHttpsOrigin' in options) throw new Error('scoped_transport_required');

  function headers(actor) {
    if (scoped) {
      if (actor !== undefined) throw new Error('fixture_identity_forbidden');
      return { authorization: `Bearer ${bearerToken}` };
    }
    return { 'x-fixture-identity': actor ?? identity };
  }
  function runPath(id) {
    if (scoped && (typeof id !== 'string' || !uuid.test(id))) throw new Error('invalid_run_id');
    return '/v1/runs/' + encodeURIComponent(id);
  }
  function commandPath(id, commandId) {
    if (scoped && (typeof commandId !== 'string' || !uuid.test(commandId)))
      throw new Error('invalid_command_id');
    return runPath(id) + '/commands/' + encodeURIComponent(commandId);
  }
  function send(path, init) {
    return request(base + path, {
      ...init,
      redirect: 'error',
      ...(scoped ? { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' } : {}),
    });
  }
  async function json(path, body, actor) {
    const response = await send(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...headers(actor),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
    const value = await response.json();
    if (!response.ok)
      throw Object.assign(new Error(value.error ?? 'request_failed'), { status: response.status });
    return value;
  }
  return {
    ...(scoped && {
      session: () => json('/v1/session'),
      list: ({ after } = {}) => {
        if (after !== undefined && (typeof after !== 'string' || !uuid.test(after)))
          throw new Error('invalid_cursor');
        return json(
          '/v1/runs' + (after === undefined ? '' : '?after=' + encodeURIComponent(after)),
        );
      },
    }),
    submit: (command) => json(entry === 'chat' ? '/v1/chat/commands' : '/v1/runs', command),
    get: (id) => json(runPath(id)),
    command: (id, command, actor) => json(runPath(id) + '/commands', command, actor),
    commandResult: (id, commandId, actor) => json(commandPath(id, commandId), undefined, actor),
    events: (id, { after = 0, signal } = {}) => {
      if (scoped && (!Number.isSafeInteger(after) || after < 0)) throw new Error('invalid_cursor');
      return send(runPath(id) + '/events?after=' + after, { headers: headers(), signal });
    },
  };
}
