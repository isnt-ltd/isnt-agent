import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DiscoveryJobs, discoveryMiddleware, JobError } from './jobs.ts';
import { GeocodeError, lookupAddress, readLocalJson } from '../server/geocode.ts';
import { validateDiscoveryInput } from '../src/discovery.ts';

const base = '/poolshark/';
const cookieName = '__Host-poolshark-session';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const defaults = {
  lifetimeMs: 30 * 60_000,
  maxSessions: 8,
  maxSearches: 3,
  maxGeocodes: 12,
  totalSearches: 120,
  totalGeocodes: 600,
  maxRequests: 16,
  maxConcurrentGeocodes: 2,
};

type Session = {
  expires: number;
  jobs: DiscoveryJobs;
  requests: Map<string, string>;
  geocodes: number;
  closing: boolean;
};

export function publicOrigin(raw: string | undefined) {
  if (!raw) throw new Error('Set POOL_SHARK_PUBLIC_ORIGIN for the public profile.');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || raw !== url.origin || url.username || url.password)
    throw new Error('POOL_SHARK_PUBLIC_ORIGIN must be an exact HTTPS origin.');
  return url.origin;
}

function reply(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(status === 408 || status === 413 ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify({ error: message }));
}

/** Public visitors own a bounded set of jobs; framework admission uses host-generated IDs. */
export function publicDemo({
  origin,
  createJobs,
  page,
  lookup = lookupAddress,
  limits = defaults,
  now = Date.now,
}: {
  origin: string;
  createJobs: () => DiscoveryJobs;
  page: Buffer;
  lookup?: typeof lookupAddress;
  limits?: typeof defaults;
  now?: () => number;
}) {
  const host = new URL(origin).host;
  const sessions = new Map<string, Session>();
  let searches = 0;
  let geocodes = 0;
  let activeRequests = 0;
  let activeGeocodes = 0;
  let closed = false;
  const sweep = () => {
    for (const [token, session] of sessions) {
      if (session.expires > now() || session.closing) continue;
      session.closing = true;
      // Retain the slot until active work has settled and staging is discarded.
      void session.jobs.close().then(() => sessions.delete(token));
    }
  };
  const timer = setInterval(sweep, 30_000);
  timer.unref();

  function parseSearch(input: unknown) {
    const value = input as { requestId?: unknown; center?: unknown; radiusMiles?: unknown } | null;
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).some((key) => !['requestId', 'center', 'radiusMiles'].includes(key)) ||
      typeof value.requestId !== 'string' ||
      !uuid.test(value.requestId) ||
      !value.center ||
      typeof value.center !== 'object' ||
      Object.keys(value.center).some((key) => key !== 'lat' && key !== 'lng')
    )
      throw new JobError(400, 'A valid search request and area are required.');
    let area;
    try {
      area = validateDiscoveryInput(value);
    } catch {
      throw new JobError(400, 'Choose a search radius between 0.25 and 0.5 miles.');
    }
    return { requestId: value.requestId, ...area };
  }

  function newSession(res: ServerResponse): Session {
    if (sessions.size >= limits.maxSessions)
      throw new JobError(
        429,
        'All shared demo visitor slots are in use. Try again in a few minutes.',
      );
    const id = randomBytes(32).toString('base64url');
    const session = {
      expires: now() + limits.lifetimeMs,
      jobs: createJobs(),
      requests: new Map<string, string>(),
      geocodes: 0,
      closing: false,
    };
    sessions.set(id, session);
    res.setHeader(
      'Set-Cookie',
      cookieName +
        '=' +
        id +
        '; Path=/; Max-Age=' +
        Math.floor(limits.lifetimeMs / 1000) +
        '; HttpOnly; Secure; SameSite=Strict',
    );
    return session;
  }

  function currentSession(token: string | undefined) {
    const record = token && sessions.get(token);
    return record && !record.closing && record.expires > now() ? record : undefined;
  }

  function start(
    res: ServerResponse,
    session: Session | undefined,
    input: ReturnType<typeof parseSearch>,
  ) {
    const { center, radiusMiles, requestId } = input;
    const existing = session?.requests.get(requestId);
    if (session && existing)
      return session.jobs.start({ requestId: existing, center, radiusMiles });
    if (session && session.requests.size >= limits.maxSearches)
      throw new JobError(429, 'You have reached the search limit for this demo session.');
    if (searches >= limits.totalSearches)
      throw new JobError(429, 'The shared demo search capacity has been reached. Try again later.');
    if ([...sessions.values()].some(({ jobs }) => jobs.busy))
      throw new JobError(429, 'The shared demo is processing a search. Try again shortly.');
    session ??= newSession(res);
    const id = randomUUID();
    const job = session.jobs.start({ requestId: id, center, radiusMiles });
    session.requests.set(requestId, id);
    searches++;
    return job;
  }

  async function middleware(req: IncomingMessage, res: ServerResponse, next: () => void) {
    const path = req.url?.split('?')[0];
    if (req.headers.host !== host)
      return reply(res, 403, 'Pool Shark is available at its configured demo address.');
    if (path === base + 'healthz' && req.method === 'GET') {
      res
        .writeHead(closed ? 503 : 200, {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/plain',
        })
        .end(closed ? 'unavailable' : 'ok');
      return;
    }
    if (path === '/poolshark' && req.method === 'GET') {
      res.writeHead(308, { Location: base, 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (!path?.startsWith(base)) return reply(res, 404, 'Page not found.');
    const isApi = path.startsWith(base + 'api/');
    const isPage = path === base && req.method === 'GET';
    if (!isApi && !isPage) {
      if (
        path === base + 'markets.json' ||
        path.startsWith(base + 'assets/') ||
        path.startsWith(base + 'licenses/')
      )
        return next();
      return reply(res, 404, 'Page not found.');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (closed) return reply(res, 503, 'The demo is shutting down.');
    sweep();
    const tokens = (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(cookieName + '='));
    const token = tokens.length === 1 ? tokens[0].slice(cookieName.length + 1) : undefined;
    if (isPage) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      return;
    }
    if (
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
      (req.headers.origin && req.headers.origin !== origin) ||
      (req.method !== 'GET' && req.headers.origin !== origin)
    )
      return reply(res, 403, 'Use the same-origin Pool Shark demo.');
    if (activeRequests >= limits.maxRequests)
      return reply(res, 429, 'The shared demo is busy. Try again shortly.');
    activeRequests++;
    try {
      if (path === base + 'api/discovery' && req.method === 'POST') {
        const input = parseSearch(await readLocalJson(req));
        const job = start(res, currentSession(token), input);
        res
          .writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(job));
        return;
      }
      if (path === base + 'api/geocode') {
        if (req.method !== 'POST')
          return reply(res, 405, 'Use address search to submit an address.');
        const input = (await readLocalJson(req)) as { address?: unknown } | null;
        if (
          !input ||
          typeof input !== 'object' ||
          Object.keys(input).some((key) => key !== 'address') ||
          typeof input.address !== 'string' ||
          input.address.trim().length < 3 ||
          input.address.length > 240
        )
          return reply(res, 400, 'Enter a complete US street address.');
        let session = currentSession(token);
        if (session && session.geocodes >= limits.maxGeocodes)
          return reply(
            res,
            429,
            'You have reached the address search limit for this demo session.',
          );
        if (geocodes >= limits.totalGeocodes)
          return reply(
            res,
            429,
            'The shared demo address search capacity has been reached. Try again later.',
          );
        if (activeGeocodes >= limits.maxConcurrentGeocodes)
          return reply(
            res,
            429,
            'The shared demo is processing address searches. Try again shortly.',
          );
        session ??= newSession(res);
        session.geocodes++;
        geocodes++;
        activeGeocodes++;
        try {
          const matches = await lookup(input.address);
          res
            .writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
            .end(JSON.stringify({ matches }));
        } finally {
          activeGeocodes--;
        }
        return;
      }
      if (path !== base + 'api/discovery' && !path.startsWith(base + 'api/discovery/'))
        return reply(res, 404, 'Page not found.');
      if (path.split('/')[5] === 'vision')
        return reply(res, 404, 'Photo checks are unavailable in the public demo.');
      const session = currentSession(token);
      if (!session)
        return reply(
          res,
          req.method === 'GET' ? 404 : 401,
          'Your demo session is unavailable. Start a new search to begin again.',
        );
      req.url = req.url!.slice(base.length - 1);
      await discoveryMiddleware(session.jobs, { origin })(req, res, () =>
        reply(res, 404, 'Page not found.'),
      );
    } catch (error) {
      if (!res.destroyed)
        reply(
          res,
          error instanceof GeocodeError || error instanceof JobError ? error.status : 502,
          error instanceof GeocodeError || error instanceof JobError
            ? error.message
            : 'The demo request is unavailable. Try again shortly.',
        );
    } finally {
      activeRequests--;
    }
  }
  return {
    middleware,
    async close() {
      closed = true;
      clearInterval(timer);
      await Promise.all([...sessions.values()].map(({ jobs }) => jobs.close()));
      sessions.clear();
    },
  };
}
