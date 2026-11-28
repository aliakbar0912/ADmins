import { one, query } from "./db.js";
import { log } from "./log.js";
import { id, now, webhookSecret } from "./util/crypto.js";
import { omb } from "./omb/client.js";
import { requestAgentCall } from "./voice/engine.js";
import { audit } from "./audit.js";
import type { PoolClient } from "pg";

/** Automations: schedule (5-field cron or every-N-minutes), webhook, and event
 * triggers that message an agent or request a call. The scheduler runs
 * in-process; Redis/BullMQ is optional for multi-instance deployments. */

export interface AutomationRow {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { type: "schedule" | "webhook" | "event"; cron?: string; everyMinutes?: number; event?: string; agentId?: string };
  action: { type: "agent_message" | "call_request"; agentId: string; text?: string };
  secret: string;
  last_run_at: number | null;
  next_run_at: number | null;
  run_count: number;
  created_at: number;
  updated_at: number;
}

const timers = new Map<string, NodeJS.Timeout>();

export async function listAutomations(): Promise<AutomationRow[]> {
  const r = await query<AutomationRow>("SELECT * FROM automations ORDER BY created_at DESC");
  return r.rows;
}

export async function getAutomation(aid: string): Promise<AutomationRow | null> {
  return one<AutomationRow>("SELECT * FROM automations WHERE id=$1", [aid]);
}

export async function createAutomation(input: { name: string; trigger: AutomationRow["trigger"]; action: AutomationRow["action"]; enabled?: boolean }): Promise<AutomationRow> {
  const aid = id("aut");
  const next = computeNextRun(input.trigger);
  await query(
    `INSERT INTO automations (id, name, enabled, trigger, action, secret, next_run_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
    [aid, input.name.slice(0, 80), input.enabled !== false, JSON.stringify(input.trigger), JSON.stringify(input.action), webhookSecret(), next, now()]
  );
  const row = await getAutomation(aid);
  if (row) scheduleAutomation(row);
  await audit("owner", "automation.create", aid, { name: input.name });
  return row!;
}

export async function updateAutomation(aid: string, patch: Partial<Pick<AutomationRow, "name" | "enabled" | "trigger" | "action">>): Promise<AutomationRow | null> {
  const row = await getAutomation(aid);
  if (!row) return null;
  const nextTrigger = patch.trigger ?? row.trigger;
  const merged = { ...row, ...patch };
  await query(
    `UPDATE automations SET name=$2, enabled=$3, trigger=$4, action=$5, next_run_at=$6, updated_at=$7 WHERE id=$1`,
    [aid, merged.name, merged.enabled, JSON.stringify(nextTrigger), JSON.stringify(merged.action), computeNextRun(nextTrigger), now()]
  );
  unschedule(aid);
  const updated = await getAutomation(aid);
  if (updated?.enabled) scheduleAutomation(updated);
  await audit("owner", "automation.update", aid);
  return updated;
}

export async function deleteAutomation(aid: string): Promise<boolean> {
  unschedule(aid);
  const r = await query("DELETE FROM automations WHERE id=$1", [aid]);
  await audit("owner", "automation.delete", aid);
  return (r.rowCount ?? 0) > 0;
}

/** Minimal 5-field cron (minute hour dom month dow). Supports *, numbers, lists, ranges and star-slash-N steps. */
export function cronNext(cron: string, from = new Date()): number | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts;
  const match = (expr: string, val: number, minV = 0, maxV = 59): boolean => {
    if (expr === "*") return true;
    for (const piece of expr.split(",")) {
      const [range, stepStr] = piece.split("/");
      const step = stepStr ? Number(stepStr) : 1;
      let lo = minV;
      let hi = maxV;
      if (range !== "*") {
        const [a, b] = range.split("-");
        lo = Number(a);
        hi = b !== undefined ? Number(b) : lo;
      }
      if (stepStr) {
        let hit = false;
        for (let v = lo; v <= hi; v += step) if (v === val) hit = true;
        if (hit) return true;
      } else if (val >= lo && val <= hi) {
        return true;
      }
    }
    return false;
  };
  const t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (
      match(min!, t.getMinutes(), 0, 59) &&
      match(hour!, t.getHours(), 0, 23) &&
      match(dom!, t.getDate(), 1, 31) &&
      match(mon!, t.getMonth() + 1, 1, 12) &&
      match(dow!, t.getDay(), 0, 6)
    ) {
      return t.getTime();
    }
    t.setMinutes(t.getMinutes() + 1);
  }
  return null;
}

function computeNextRun(trigger: AutomationRow["trigger"]): number | null {
  if (trigger.type !== "schedule" || trigger.cron == null) return null;
  return cronNext(trigger.cron) ?? (trigger.everyMinutes ? now() + trigger.everyMinutes * 60_000 : null);
}

function scheduleAutomation(a: AutomationRow) {
  unschedule(a.id);
  if (!a.enabled || a.trigger.type !== "schedule") return;
  const tick = async () => {
    const cur = await getAutomation(a.id);
    if (!cur || !cur.enabled) return;
    await runAutomation(cur, "schedule");
    const nxt = computeNextRun(cur.trigger);
    await query("UPDATE automations SET next_run_at=$2 WHERE id=$1", [a.id, nxt]);
    if (nxt) {
      const t = setTimeout(tick, Math.max(1000, nxt - Date.now()));
      timers.set(a.id, t);
    }
  };
  const first = a.next_run_at ?? computeNextRun(a.trigger);
  if (first) {
    const t = setTimeout(tick, Math.max(1000, first - Date.now()));
    timers.set(a.id, t);
  }
}

function unschedule(aid: string) {
  const t = timers.get(aid);
  if (t) clearTimeout(t);
  timers.delete(aid);
}

export async function runAutomation(a: AutomationRow, source: string): Promise<{ ok: boolean; detail?: string }> {
  const rid = id("run");
  await query("INSERT INTO automation_runs (id, automation_id, started_at, status) VALUES ($1,$2,$3,'running')", [rid, a.id, now()]);
  let ok = true;
  let detail: string | undefined;
  try {
    if (a.action.type === "agent_message") {
      const agent = await one<{ id: string }>("SELECT id FROM agent_mirror WHERE id=$1", [a.action.agentId]);
      if (!agent) throw new Error("agent_not_found");
      await omb.sendMessage(agent.id, { text: a.action.text ?? "", sendId: `auto-${rid}` });
      detail = "message sent";
    } else if (a.action.type === "call_request") {
      const res = await requestAgentCall({ agentId: a.action.agentId, reason: a.name });
      if ("error" in res) {
        ok = false;
        detail = `call denied: ${res.error}`;
      } else {
        detail = "call requested";
      }
    }
  } catch (err) {
    ok = false;
    detail = String(err);
    log.warn({ err: detail, automation: a.id }, "automation run failed");
  }
  await query("UPDATE automation_runs SET finished_at=$2, status=$3, detail=$4 WHERE id=$1", [rid, now(), ok ? "ok" : "error", detail ? JSON.stringify({ detail, source }) : null]);
  await query("UPDATE automations SET last_run_at=$2, run_count=run_count+1 WHERE id=$1", [a.id, now()]);
  return { ok, detail };
}

export async function automationRuns(aid: string, limit: number) {
  const r = await query("SELECT * FROM automation_runs WHERE automation_id=$1 ORDER BY started_at DESC LIMIT $2", [aid, limit]);
  return r.rows;
}

/** Boot scheduler for all enabled automations. */
export async function startScheduler(): Promise<void> {
  const rows = await listAutomations();
  for (const a of rows) scheduleAutomation(a);
  log.info({ count: timers.size }, "automation scheduler started");
}

export function stopScheduler(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}
