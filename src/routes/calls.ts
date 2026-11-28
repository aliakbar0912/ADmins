import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth, authOf, getSetting, setSetting } from "../auth.js";
import { audit } from "../audit.js";
import { omb } from "../omb/client.js";
import { flags } from "../config.js";
import {
  answer as answerEngine, hangup as hangupEngine, requestAgentCall, startOutgoing, resolveMode,
} from "../voice/engine.js";
import {
  callById, callList, publicCall, callSettingsFor, saveCallSettings, sweepMissedCalls, transcriptFor, withinQuietHours,
} from "../voice/store.js";
import { one } from "../db.js";

export default async function callRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.post("/api/calls", async (req, reply) => {
    const body = z.object({ agentId: z.string().min(1), mode: z.enum(["native", "bridge", "livekit"]).optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const agent = await one<{ id: string; name: string; avatar_url: string | null; thread_id: string }>(
      "SELECT id, name, avatar_url, thread_id FROM agent_mirror WHERE id=$1",
      [body.data.agentId]
    );
    if (!agent) return reply.code(404).send({ error: { code: "agent_not_found", message: "agent not found" } });
    const settings = await callSettingsFor(agent.id);
    if (!settings.allowed) return reply.code(403).send({ error: { code: "calls_disabled", message: "calling disabled for this agent" } });
    const requested = body.data.mode ?? (await getSetting<string>("voiceMode")) ?? "native";
    const mode = resolveMode(requested);
    if (typeof mode !== "string") {
      return reply.code(409).send({ error: { code: mode.error, message: mode.error } });
    }
    try {
      const call = await startOutgoing(agent, mode);
      return reply.send({ call: publicCall(call) });
    } catch (err) {
      return reply.code(409).send({ error: { code: "call_start_failed", message: err instanceof Error ? err.message : String(err) } });
    }
  });

  /** Owner asks an agent to call them back (bot-initiated incoming call).
   * Enforces per-agent permissions, quiet hours, DND and concurrency; the
   * ring reaches the phone over WS (VoIP push when configured). */
  app.post("/api/calls/request", async (req, reply) => {
    const body = z.object({ agentId: z.string().min(1), reason: z.string().max(200).optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const res = await requestAgentCall(body.data);
    if ("error" in res && res.error) {
      const status = res.error === "agent_not_found" ? 404 : res.error === "not_allowed" ? 403 : 409;
      return reply.code(status).send({ error: { code: res.error, message: res.error.replace(/_/g, " ") } });
    }
    if ("call" in res && res.call) {
      await audit(authOf(req).sub, "call.request", body.data.agentId, { reason: body.data.reason });
      return reply.send({ call: publicCall(res.call) });
    }
    return reply.code(409).send({ error: { code: "call_request_failed", message: "call request failed" } });
  });

  app.get("/api/calls", async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), agentId: z.string().optional() }).safeParse(req.query);
    await sweepMissedCalls();
    const rows = await callList(q.success ? q.data.limit : 50, q.success ? q.data.agentId : undefined);
    return rows.map(publicCall);
  });

  app.get("/api/calls/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const call = await callById(id);
    if (!call) return reply.code(404).send({ error: { code: "not_found", message: "call not found" } });
    const transcript = await transcriptFor(id);
    return { ...publicCall(call), transcript };
  });

  app.post("/api/calls/:id/answer", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const res = await answerEngine(id);
      return reply.send({ call: publicCall(res.call), session: "session" in res ? res.session : undefined, room: "room" in res ? res.room : undefined });
    } catch (err) {
      return reply.code(409).send({ error: { code: "answer_failed", message: err instanceof Error ? err.message : String(err) } });
    }
  });

  app.post("/api/calls/:id/decline", async (req, reply) => {
    const { id } = req.params as { id: string };
    const call = await hangupEngine(id, "declined", "declined");
    if (!call) return reply.code(404).send({ error: { code: "not_found", message: "call not found or already settled" } });
    return reply.send({ call: publicCall(call) });
  });

  app.post("/api/calls/:id/end", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { reason?: string };
    const call = await hangupEngine(id, body.reason ?? "hangup");
    if (!call) return reply.code(404).send({ error: { code: "not_found", message: "call not found or already settled" } });
    return reply.send({ call: publicCall(call) });
  });

  app.patch("/api/agents/:id/call-settings", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        allowed: z.boolean().optional(),
        quietHours: z.object({ start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/) }).nullable().optional(),
        maxDurationSec: z.number().int().min(60).max(4 * 3600).optional(),
        modes: z.array(z.enum(["native", "bridge", "livekit"])).optional(),
        retry: z.object({ maxAttempts: z.number().int().min(0).max(5).optional(), backoffMin: z.number().int().min(1).max(60).optional() }).nullish(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const saved = await saveCallSettings(id, {
      allowed: body.data.allowed,
      quiet_start: body.data.quietHours === undefined ? undefined : body.data.quietHours?.start ?? null,
      quiet_end: body.data.quietHours === undefined ? undefined : body.data.quietHours?.end ?? null,
      max_duration_sec: body.data.maxDurationSec,
      modes: body.data.modes,
      retry: body.data.retry ?? undefined,
    });
    await audit(authOf(req).sub, "call.settings", id, body.data);
    return reply.send({
      agentId: id,
      allowed: saved.allowed,
      quietHours: saved.quiet_start && saved.quiet_end ? { start: saved.quiet_start, end: saved.quiet_end } : null,
      maxDurationSec: saved.max_duration_sec,
      modes: saved.modes,
      retry: saved.retry,
      quietNow: withinQuietHours(saved),
    });
  });

  app.get("/api/agents/:id/call-settings", async (req, reply) => {
    const { id } = req.params as { id: string };
    const saved = await callSettingsFor(id);
    return reply.send({
      agentId: id,
      allowed: saved.allowed,
      quietHours: saved.quiet_start && saved.quiet_end ? { start: saved.quiet_start, end: saved.quiet_end } : null,
      maxDurationSec: saved.max_duration_sec,
      modes: saved.modes,
      retry: saved.retry,
      quietNow: withinQuietHours(saved),
    });
  });

  app.get("/api/voice/config", async () => {
    const mode = (await getSetting<string>("voiceMode")) ?? "native";
    return {
      mode,
      stt: { provider: "deepgram", configured: flags.deepgram },
      tts: { provider: (await getSetting<string>("ttsProvider")) ?? "elevenlabs", configured: flags.elevenlabs || flags.fish || flags.cartesia },
      livekit: { url: flags.livekit ? process.env.LIVEKIT_URL : null, configured: flags.livekit },
      native: { available: omb !== null },
    };
  });

  app.put("/api/voice/config", async (req, reply) => {
    const body = z.object({
      mode: z.enum(["native", "bridge", "livekit"]).optional(),
      ttsProvider: z.enum(["elevenlabs", "fish", "cartesia"]).optional(),
      sttProvider: z.enum(["deepgram"]).optional(),
      language: z.string().max(10).optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    if (body.data.mode !== undefined) await setSetting("voiceMode", body.data.mode);
    if (body.data.ttsProvider !== undefined) await setSetting("ttsProvider", body.data.ttsProvider);
    if (body.data.language !== undefined) await setSetting("voiceLanguage", body.data.language);
    await audit(authOf(req).sub, "voice.config", undefined, body.data);
    return reply.send({ ok: true });
  });

  app.post("/api/voice/tts/preview", async (req, reply) => {
    const body = z.object({ voiceId: z.string().max(120).optional(), text: z.string().min(1).max(2000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const provider = (await getSetting<string>("ttsProvider")) ?? "elevenlabs";
    const { ttsFor } = await import("../voice/tts.js");
    const tts = ttsFor(provider);
    if (!tts) return reply.code(409).send({ error: { code: "tts_not_configured", message: `no API key for ${provider}` } });
    try {
      const chunks: Buffer[] = [];
      for await (const c of tts.synthesize(body.data.text, { voiceId: body.data.voiceId })) chunks.push(c);
      const audio = Buffer.concat(chunks);
      return reply.header("content-type", "audio/pcm;rate=16000").send(audio.subarray(0, Math.min(audio.length, 512 * 1024)));
    } catch (err) {
      return reply.code(502).send({ error: { code: "tts_failed", message: err instanceof Error ? err.message : String(err) } });
    }
  });
}
