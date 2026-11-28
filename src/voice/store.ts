import { query, one } from "../db.js";
import { id, now } from "../util/crypto.js";

export type CallStatus = "ringing" | "active" | "ended" | "missed" | "declined" | "failed";
export type CallMode = "native" | "bridge" | "livekit";
export type CallDirection = "outgoing" | "incoming";

export interface CallRow {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  agent_avatar_url: string | null;
  direction: CallDirection;
  mode: CallMode;
  status: CallStatus;
  started_at: number;
  answered_at: number | null;
  ended_at: number | null;
  duration_sec: number | null;
  end_reason: string | null;
  session: Record<string, unknown> | null;
  room: Record<string, unknown> | null;
}

export function publicCall(c: CallRow) {
  return {
    id: c.id,
    agentId: c.agent_id,
    agentName: c.agent_name,
    agentAvatarUrl: c.agent_avatar_url,
    direction: c.direction,
    mode: c.mode,
    status: c.status,
    startedAt: c.started_at,
    answeredAt: c.answered_at,
    endedAt: c.ended_at,
    durationSec: c.duration_sec,
    endReason: c.end_reason,
  };
}

export async function createCall(input: {
  agentId: string | null;
  agentName: string | null;
  agentAvatarUrl: string | null;
  direction: CallDirection;
  mode: CallMode;
  session?: Record<string, unknown> | null;
  room?: Record<string, unknown> | null;
}): Promise<CallRow> {
  const c: CallRow = {
    id: id("call"),
    agent_id: input.agentId,
    agent_name: input.agentName,
    agent_avatar_url: input.agentAvatarUrl,
    direction: input.direction,
    mode: input.mode,
    status: "ringing",
    started_at: now(),
    answered_at: null,
    ended_at: null,
    duration_sec: null,
    end_reason: null,
    session: input.session ?? null,
    room: input.room ?? null,
  };
  await query(
    `INSERT INTO calls (id, agent_id, agent_name, agent_avatar_url, direction, mode, status, started_at, session, room)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [c.id, c.agent_id, c.agent_name, c.agent_avatar_url, c.direction, c.mode, c.status, c.started_at,
     c.session ? JSON.stringify(c.session) : null, c.room ? JSON.stringify(c.room) : null]
  );
  await event(c.id, "created", { mode: c.mode, direction: c.direction });
  return c;
}

export async function callById(callId: string): Promise<CallRow | null> {
  return one<CallRow>("SELECT * FROM calls WHERE id=$1", [callId]);
}

async function patch(callId: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${snake(k)}=$${i + 2}`).join(", ");
  await query(`UPDATE calls SET ${sets} WHERE id=$1`, [callId, ...keys.map((k) => serialize(fields[k]))]);
}

function serialize(v: unknown): unknown {
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v;
}
function snake(k: string): string {
  return k.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
}

export async function event(callId: string, type: string, detail?: unknown): Promise<void> {
  await query("INSERT INTO call_events (call_id, at, type, detail) VALUES ($1,$2,$3,$4)", [
    callId,
    now(),
    type,
    detail ? JSON.stringify(detail) : null,
  ]);
}

export async function transcriptAdd(callId: string, role: "user" | "agent", text: string): Promise<void> {
  await query("INSERT INTO call_transcript (call_id, at, role, text) VALUES ($1,$2,$3,$4)", [callId, now(), role, text]);
}

export async function transcriptFor(callId: string): Promise<Array<{ at: number; role: string; text: string }>> {
  const r = await query<{ at: number; role: string; text: string }>(
    "SELECT at, role, text FROM call_transcript WHERE call_id=$1 ORDER BY id ASC",
    [callId]
  );
  return r.rows;
}

export async function answerCall(callId: string): Promise<CallRow | null> {
  const c = await callById(callId);
  if (!c || (c.status !== "ringing" && c.status !== "active")) return c;
  if (c.status === "ringing") {
    await patch(callId, { status: "active", answered_at: now() });
    await event(callId, "answered");
  }
  return callById(callId);
}

export async function endCall(callId: string, status: CallStatus, reason: string): Promise<CallRow | null> {
  const c = await callById(callId);
  if (!c || (c.status !== "ringing" && c.status !== "active")) return c;
  const endedAt = now();
  const durationSec = c.answered_at ? Math.max(0, Math.round((endedAt - c.answered_at) / 1000)) : null;
  await patch(callId, { status, ended_at: endedAt, duration_sec: durationSec, end_reason: reason });
  await event(callId, "ended", { status, reason, durationSec });
  return callById(callId);
}

export async function callList(limit: number, agentId?: string): Promise<CallRow[]> {
  const r = agentId
    ? await query<CallRow>("SELECT * FROM calls WHERE agent_id=$1 ORDER BY started_at DESC LIMIT $2", [agentId, limit])
    : await query<CallRow>("SELECT * FROM calls ORDER BY started_at DESC LIMIT $1", [limit]);
  return r.rows;
}

/** Calls still "ringing" older than 45s are shown as missed (computed on read). */
export async function sweepMissedCalls(): Promise<void> {
  await query(
    `UPDATE calls SET status='missed', ended_at=$1, end_reason='no_answer'
     WHERE status='ringing' AND started_at < $2`,
    [now(), now() - 45_000]
  );
}

/** Per-agent call policy. */
export interface CallSettingsRow {
  agent_id: string;
  allowed: boolean;
  quiet_start: string | null;
  quiet_end: string | null;
  max_duration_sec: number;
  modes: string[] | null;
  retry: { maxAttempts?: number; backoffMin?: number } | null;
  updated_at: number;
}

export async function callSettingsFor(agentId: string): Promise<CallSettingsRow> {
  const row = await one<CallSettingsRow>("SELECT * FROM call_settings WHERE agent_id=$1", [agentId]);
  if (row) return row;
  const created: CallSettingsRow = {
    agent_id: agentId,
    allowed: true,
    quiet_start: null,
    quiet_end: null,
    max_duration_sec: 1800,
    modes: null,
    retry: null,
    updated_at: now(),
  };
  await query(
    "INSERT INTO call_settings (agent_id, allowed, quiet_start, quiet_end, max_duration_sec, modes, retry, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",
    [created.agent_id, created.allowed, created.quiet_start, created.quiet_end, created.max_duration_sec,
     created.modes ? JSON.stringify(created.modes) : null, created.retry ? JSON.stringify(created.retry) : null, created.updated_at]
  );
  return created;
}

export async function saveCallSettings(agentId: string, patch: Partial<Omit<CallSettingsRow, "agent_id" | "updated_at">>): Promise<CallSettingsRow> {
  await callSettingsFor(agentId);
  const keys = Object.keys(patch).filter((k) => k !== "agent_id" && (patch as Record<string, unknown>)[k] !== undefined);
  if (keys.length) {
    const sets = keys.map((k, i) => `${snake(k)}=$${i + 2}`).join(", ");
    await query(
      `UPDATE call_settings SET ${sets}, updated_at=$${keys.length + 2} WHERE agent_id=$1`,
      [agentId, ...keys.map((k) => serialize((patch as Record<string, unknown>)[k])), now()]
    );
  }
  return callSettingsFor(agentId);
}

export function withinQuietHours(s: CallSettingsRow, at = new Date()): boolean {
  if (!s.quiet_start || !s.quiet_end) return false;
  if (s.quiet_start === s.quiet_end) return false;
  const minutes = at.getHours() * 60 + at.getMinutes();
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map((x) => Number(x));
    return (h || 0) * 60 + (m || 0);
  };
  const start = toMin(s.quiet_start);
  const end = toMin(s.quiet_end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
