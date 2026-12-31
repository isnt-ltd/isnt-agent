import { DatabaseSync } from 'node:sqlite';
import { createServer, type ServerResponse } from 'node:http';
import { effectCommand, digest, tenantIdSchema, type Receipt } from './contracts';

// The CLI fixture remains limited to its two synthetic tenants. A private test
// can explicitly supply different scope keys to exercise the framework contract.
export function destination(
  path: string,
  tenants: readonly string[] = ['tenant-a', 'tenant-b'],
  interactive?: { initialRecordValue: string },
) {
  const initialValue =
    interactive && effectCommand.shape.value.parse(interactive.initialRecordValue);
  const allowedTenants = new Set(tenants.map((tenant) => tenantIdSchema.parse(tenant)));
  if (!allowedTenants.size) throw new Error('fixture_tenants_required');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS writes(id INTEGER PRIMARY KEY AUTOINCREMENT,tenant TEXT NOT NULL,operation TEXT NOT NULL,hash TEXT NOT NULL,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dispatches(tenant TEXT NOT NULL,operation TEXT NOT NULL);
  `);
  const json = (r: ServerResponse, status: number, data: unknown) => {
    r.writeHead(status, { 'content-type': 'application/json' });
    r.end(JSON.stringify(data));
  };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?', 1)[0]!;
      if (req.method === 'GET' && path === '/health') {
        json(res, 200, { mode: 'synthetic' });
        return;
      }
      const record = /^\/records\/([^/]+)\/record-001$/.exec(path);
      if (req.method === 'GET' && record && allowedTenants.has(record[1]!)) {
        // Only the interactive demo follows committed writes. Historical fixtures read a fixed record.
        const value =
          initialValue === undefined
            ? 'synthetic original'
            : (db
                .prepare('SELECT value FROM writes WHERE tenant=? ORDER BY id DESC LIMIT 1')
                .get(record[1]!)?.value ?? initialValue);
        json(res, 200, { recordId: 'record-001', value });
        return;
      }
      const query = /^\/effects\/([^/]+)\/([a-f0-9-]{36})$/.exec(path);
      if (req.method === 'GET' && query && allowedTenants.has(query[1]!)) {
        const rows = db
          .prepare('SELECT * FROM writes WHERE tenant=? AND operation=? ORDER BY id')
          .all(query[1]!, query[2]!);
        if (!rows.length) {
          json(res, 404, { error: 'not_found' });
          return;
        }
        const row = rows[0]!;
        json(res, 200, {
          operationId: row.operation,
          tenantId: row.tenant,
          recordId: 'record-001',
          value: row.value,
          receiptId: row.id,
        });
        return;
      }
      const stats = /^\/stats\/([^/]+)\/([a-f0-9-]{36})$/.exec(path);
      if (req.method === 'GET' && stats && allowedTenants.has(stats[1]!)) {
        const count = db
          .prepare('SELECT count(*) AS count FROM writes WHERE tenant=? AND operation=?')
          .get(stats[1]!, stats[2]!)!;
        const sent = db
          .prepare('SELECT count(*) AS count FROM dispatches WHERE tenant=? AND operation=?')
          .get(stats[1]!, stats[2]!)!;
        json(res, 200, { effects: count.count, dispatches: sent.count });
        return;
      }
      if (req.method === 'POST' && path === '/effects') {
        let raw = '';
        for await (const chunk of req) {
          raw += String(chunk);
          if (Buffer.byteLength(raw) > 4096) {
            json(res, 413, { error: 'body_limit' });
            return;
          }
        }
        const command = effectCommand.parse(JSON.parse(raw) as unknown);
        if (!allowedTenants.has(command.tenantId)) {
          json(res, 400, { error: 'invalid_fixture_request' });
          return;
        }
        const hash = digest(command);
        db.exec('BEGIN IMMEDIATE');
        let receipt: Receipt;
        try {
          db.prepare('INSERT INTO dispatches VALUES(?,?)').run(
            command.tenantId,
            command.operationId,
          );
          const prior = db
            .prepare('SELECT * FROM writes WHERE tenant=? AND operation=? ORDER BY id')
            .get(command.tenantId, command.operationId);
          if (prior && prior.hash !== hash) {
            db.exec('ROLLBACK');
            json(res, 409, { error: 'operation_conflict' });
            return;
          }
          const row =
            prior && command.safety === 'idempotent'
              ? prior
              : (() => {
                  const result = db
                    .prepare('INSERT INTO writes(tenant,operation,hash,value) VALUES(?,?,?,?)')
                    .run(command.tenantId, command.operationId, hash, command.value);
                  return {
                    id: Number(result.lastInsertRowid),
                    tenant: command.tenantId,
                    operation: command.operationId,
                    value: command.value,
                  };
                })();
          receipt = {
            operationId: String(row.operation),
            tenantId: command.tenantId,
            recordId: command.recordId,
            value: String(row.value),
            receiptId: Number(row.id),
          };
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
        if (command.scenario === 'commit_then_hold') {
          // Commit is independently durable. Intentionally withhold the acknowledgment.
          const timer = setTimeout(() => {
            timers.delete(timer);
            res.destroy();
          }, 60_000);
          timer.unref();
          timers.add(timer);
        } else json(res, 200, receipt);
        return;
      }
      json(res, 404, { error: 'not_found' });
    })().catch(() => json(res, 400, { error: 'invalid_fixture_request' }));
  });
  return {
    server,
    close: () => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      db.close();
    },
  };
}
if (require.main === module) {
  const app = destination(process.env.DESTINATION_DB ?? '/data/destination.sqlite');
  app.server.listen(8092, '0.0.0.0');
  process.once('SIGTERM', () => app.server.close(() => app.close()));
}
