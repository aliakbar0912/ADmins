import { query, one } from "./db.js";
import { id, now } from "./util/crypto.js";
import { bus } from "./bus.js";
import { log } from "./log.js";

export interface NotificationRow {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  thread_id: string | null;
  agent_id: string | null;
  read: boolean;
  created_at: number;
}

/** Persist + fan out a notification (WS bus frame + optional APNs via push hook). */
export type PushHook = (n: { id: string; kind: string; title: string; body?: string; threadId?: string; agentId?: string }) => Promise<void>;
let pushHook: PushHook | null = null;
export function setPushHook(hook: PushHook) {
  pushHook = hook;
}

export async function notify(input: {
  kind: string;
  title: string;
  body?: string;
  threadId?: string;
  agentId?: string;
  push?: boolean;
}): Promise<NotificationRow> {
  const n: NotificationRow = {
    id: id("ntf"),
    kind: input.kind,
    title: input.title.slice(0, 200),
    body: input.body?.slice(0, 500) ?? null,
    thread_id: input.threadId ?? null,
    agent_id: input.agentId ?? null,
    read: false,
    created_at: now(),
  };
  await query(
    `INSERT INTO notifications (id, kind, title, body, thread_id, agent_id, read, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [n.id, n.kind, n.title, n.body, n.thread_id, n.agent_id, n.read, n.created_at]
  );
  bus.publish({ type: "notification", notification: publicNotification(n) });
  if (input.push !== false) {
    try {
      await pushHook?.({ id: n.id, kind: n.kind, title: n.title, body: n.body ?? undefined, threadId: n.thread_id ?? undefined, agentId: n.agent_id ?? undefined });
    } catch (err) {
      log.warn({ err: String(err) }, "push fanout failed");
    }
  }
  return n;
}

export function publicNotification(n: NotificationRow) {
  return {
    id: n.id,
    kind: n.kind,
    title: n.title,
    body: n.body,
    threadId: n.thread_id,
    agentId: n.agent_id,
    read: n.read,
    createdAt: n.created_at,
  };
}

export async function notificationList(limit: number): Promise<NotificationRow[]> {
  const r = await query<NotificationRow>(
    "SELECT * FROM notifications ORDER BY read ASC, created_at DESC LIMIT $1",
    [limit]
  );
  return r.rows;
}

export async function markNotificationsRead(ids?: string[]): Promise<void> {
  if (ids && ids.length) {
    await query("UPDATE notifications SET read=true WHERE id = ANY($1)", [ids]);
  } else {
    await query("UPDATE notifications SET read=true WHERE read=false");
  }
}

export async function unreadCount(): Promise<number> {
  const row = await one<{ count: string }>("SELECT count(*) FROM notifications WHERE read=false");
  return Number(row?.count ?? 0);
}
