import { verifiedDatabaseAccess } from '../../src/database-boundary';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { BoundaryError, identity } from '../../src/contracts';
import { RunService, submitCommand } from './service';
import {
  requireActive,
  resolveSession,
  reauthorizeStream,
  streamReauthorizeMs,
  minStreamReauthorizeMs,
  maxStreamReauthorizeMs,
  type HostIdentityResolver,
} from './auth';
import type { loadBrowserAssets } from './browser-assets';
import { runTraceId } from '../../src/run-trace';
const send = (r: ServerResponse, status: number, value: unknown) => {
  r.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  r.end(JSON.stringify(value));
};
async function body(r: IncomingMessage, limit = 8192) {
  if (r.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new BoundaryError(415, 'json_required');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of r.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      r.resume();
      throw new BoundaryError(413, 'body_limit');
    }
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BoundaryError(400, 'invalid_json');
  }
}
/** Host-owned canonical public HTTPS origin for a loopback gateway upstream. */
export function gatewayOrigin(value: string) {
  try {
    if (typeof value !== 'string' || value.length > 2048) throw new Error();
    const url = new URL(value);
    const host = url.hostname;
    const validHost = host.startsWith('[')
      ? /^\[[0-9a-f:.]+\]$/.test(host)
      : host.length <= 253 &&
        host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    if (url.protocol !== 'https:' || url.origin !== value || !validHost) throw new Error();
    return { origin: url.origin, authority: url.host };
  } catch {
    throw new Error('invalid_trusted_https_origin');
  }
}
export function createRunApi(
  source: RunService | ReadonlyMap<string, RunService>,
  options: {
    auth?: HostIdentityResolver;
    browserAssets?: Awaited<ReturnType<typeof loadBrowserAssets>>;
    deliveryRuntime?: 'controlled';
    checkReady?: () => Promise<void>;
    streamReauthorizationMs?: number;
    trustedHttpsOrigin?: string;
  } = {},
) {
  const scoped = Boolean(options.auth);
  const interval = options.streamReauthorizationMs ?? streamReauthorizeMs;
  if (
    !Number.isSafeInteger(interval) ||
    interval < minStreamReauthorizeMs ||
    interval > maxStreamReauthorizeMs
  )
    throw new Error('invalid_stream_reauthorization_interval');
  const single = 'store' in source ? source : undefined;
  const tenants = 'store' in source ? undefined : new Map(source);
  if (single) {
    if (
      single.store.access ||
      (single.store.profile ?? 'fixture') !== (scoped ? 'scoped' : 'fixture')
    )
      throw new Error('run_service_profile_mismatch');
  } else {
    if (!scoped || !tenants?.size) throw new Error('tenant_services_required');
    for (const [tenant, entry] of tenants) {
      const access = verifiedDatabaseAccess(entry.store);
      if (access?.kind !== 'tenant' || access.tenantId !== tenant)
        throw new Error('tenant_service_mismatch');
    }
  }
  if (options.browserAssets && !scoped) throw new Error('scoped_browser_requires_auth');
  const gateway =
    options.trustedHttpsOrigin === undefined
      ? undefined
      : gatewayOrigin(options.trustedHttpsOrigin);
  if (gateway && (!scoped || !tenants)) throw new Error('trusted_https_requires_tenant_services');
  let streams = 0;
  const server = createServer((req, res) => {
    void handle(req, res).catch((e) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(res, e instanceof BoundaryError ? e.status : e instanceof z.ZodError ? 400 : 503, {
        error:
          e instanceof BoundaryError
            ? e.code
            : e instanceof z.ZodError
              ? 'invalid_command'
              : 'service_unavailable',
      });
    });
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (gateway) {
      // Only the explicit deployment origin is accepted on the local upstream.
      // Forwarded headers cannot select the origin or authenticate a principal.
      if (
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        req.headers.host !== gateway.authority ||
        (req.headers.origin !== undefined && req.headers.origin !== gateway.origin) ||
        !req.url?.startsWith('/') ||
        req.url.startsWith('//') ||
        req.url.includes('\\')
      )
        throw new BoundaryError(403, 'trusted_https_origin_required');
    } else {
      const host = new URL('http://' + (req.headers.host ?? 'invalid')).hostname;
      const origins = scoped
        ? ['http://' + req.headers.host]
        : ['http://127.0.0.1:8095', 'http://localhost:8095'];
      if (
        !['localhost', '127.0.0.1', '[::1]'].includes(host) ||
        (req.headers.origin && !origins.includes(req.headers.origin))
      )
        throw new BoundaryError(403, 'loopback_origin_required');
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (scoped && 'x-fixture-identity' in req.headers)
      throw new BoundaryError(403, 'fixture_identity_forbidden');
    if (req.method === 'GET' && options.browserAssets?.(url, res)) return;
    if (req.method === 'GET' && url.pathname === '/health') {
      if (options.checkReady) await options.checkReady();
      else if (single) await single.store.checkReady();
      else for (const entry of tenants!.values()) await entry.store.checkReady();
      send(res, 200, {
        mode: scoped ? 'scoped' : 'synthetic',
        runtime: options.deliveryRuntime ?? 'temporal',
        contract: 1,
      });
      return;
    }
    const requestLifetime = new AbortController();
    const disconnected = () => requestLifetime.abort();
    res.once('close', disconnected);
    let authenticated;
    try {
      authenticated = options.auth
        ? await resolveSession(options.auth, req, requestLifetime.signal)
        : undefined;
    } finally {
      res.off('close', disconnected);
    }
    if (res.destroyed) return;
    const authenticatedAt = performance.now();
    const p = authenticated?.principal ?? identity(req.headers['x-fixture-identity']);
    const service = single ?? tenants!.get(p.tenantId);
    if (!service) throw new BoundaryError(403, 'tenant_denied');
    const checkCurrentRole = async () => {
      if (authenticated) await service.store.requireActiveRole(p);
      requireActive(authenticated);
    };
    await checkCurrentRole();
    if (authenticated && req.method === 'GET' && url.pathname === '/v1/session') {
      requireActive(authenticated);
      send(res, 200, {
        version: 1,
        principal: p,
        expiresAt: authenticated.expiresAt,
        deliveryRuntime: options.deliveryRuntime ?? 'temporal',
      });
      return;
    }
    if (authenticated && req.method === 'GET' && url.pathname === '/v1/runs') {
      if (
        [...url.searchParams.keys()].some((key) => key !== 'after') ||
        url.searchParams.getAll('after').length > 1
      )
        throw new BoundaryError(400, 'invalid_cursor');
      const raw = url.searchParams.get('after');
      const after = raw === null ? undefined : z.string().uuid().parse(raw);
      const result = await service.list(p, after);
      await checkCurrentRole();
      send(res, 200, result);
      return;
    }
    if (req.method === 'POST' && ['/v1/runs', '/v1/chat/commands'].includes(url.pathname)) {
      // A scoped report allows 4096 UTF-16 code units, including JSON escapes.
      // Keep the transport bounded while permitting that entire schema domain.
      const command = submitCommand.parse(await body(req, scoped ? 26 * 1024 : 8192));
      requireActive(authenticated);
      const result = await service.submit(p, command, () => requireActive(authenticated));
      await checkCurrentRole();
      send(res, result.created ? 202 : 200, result.receipt);
      return;
    }
    const match =
      /^\/v1\/runs\/([a-f0-9-]{36})(?:\/(events|commands)(?:\/([a-f0-9-]{36}))?)?$/.exec(
        url.pathname,
      );
    if (!match) throw new BoundaryError(404, 'not_found');
    const id = z.string().uuid().parse(match[1]);
    if (req.method === 'GET' && !match[2]) {
      const snapshot = await service.snapshot(id, p);
      await checkCurrentRole();
      send(res, 200, snapshot);
      return;
    }
    if (req.method === 'POST' && match[2] === 'commands' && !match[3]) {
      const raw = await body(req);
      requireActive(authenticated);
      const result = await service.command(id, p, raw, () => requireActive(authenticated));
      await checkCurrentRole();
      send(res, result.created ? 202 : 200, result.receipt);
      return;
    }
    if (req.method === 'GET' && match[2] === 'commands' && match[3]) {
      const result = await service.commandResult(id, z.string().uuid().parse(match[3]), p);
      await checkCurrentRole();
      send(res, 200, result);
      return;
    }
    if (req.method === 'GET' && match[2] === 'events' && !match[3]) {
      await service.snapshot(id, p);
      requireActive(authenticated);
      const raw = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
      if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
        throw new BoundaryError(400, 'invalid_cursor');
      let cursor = Number(raw);
      const latest = Number(
        (
          await service.store.db.query(
            'SELECT COALESCE(max(id),0) AS last FROM runtime_events WHERE run_id=$1',
            [id],
          )
        ).rows[0].last,
      );
      await checkCurrentRole();
      if (cursor > latest) throw new BoundaryError(400, 'invalid_cursor');
      if (res.destroyed) return;
      if (streams >= 20) throw new BoundaryError(429, 'stream_limit');
      streams++;
      const stop = new AbortController();
      const closed = () => stop.abort();
      res.once('close', closed);
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      let refreshTimer: ReturnType<typeof setTimeout> | undefined;
      let refreshing: Promise<void> | undefined;
      let nextCheck = authenticatedAt + interval;
      // A buffered write must not be flushed as part of a known denial. If
      // there is no pending data, preserve the clean EOF used by clients.
      const deny = () => {
        if (stop.signal.aborted) return;
        stop.abort();
        if (res.destroyed) return;
        if (res.writableNeedDrain || res.writableLength > 0) res.destroy();
        else res.end();
      };
      const armExpiry = () => {
        clearTimeout(expiryTimer);
        if (!authenticated || stop.signal.aborted) return;
        const remaining = authenticated.expiresAt - Date.now();
        if (remaining <= 0) {
          deny();
          return;
        }
        expiryTimer = setTimeout(armExpiry, Math.min(remaining, 2_147_483_647));
      };
      const scheduleRefresh = () => {
        clearTimeout(refreshTimer);
        if (!authenticated || !options.auth || stop.signal.aborted) return;
        refreshTimer = setTimeout(
          () => {
            void refresh();
          },
          Math.max(0, nextCheck - performance.now()),
        );
      };
      const refresh = () => {
        if (!authenticated || !options.auth || stop.signal.aborted) return;
        if (refreshing) return refreshing;
        clearTimeout(refreshTimer);
        refreshing = (async () => {
          try {
            const expiresAt = await reauthorizeStream(
              options.auth!,
              req,
              authenticated,
              () => service.store.requireActiveRole(p),
              stop.signal,
            );
            if (stop.signal.aborted) return;
            authenticated.expiresAt = expiresAt;
            armExpiry();
          } catch {
            deny();
          } finally {
            refreshing = undefined;
            nextCheck = performance.now() + interval;
            scheduleRefresh();
          }
        })();
        return refreshing;
      };
      const checkStreamSession = async () => {
        if (!authenticated) return;
        if (Date.now() >= authenticated.expiresAt) {
          deny();
          return;
        }
        if (performance.now() >= nextCheck) refresh();
        if (refreshing) await refreshing;
        if (!stop.signal.aborted && Date.now() >= authenticated.expiresAt) deny();
      };
      try {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders();
        armExpiry();
        scheduleRefresh();
        const traceId = scoped ? runTraceId(id) : undefined;
        while (!stop.signal.aborted) {
          await checkStreamSession();
          if (stop.signal.aborted) return;
          // Read closing state before its event page so a concurrent terminal
          // transition cannot close the stream ahead of its committed events.
          const snapshot = await service.snapshot(id, p);
          requireActive(authenticated);
          const rows = (
            await service.store.db.query<{
              id: string;
              type: string;
              source_key: string;
              occurred_at: Date | null;
            }>(
              'SELECT id,type,source_key,occurred_at FROM runtime_events WHERE run_id=$1 AND id>$2 ORDER BY id LIMIT 100',
              [id, cursor],
            )
          ).rows;
          await checkCurrentRole();
          for (const event of rows) {
            if (stop.signal.aborted) return;
            await checkStreamSession();
            if (stop.signal.aborted) return;
            requireActive(authenticated);
            const data: {
              runId: string;
              type: string;
              subject?: 'effect' | 'run';
              traceId?: string;
              occurredAt?: string;
            } = { runId: id, type: event.type };
            if (traceId) data.traceId = traceId;
            if (scoped && event.occurred_at) data.occurredAt = event.occurred_at.toISOString();
            if (scoped && ['succeeded', 'unknown_external_result'].includes(event.type)) {
              if (event.source_key === 'effect/result') data.subject = 'effect';
              if (event.source_key === 'terminal') data.subject = 'run';
            }
            if (
              !res.write(`id: ${event.id}\nevent: run_event\ndata: ${JSON.stringify(data)}\n\n`)
            ) {
              await once(res, 'drain', { signal: stop.signal });
              await checkStreamSession();
              if (stop.signal.aborted) return;
              await checkCurrentRole();
            }
            cursor = Number(event.id);
          }
          if (
            (snapshot.terminal ||
              snapshot.status === 'awaiting_review' ||
              snapshot.status === 'unknown') &&
            rows.length < 100
          ) {
            res.end();
            return;
          }
          await pause(50, undefined, { signal: stop.signal });
        }
      } catch (e) {
        if (!stop.signal.aborted) throw e;
      } finally {
        stop.abort();
        res.off('close', closed);
        clearTimeout(expiryTimer);
        clearTimeout(refreshTimer);
        streams--;
      }
      return;
    }
    throw new BoundaryError(404, 'not_found');
  }
  return server;
}
