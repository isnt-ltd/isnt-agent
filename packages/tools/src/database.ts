import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { DemoLookupInput } from "./schemas.ts";
import { ToolFault } from "./limits.ts";

const rowSchema = z.strictObject({
  id: z.string(), name: z.string(),
  category: z.enum(["design", "engineering", "operations"]),
  status: z.enum(["draft", "ready", "blocked"]),
});
export type DemoItem = z.infer<typeof rowSchema>;
export interface DemoLookupResult { kind: "demo-lookup"; source: "synthetic"; table: "demo_items"; rows: DemoItem[]; count: number; }

const DEMO_ROWS: readonly DemoItem[] = Object.freeze([
  { id: "demo-001", name: "Synthetic welcome screen", category: "design", status: "ready" },
  { id: "demo-002", name: "Synthetic review queue", category: "engineering", status: "draft" },
  { id: "demo-003", name: "Synthetic missing evidence exercise", category: "operations", status: "blocked" },
  { id: "demo-004", name: "Synthetic export checklist", category: "operations", status: "ready" },
  { id: "demo-005", name: "Synthetic session replay", category: "engineering", status: "ready" },
  { id: "demo-006", name: "Synthetic contrast exercise", category: "design", status: "draft" },
]);

/** Fixed in-memory demo database. No path, connection string, SQL or database handle is exposed. */
export function createDemoLookup(): { lookup(input: DemoLookupInput): DemoLookupResult; close(): void } {
  const database = new DatabaseSync(":memory:", { allowExtension: false, enableForeignKeyConstraints: true });
  database.exec("CREATE TABLE demo_items (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL) STRICT");
  const insert = database.prepare("INSERT INTO demo_items (id, name, category, status) VALUES (?, ?, ?, ?)");
  for (const row of DEMO_ROWS) insert.run(row.id, row.name, row.category, row.status);
  database.exec("PRAGMA query_only = ON");
  const statement = database.prepare(`
    SELECT id, name, category, status FROM demo_items
    WHERE (? IS NULL OR id = ?)
      AND (? IS NULL OR category = ?)
      AND (? IS NULL OR status = ?)
      AND (? IS NULL OR substr(name, 1, length(?)) = ? COLLATE NOCASE)
    ORDER BY id LIMIT ?
  `);
  let closed = false;
  return {
    lookup(input) {
      if (closed) throw new ToolFault("closed", "The local tools instance is closed.");
      const { id = null, category = null, status = null, namePrefix = null } = input.filters;
      const rows = z.array(rowSchema).parse(statement.all(id, id, category, category, status, status, namePrefix, namePrefix, namePrefix, input.limit));
      return { kind: "demo-lookup", source: "synthetic", table: "demo_items", rows, count: rows.length };
    },
    close() { if (!closed) { closed = true; database.close(); } },
  };
}
