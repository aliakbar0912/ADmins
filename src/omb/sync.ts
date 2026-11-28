import { query, one } from "../db.js";
import { notify } from "../notifications.js";
import { log } from "../log.js";
import { now } from "../util/crypto.js";
import type { NotificationLogEntry, OmbFrame, WireBot, WireMessage } from "./types.js";

/** Fold harness frames into MAUS mirrors + notifications. OpenMausBot stays the
 * source of truth; mirrors exist for fast dashboards and previews. */

export function normalizeBot(b: WireBot) {
  const tasks = Array.isArray(b.tasks) ? b.tasks : [];
  const lastInteractionAt = tasks.reduce((acc, t) => Math.max(acc, Number(t.updatedAt ?? t.createdAt ?? 0)), 0) || null;
  return {
    id: b.id,
    name: b.name,
    title: b.title ?? "",
    description: b.description ?? "",
    avatar_url: typeof b.avatarUrl === "string" ? b.avatarUrl : null,
    color: b.color ?? null,
    activity: b.activity ?? (b.busy ? "working" : "idle"),
    busy: Boolean(b.busy),
    unread: Boolean(b.unread),
    model: b.modelSelection ? { instanceId: b.modelSelection.instanceId, model: b.modelSelection.model, effort: b.modelSelection.effort } : null,
    thread_id: b.threadId,
    voice: b.voice ?? null,
    live_voice: b.liveVoice ?? null,
    approval_mode: b.approvalMode ?? null,
    notifications: b.notifications !== false,
    soul: b.soul ?? null,
    last_interaction_at: lastInteractionAt,
    raw: b,
    synced_at: now(),
  };
}

export async function upsertBot(b: WireBot): Promise<void> {
  const n = normalizeBot(b);
  await query(
    `INSERT INTO agent_mirror (id, name, title, description, avatar_url, color, activity, busy, unread, model,
      thread_id, voice, live_voice, approval_mode, notifications, soul, last_interaction_at, raw, synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     ON CONFLICT (id) DO UPDATE SET
       name=$2, title=$3, description=$4, avatar_url=$5, color=$6, activity=$7, busy=$8, unread=$9,
       model=$10, thread_id=$11, voice=$12, live_voice=$13, approval_mode=$14, notifications=$15,
       soul=$16, last_interaction_at=$17, raw=$18, synced_at=$19`,
    [n.id, n.name, n.title, n.description, n.avatar_url, n.color, n.activity, n.busy, n.unread, n.model ? JSON.stringify(n.model) : null,
     n.thread_id, n.voice, n.live_voice, n.approval_mode, n.notifications, n.soul, n.last_interaction_at, JSON.stringify(n.raw), n.synced_at]
  );
  for (const t of tasksOf(b)) await upsertConversation(n.id, t);
}

function tasksOf(b: WireBot) {
  return Array.isArray(b.tasks) ? b.tasks : [];
}

export async function upsertConversation(agentId: string, t: { threadId: string; title?: string; updatedAt?: number; createdAt?: number; unread?: boolean }) {
  await query(
    `INSERT INTO conversation_mirror (thread_id, agent_id, title, unread, last_message_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (thread_id) DO UPDATE SET
       agent_id=$2, title=$3, unread=$4, last_message_at=$5, updated_at=$6`,
    [t.threadId, agentId, t.title ?? "Conversation", Boolean(t.unread), t.updatedAt ?? t.createdAt ?? now(), now()]
  );
}

export async function removeBot(botId: string): Promise<void> {
  await query("DELETE FROM agent_mirror WHERE id=$1", [botId]);
}

export async function applyMessage(threadId: string, m: WireMessage): Promise<void> {
  const conv = await one<{ agent_id: string | null }>("SELECT agent_id FROM conversation_mirror WHERE thread_id=$1", [threadId]);
  const preview = m.text?.slice(0, 160) ?? `[${m.kind}]`;
  await query(
    `INSERT INTO conversation_mirror (thread_id, agent_id, title, unread, last_message_preview, last_message_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$6)
     ON CONFLICT (thread_id) DO UPDATE SET
       last_message_preview=$5, last_message_at=$6, updated_at=$6,
       agent_id=COALESCE(conversation_mirror.agent_id,$2)`,
    [threadId, conv?.agent_id ?? null, "Conversation", m.role === "bot", preview, m.at || now()]
  );
  if (m.role === "bot" && m.turnTerminal) {
    await query("UPDATE agent_mirror SET last_interaction_at=$1 WHERE id IN (SELECT agent_id FROM conversation_mirror WHERE thread_id=$2 AND agent_id IS NOT NULL)", [now(), threadId]);
  }
}

/** Notify-worthy notify kinds, mirroring the harness push kinds. */
const PUSH_KINDS = new Set(["approval", "question", "sign-in", "done"]);

export function onOmbFrame(frame: OmbFrame): void {
  const f = frame as { kind: string; bot?: WireBot; botId?: string; threadId?: string; message?: WireMessage; notification?: NotificationLogEntry };
  switch (frame.kind) {
    case "bot":
      if (f.bot) void upsertBot(f.bot).catch((e) => log.warn({ e: String(e) }, "bot fold failed"));
      break;
    case "bot.deleted":
      if (f.botId) void removeBot(f.botId).catch(() => {});
      break;
    case "message":
    case "message.patch":
      if (f.threadId && f.message) {
        void applyMessage(f.threadId, f.message).catch((e) => log.warn({ e: String(e) }, "message fold failed"));
        if (frame.kind === "message") void maybeNotifyMessage(f.message, f.threadId);
      }
      break;
    case "notify":
      if (f.notification) void maybeNotify(f.notification).catch(() => {});
      break;
    default:
      break;
  }
}

async function maybeNotifyMessage(m: WireMessage, threadId: string) {
  // settled bot reply with a card awaiting the owner = approval/question surface
  if (m.kind === "options" && m.card && !m.card.answered && !m.card.expired && !m.card.dismissed) {
    const kind = m.card.requestType === "question" ? "question" : "approval";
    const agent = await one<{ name: string }>(
      "SELECT name FROM agent_mirror WHERE id IN (SELECT agent_id FROM conversation_mirror WHERE thread_id=$1)",
      [threadId]
    );
    await notify({
      kind,
      title: m.card.title || `${agent?.name ?? "Agent"} needs ${kind === "question" ? "your answer" : "approval"}`,
      body: m.card.subtitle,
      threadId,
      agentId: undefined,
    });
  }
}

async function maybeNotify(n: NotificationLogEntry) {
  const kind = typeof n.kind === "string" ? n.kind : "system";
  const title = typeof n.title === "string" && n.title ? n.title : kind;
  const body = typeof n.body === "string" ? n.body : undefined;
  const threadId = typeof n.threadId === "string" ? n.threadId : typeof n.thread === "string" ? n.thread : undefined;
  const agentId = typeof n.botId === "string" ? n.botId : typeof n.bot === "string" ? n.bot : undefined;
  await notify({ kind: PUSH_KINDS.has(kind) ? kind : "system", title, body, threadId, agentId });
}

/** Pull-based fleet sync (runs every 30s and at boot, independent of SSE). */
export async function syncFleet(fetchBots: () => Promise<unknown>): Promise<number> {
  const res = (await fetchBots()) as { bots?: WireBot[] } | WireBot[];
  const bots = Array.isArray(res) ? res : res.bots ?? [];
  for (const b of bots) {
    if (b.hidden) continue;
    await upsertBot(b);
  }
  return bots.length;
}
