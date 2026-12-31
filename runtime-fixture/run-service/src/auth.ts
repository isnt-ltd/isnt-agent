import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { BoundaryError, tenantIdSchema, type Principal } from '../../src/contracts';

const credential = z.strictObject({
  tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
  tenantId: tenantIdSchema,
  actorId: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)
    .refine((id) => !/^(fixture-|runner-[ab]$|reviewer-[ab]$)/i.test(id)),
  role: z.enum(['runner', 'reviewer']),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export interface AuthenticatedPrincipal {
  principal: Principal;
  expiresAt: number;
}
// Hosts authenticate the request and resolve current membership server-side.
// A trusted adapter can consult its own session/identity service asynchronously.
export interface HostIdentityResolver {
  resolve(
    req: IncomingMessage,
    signal?: AbortSignal,
  ): AuthenticatedPrincipal | Promise<AuthenticatedPrincipal>;
}
const resolvedSession = z.strictObject({
  principal: credential.pick({ tenantId: true, actorId: true, role: true }),
  expiresAt: credential.shape.expiresAt,
});
// Trusted host lookups must be bounded independently of HTTP socket deadlines.
// Existing one-argument adapters remain compatible; async adapters should honor
// the supplied signal to release their own I/O on timeout or disconnect.
export const hostAuthorizationDeadlineMs = 3000;
export const streamReauthorizeMs = 30_000;
export const minStreamReauthorizeMs = 100;
export const maxStreamReauthorizeMs = 45_000;

async function boundedAuthorization<T>(
  work: (signal: AbortSignal) => Promise<T>,
  lifetime?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const denied = () => new BoundaryError(401, 'authentication_required');
  if (lifetime?.aborted) throw denied();
  let rejectAbort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(denied());
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  lifetime?.addEventListener('abort', abort, { once: true });
  const until = performance.now() + hostAuthorizationDeadlineMs;
  const timer = setTimeout(abort, hostAuthorizationDeadlineMs);
  try {
    if (lifetime?.aborted) abort();
    // Both resolution and rejection remain observed even if the deadline wins.
    const result = await Promise.race([
      interrupted,
      Promise.resolve().then(() => {
        if (controller.signal.aborted || performance.now() >= until) throw denied();
        return work(controller.signal);
      }),
    ]);
    if (controller.signal.aborted || performance.now() >= until) {
      abort();
      throw denied();
    }
    return result;
  } finally {
    clearTimeout(timer);
    lifetime?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', rejectAbort);
  }
}
async function currentSession(
  auth: HostIdentityResolver,
  req: IncomingMessage,
  signal: AbortSignal,
) {
  let raw: unknown;
  try {
    raw = await auth.resolve(req, signal);
  } catch (error) {
    // A host adapter's error payload is not a public API response.
    if (error instanceof BoundaryError && (error.status === 401 || error.status === 403))
      throw new BoundaryError(error.status, 'authentication_required');
    throw new BoundaryError(503, 'service_unavailable');
  }
  const result = resolvedSession.safeParse(raw);
  if (signal.aborted || !result.success) throw new BoundaryError(401, 'authentication_required');
  requireActive(result.data);
  return result.data;
}
export async function resolveSession(
  auth: HostIdentityResolver,
  req: IncomingMessage,
  lifetime?: AbortSignal,
): Promise<AuthenticatedPrincipal> {
  return boundedAuthorization((signal) => currentSession(auth, req, signal), lifetime);
}

// Repeated lookup does not switch run scope or grant a longer stream session.
// The DB role check runs within the same bounded authorization window.
export async function reauthorizeStream(
  auth: HostIdentityResolver,
  req: IncomingMessage,
  previous: AuthenticatedPrincipal,
  checkRole: () => Promise<void>,
  lifetime: AbortSignal,
): Promise<number> {
  requireActive(previous);
  return boundedAuthorization(async (signal) => {
    const next = await currentSession(auth, req, signal);
    const p = previous.principal,
      q = next.principal;
    if (p.actorId !== q.actorId || p.tenantId !== q.tenantId || p.role !== q.role)
      throw new BoundaryError(401, 'authentication_required');
    const expiresAt = Math.min(previous.expiresAt, next.expiresAt);
    requireActive({ principal: p, expiresAt });
    // Do not continue to the database after an uncooperative resolver finishes
    // late. The signal is also checked before returning a renewal decision.
    if (signal.aborted) throw new BoundaryError(401, 'authentication_required');
    await checkRole();
    if (signal.aborted) throw new BoundaryError(401, 'authentication_required');
    requireActive({ principal: p, expiresAt });
    return expiresAt;
  }, lifetime);
}
export interface BearerAuth extends HostIdentityResolver {
  resolve(req: IncomingMessage): AuthenticatedPrincipal;
}

const fixtureBearers = new WeakSet<HostIdentityResolver>();
export function isFixtureBearerAuth(resolver: HostIdentityResolver) {
  return fixtureBearers.has(resolver);
}

/** The registry is host-owned and holds token digests only. Error output never includes config or tokens. */
export function createBearerAuth(config: string | undefined): BearerAuth {
  let entries: z.infer<typeof credential>[];
  try {
    entries = z
      .array(credential)
      .min(1)
      .parse(JSON.parse(config ?? ''));
    if (new Set(entries.map((entry) => entry.tokenSha256)).size !== entries.length)
      throw new Error();
  } catch {
    throw new Error('auth_config_invalid');
  }
  const registry = entries.map(({ tokenSha256, expiresAt, ...principal }) => ({
    digest: Buffer.from(tokenSha256, 'hex'),
    expiresAt,
    principal,
  }));
  const resolver: BearerAuth = {
    resolve(req) {
      if ('x-fixture-identity' in req.headers)
        throw new BoundaryError(403, 'fixture_identity_forbidden');
      const authorization = req.headers.authorization;
      const count = req.rawHeaders.filter(
        (header, index) => index % 2 === 0 && header.toLowerCase() === 'authorization',
      ).length;
      const match = count === 1 && authorization?.match(/^Bearer ([A-Za-z0-9_-]{43,256})$/i);
      if (!match) throw new BoundaryError(401, 'authentication_required');
      const digest = createHash('sha256').update(match[1]!).digest();
      let authenticated: AuthenticatedPrincipal | undefined;
      for (const entry of registry) {
        if (timingSafeEqual(digest, entry.digest))
          authenticated = { principal: { ...entry.principal }, expiresAt: entry.expiresAt };
      }
      if (!authenticated) throw new BoundaryError(401, 'authentication_required');
      requireActive(authenticated);
      return authenticated;
    },
  };
  fixtureBearers.add(resolver);
  return resolver;
}

export function requireActive(authenticated: AuthenticatedPrincipal | undefined) {
  if (authenticated && Date.now() >= authenticated.expiresAt)
    throw new BoundaryError(401, 'authentication_required');
}
