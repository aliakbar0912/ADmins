import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { requireAuth, authOf } from "../auth.js";
import { query, one, dbHealthy } from "../db.js";
import { omb, OmbError } from "../omb/client.js";
import { syncFleet } from "../omb/sync.js";
import { ombSse } from "../omb/sse.js";
import { config, flags } from "../config.js";
import { currentStatus, diskUsage, apiStats } from "../metrics.js";
import { notificationList, markNotificationsRead, publicNotification, unreadCount } from "../notifications.js";
import { callList, publicCall } from "../voice/store.js";

export interface AgentMirrorRow {
  id: string; name: string; title: string; description: string; avatar_url: string | null; color: string | null;
  activity: string; busy: boolean; unread: boolean; model: { instanceId: string; model: string; effort?: string } | null;
  thread_id: string; voice: string | null; live_voice: string | null; approval_mode: string | null;
  notifications: boolean; soul: string | null; last_interaction_at: number | null; raw: Record<string, unknown>;
}

export function publicAgent(r: AgentMirrorRow): AgentPublic {
  return {
    id: r.id,
    name: r.name,
    title: r.title,
    description: r.description,
    avatarUrl: r.avatar_url,
    color: r.color,
    activity: r.activity,
    busy: r.busy,
    unread: r.unread,
    model: r.model,
    threadId: r.thread_id,
    voice: r.voice,
    liveVoice: r.live_voice,
    approvalMode: r.approval_mode,
    notifications: r.notifications,
    lastInteractionAt: r.last_interaction_at,
  };
}

export interface AgentPublic {
  id: string; name: string; title: string; description: string; avatarUrl: string | null; color: string | null;
  activity: string; busy: boolean; unread: boolean; model: { instanceId: string; model: string; effort?: string } | null;
  threadId: string; voice: string | null; liveVoice: string | null; approvalMode: string | null;
  notifications: boolean; lastInteractionAt: number | null; tasks?: Array<Record<string, unknown>>;
}

export function ombPathForAttachment(path: string): string {
  // OMB serves attachments at /api/attachments/<file>
  return path.startsWith("/") ? path : `/api/attachments/${path}`;
}

export default async function appRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req, reply) => {
    if (req.url.startsWith("/api") && !req.url.startsWith("/api/auth") && !req.url.startsWith("/api/devices/pair/claim")) {
      return requireAuth(req, reply);
    }
  });

  app.get("/api/overview", async (req) => {
    const agents = await query<AgentMirrorRow>("SELECT * FROM agent_mirror ORDER BY name ASC");
    const online = agents.rows.filter((a) => a.activity === "working" || a.activity === "idle").length;
    const running = agents.rows.filter((a) => a.busy).length;
    const conversations = await query(
      `SELECT c.*, a.name AS agent_name, a.avatar_url AS agent_avatar
       FROM conversation_mirror c LEFT JOIN agent_mirror a ON a.id = c.agent_id
       ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC LIMIT 5`
    );
    const calls = (await callList(5)).map(publicCall);
    const notifications = (await notificationList(20)).map(publicNotification);
    const disk = await diskUsage();
    const core = currentStatus();
    return {
      server: {
        ...core,
        disk,
        db: { ok: await dbHealthy(), latencyMs: null },
        omb: {
          connected: ombSse.connected,
          url: config.OPENMAUSBOT_BASE_URL,
          lastEventAt: ombSse.lastEventAt,
        },
        livekit: { configured: flags.livekit },
        api: apiStats(),
      },
      agents: { total: agents.rows.length, online },
      tasks: { active: running },
      recentConversations: conversations.rows.map((c) => ({
        threadId: c.thread_id,
        agentId: c.agent_id,
        agentName: c.agent_name,
        agentAvatarUrl: c.agent_avatar,
        title: c.title,
        preview: c.last_message_preview,
        updatedAt: c.last_message_at ?? c.updated_at,
        unread: c.unread,
      })),
      recentCalls: calls,
      notifications: notifications,
      unreadNotifications: await unreadCount(),
    };
  });

  app.get("/api/agents", async (req) => {
    const includeTasks = (req.query as { includeTasks?: string }).includeTasks === "1";
    const agents = await query<AgentMirrorRow>("SELECT * FROM agent_mirror ORDER BY name ASC");
    return agents.rows.map((a) => {
      const pub = publicAgent(a);
      if (includeTasks) {
        const raw = a.raw as { tasks?: Array<Record<string, unknown>> };
        pub.tasks = (raw.tasks ?? []).map((t) => ({
          threadId: t.threadId,
          title: t.title,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          unread: t.unread,
          activity: t.activity,
          busy: t.busy,
          archivedAt: t.archivedAt,
        }));
      }
      return pub;
    });
  });

  app.get("/api/agents/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await one<AgentMirrorRow>("SELECT * FROM agent_mirror WHERE id=$1", [id]);
    if (!row) return reply.code(404).send({ error: { code: "not_found", message: "agent not found" } });
    let activity: unknown[] = [];
    let overview: unknown = null;
    try {
      activity = ((await omb.botActivity(id)) as { activity?: unknown[] }).activity ?? [];
    } catch { /* harness route unavailable */ }
    try {
      overview = await omb.botOverview(id);
    } catch { /* optional */ }
    return { agent: publicAgent(row), activity, overview };
  });

  app.patch("/api/agents/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        name: z.string().min(1).max(80).optional(),
        title: z.string().max(120).optional(),
        description: z.string().max(400).optional(),
        soul: z.string().max(8000).optional(),
        notifications: z.boolean().optional(),
        voice: z.string().max(120).nullish(),
        liveVoice: z.string().max(120).nullish(),
        color: z.string().max(20).optional(),
        model: z.object({ instanceId: z.string(), model: z.string(), effort: z.string().optional() }).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const { model, ...rest } = body.data;
    try {
      const profilePatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) if (v !== undefined) profilePatch[k] = v;
      if (Object.keys(profilePatch).length) await omb.patchProfile(id, profilePatch);
      if (model) await omb.patchModel(id, model);
      await syncFleet(() => omb.bots());
      const row = await one<AgentMirrorRow>("SELECT * FROM agent_mirror WHERE id=$1", [id]);
      return row ? { agent: publicAgent(row) } : reply.code(200).send({ ok: true });
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.post("/api/agents/:id/interrupt", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await omb.interrupt(id);
      return reply.code(204).send();
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.post("/api/agents/:id/read", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await omb.markRead(id);
      return reply.code(204).send();
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.delete("/api/agents/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { confirm?: boolean };
    if (body.confirm !== true) {
      return reply.code(400).send({ error: { code: "confirm_required", message: "pass { confirm: true } to delete" } });
    }
    try {
      await omb.deleteBot(id);
      return reply.code(204).send();
    } catch (err) {
      return ombError(reply, err);
    }
  });

  for (const sub of ["skills", "mcp-servers"]) {
    app.get(`/api/agents/:id/${sub}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return sub === "skills" ? await omb.botSkills(id) : await omb.botMcpServers(id);
      } catch (err) {
        return ombError(reply, err);
      }
    });
  }

  app.get("/api/models", async (_req, reply) => {
    try {
      return await omb.instances();
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.get("/api/conversations", async () => {
    const r = await query(
      `SELECT c.thread_id, c.agent_id, c.title, c.unread, c.last_message_preview, c.last_message_at, c.updated_at,
              a.name AS agent_name, a.avatar_url AS agent_avatar
       FROM conversation_mirror c LEFT JOIN agent_mirror a ON a.id = c.agent_id
       ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC LIMIT 100`
    );
    return r.rows.map((c) => ({
      threadId: c.thread_id,
      agentId: c.agent_id,
      agentName: c.agent_name,
      agentAvatarUrl: c.agent_avatar,
      title: c.title,
      preview: c.last_message_preview,
      updatedAt: c.last_message_at ?? c.updated_at,
      unread: c.unread,
    }));
  });

  app.get("/api/conversations/:threadId/messages", async (req, reply) => {
    const { threadId } = req.params as { threadId: string };
    const q = z.object({ before: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid query" } });
    try {
      const page = await omb.botMessages(threadId, q.data.before, q.data.limit);
      const messages = (page.messages ?? []).map((m) => ({
        id: m.id,
        threadId,
        role: m.role,
        kind: m.kind,
        text: m.text,
        at: m.at,
        turnId: m.turnId,
        itemId: m.itemId,
        turnTerminal: m.turnTerminal,
        card: m.card ?? undefined,
        activity: m.tool ? { tool: m.tool.label ?? m.tool.name, state: m.tool.state, spoken: m.tool.spoken, error: m.tool.error } : undefined,
        attachments: (m.attachments ?? []).map((a) => ({
          kind: a.kind,
          url: ombPathForAttachment(a.path),
          mime: a.mime,
          name: a.name,
          durationMs: a.durationMs,
        })),
      }));
      return { messages, hasMore: Boolean(page.hasMore) };
    } catch (err) {
      return ombError(reply, err);
    }
  });

  const sendDedup = new Map<string, number>();
  app.post("/api/conversations/:threadId/messages", async (req, reply) => {
    const { threadId } = req.params as { threadId: string };
    const body = z.object({ text: z.string().min(1).max(32000), sendId: z.string().max(80).optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const agent = await one<{ id: string }>("SELECT id FROM agent_mirror WHERE id IN (SELECT agent_id FROM conversation_mirror WHERE thread_id=$1) UNION SELECT id FROM agent_mirror WHERE thread_id=$1 LIMIT 1", [threadId]);
    if (!agent) return reply.code(404).send({ error: { code: "thread_not_found", message: "no agent for thread" } });
    if (body.data.sendId) {
      const seen = sendDedup.get(body.data.sendId);
      if (seen && Date.now() - seen < 5 * 60_000) {
        return reply.code(409).send({ error: { code: "duplicate", message: "sendId already processed" } });
      }
      sendDedup.set(body.data.sendId, Date.now());
    }
    try {
      await omb.sendMessage(agent.id, { text: body.data.text, sendId: body.data.sendId, threadId });
      return reply.send({ ok: true, threadId });
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.post("/api/conversations/:threadId/cards/:messageId", async (req, reply) => {
    const { threadId, messageId } = req.params as { threadId: string; messageId: string };
    const body = z.object({ option: z.string().min(1).max(200) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const agent = await one<{ id: string }>(
      "SELECT id FROM agent_mirror WHERE id IN (SELECT agent_id FROM conversation_mirror WHERE thread_id=$1) LIMIT 1",
      [threadId]
    );
    if (!agent) return reply.code(404).send({ error: { code: "thread_not_found", message: "no agent for thread" } });
    try {
      await omb.answerCard(agent.id, messageId, { option: body.data.option });
      return reply.code(204).send();
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.post("/api/conversations/:threadId/respond", async (req, reply) => {
    const { threadId } = req.params as { threadId: string };
    const body = z.object({ messageId: z.string().optional(), text: z.string().min(1).max(8000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    try {
      await omb.respond(threadId, body.data);
      return reply.code(204).send();
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.get("/api/search", async (req, reply) => {
    const q = z.object({ q: z.string().min(1).max(200) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid query" } });
    try {
      return await omb.search(q.data.q);
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.post("/api/attachments", async (req, reply) => {
    const file = await (req as unknown as { file: () => Promise<{ buffer: Buffer; filename: string; mimetype: string } | undefined> }).file();
    if (!file) return reply.code(400).send({ error: { code: "file_required", message: "multipart file required" } });
    if (file.buffer.length > 20 * 1024 * 1024) {
      return reply.code(413).send({ error: { code: "too_large", message: "file exceeds 20MB" } });
    }
    try {
      const res = await omb.uploadAttachment(file.buffer, file.filename, file.mimetype);
      return reply.send(res);
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.get("/api/attachments/*", async (req, reply) => {
    const url = (req as unknown as { url: string }).url;
    const path = url.replace(/^\/api/, "");
    try {
      const upstream = await omb.fetchBinary(path);
      if (!upstream.ok) return reply.code(upstream.status).send({ error: { code: "upstream", message: "harness refused" } });
      const buf = Buffer.from(await upstream.arrayBuffer());
      return reply
        .header("content-type", upstream.headers.get("content-type") ?? "application/octet-stream")
        .header("cache-control", "private, max-age=86400")
        .send(buf);
    } catch (err) {
      return ombError(reply, err);
    }
  });

  app.get("/api/notifications", async (req) => {
    const limit = Math.min(200, Number((req.query as { limit?: string }).limit ?? 50));
    const rows = await notificationList(limit);
    return rows.map(publicNotification);
  });

  app.post("/api/notifications/read", async (req) => {
    const body = (req.body ?? {}) as { ids?: string[] };
    await markNotificationsRead(body.ids);
    return { ok: true };
  });

  app.get("/api/unread-count", async () => ({ count: await unreadCount() }));
}

export function ombError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof OmbError) {
    const map: Record<number, number> = { 404: 404, 403: 403, 401: 502, 409: 409, 400: 400 };
    const status = map[err.status] ?? 502;
    return reply.code(status).send({ error: { code: `omb_${err.status}`, message: err.message } });
  }
  return reply.code(502).send({ error: { code: "omb_unreachable", message: err instanceof Error ? err.message : String(err) } });
}
