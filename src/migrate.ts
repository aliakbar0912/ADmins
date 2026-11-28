import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "./db.js";
import { log } from "./log.js";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/** Idempotent SQL-file migration runner, tracked in _maus_migrations. */
export async function migrate(): Promise<string[]> {
  await query(`CREATE TABLE IF NOT EXISTS _maus_migrations (
    name TEXT PRIMARY KEY,
    applied_at BIGINT NOT NULL
  )`);
  const applied = new Set(
    (await query<{ name: string }>("SELECT name FROM _maus_migrations")).rows.map((r) => r.name)
  );
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    const started = Date.now();
    await query("BEGIN");
    try {
      await query(sql);
      await query("INSERT INTO _maus_migrations (name, applied_at) VALUES ($1, $2)", [file, Date.now()]);
      await query("COMMIT");
      ran.push(file);
      log.info({ file, ms: Date.now() - started }, "migration applied");
    } catch (err) {
      await query("ROLLBACK").catch(() => {});
      log.error({ file, err: String(err) }, "migration failed");
      throw err;
    }
  }
  return ran;
}
