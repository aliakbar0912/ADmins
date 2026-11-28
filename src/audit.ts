import { query } from "./db.js";
import { id, now } from "./util/crypto.js";

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  action: string;
  target?: string | null;
  detail?: unknown;
}

export async function audit(actor: string, action: string, target?: string, detail?: unknown): Promise<void> {
  await query("INSERT INTO audit_logs (ts, actor, action, target, detail) VALUES ($1,$2,$3,$4,$5)", [
    now(),
    actor,
    action,
    target ?? null,
    detail ? JSON.stringify(detail) : null,
  ]);
}

export async function auditList(opts: { limit: number; action?: string; actor?: string }): Promise<AuditEntry[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.action) {
    params.push(`${opts.action}%`);
    clauses.push(`action LIKE $${params.length}`);
  }
  if (opts.actor) {
    params.push(opts.actor);
    clauses.push(`actor = $${params.length}`);
  }
  params.push(opts.limit);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const r = await query(
    `SELECT id, ts, actor, action, target, detail FROM audit_logs ${where} ORDER BY ts DESC LIMIT $${params.length}`,
    params
  );
  return r.rows as AuditEntry[];
}

export const auditId = () => id("aud");
