import { Pool, types as pgTypes, type QueryResult, type QueryResultRow } from "pg";
import { log } from "./log.js";

// Epoch-ms bigint columns must arrive as JS numbers (int8 default is string,
// which produces "Invalid Date" downstream). Safe: all values < 2^53.
pgTypes.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));

/** Lazy pool: the connection string is read when the first query runs, not at
 * module load, so tests (and one-shot CLIs) can point DATABASE_URL wherever
 * they need before touching the database. */
let _pool: Pool | null = null;

export function getPool(): Pool {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL ?? "postgres://maus:maus@127.0.0.1:5432/maus",
      max: 10,
      idleTimeoutMillis: 30_000,
    });
  }
  return _pool;
}

export async function closePool(): Promise<void> {
  if (_pool) {
    const p = _pool;
    _pool = null;
    await p.end();
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
  return getPool().query<T>(sql, params as never[]);
}

export async function one<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await query<T>(sql, params);
  return r.rows[0] ?? null;
}

export async function tx<T>(fn: (q: typeof query) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const wrapped = (async <R extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) =>
      client.query<R>(sql, params as never[])) as typeof query;
    const out = await fn(wrapped);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function dbHealthy(): Promise<boolean> {
  try {
    await query("SELECT 1");
    return true;
  } catch (err) {
    log.warn({ err: String(err) }, "db health check failed");
    return false;
  }
}
