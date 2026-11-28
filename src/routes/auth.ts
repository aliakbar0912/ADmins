import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  bootstrap, login, rotateRefresh, revokeRefresh, requireAuth, authOf, startPairing,
  claimPairing, bumpPairingAttempts, deviceList, deviceById, revokeDeviceSessions, serverName,
} from "../auth.js";
import { audit, auditList } from "../audit.js";
import { query } from "../db.js";
import { flags, config } from "../config.js";
import { ombSse } from "../omb/sse.js";

const bodyBootstrap = z.object({ password: z.string().min(8), serverName: z.string().max(60).optional() });
const bodyLogin = z.object({ password: z.string(), deviceName: z.string().max(60).default("Device"), platform: z.enum(["ios", "web"]).default("web") });
const bodyRefresh = z.object({ refreshToken: z.string().min(10) });
const bodyPairClaim = z.object({ code: z.string().length(6), deviceName: z.string().max(60).default("Paired device"), platform: z.enum(["ios", "web"]).default("ios") });
const bodyPush = z.object({
  token: z.string().min(10).max(400),
  platform: z.enum(["ios"]).default("ios"),
  environment: z.enum(["sandbox", "production"]).default("production"),
  voipToken: z.string().min(10).max(400).optional(),
  kinds: z.array(z.enum(["approval", "question", "done", "call"])).default(["approval", "question", "done", "call"]),
});

export default async function authRoutes(app: FastifyInstance) {
  app.post("/api/auth/bootstrap", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const parsed = bodyBootstrap.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "bad_request", message: parsed.error.issues[0]?.message } });
    const res = await bootstrap(parsed.data.password, parsed.data.serverName);
    if ("error" in res) {
      const map = { owner_exists: 409, weak_password: 400 } as const;
      return reply.code(map[res.error as keyof typeof map]).send({ error: { code: res.error, message: res.error } });
    }
    return reply.send({ ok: true });
  });

  app.post("/api/auth/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const parsed = bodyLogin.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const res = await login(parsed.data.password, parsed.data.deviceName, parsed.data.platform);
    if ("error" in res) return reply.code(401).send({ error: { code: "invalid_credentials", message: "wrong password" } });
    return reply.send({
      accessToken: res.pair.accessToken,
      refreshToken: res.pair.refreshToken,
      expiresIn: res.pair.expiresIn,
      device: res.device,
      server: { name: await serverName(), version: app.version },
    });
  });

  app.post("/api/auth/refresh", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const parsed = bodyRefresh.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const res = await rotateRefresh(parsed.data.refreshToken);
    if ("error" in res) {
      const code = res.error === "reuse" ? "refresh_reuse" : "invalid_refresh";
      return reply.code(401).send({ error: { code, message: code } });
    }
    return reply.send({ accessToken: res.pair.accessToken, refreshToken: res.pair.refreshToken, expiresIn: res.pair.expiresIn });
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const parsed = bodyRefresh.safeParse(req.body);
    if (parsed.success) await revokeRefresh(parsed.data.refreshToken);
    return reply.code(204).send();
  });

  app.get("/api/auth/session", { preHandler: [requireAuth] }, async (req) => {
    const a = authOf(req);
    const device = await deviceById(a.device);
    const health = await ombSse.connected ? { connected: true, url: config.OPENMAUSBOT_BASE_URL } : { connected: false, url: config.OPENMAUSBOT_BASE_URL };
    return {
      user: { id: a.sub, role: a.role },
      device: device ? { id: device.id, name: device.name, platform: device.platform, pairingTag: device.pairing_tag } : null,
      server: { name: await serverName(), version: app.version, publicUrl: config.PUBLIC_URL ?? null, omb: health },
    };
  });

  app.post("/api/devices/pair/start", { preHandler: [requireAuth], config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async () => {
    return startPairing();
  });

  app.post("/api/devices/pair/claim", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (req, reply) => {
    const parsed = bodyPairClaim.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const res = await claimPairing(parsed.data.code, parsed.data.deviceName, parsed.data.platform);
    if ("error" in res) {
      if (res.error === "invalid_code") await bumpPairingAttempts(parsed.data.code);
      const map = { invalid_code: 401, expired: 401, too_many_attempts: 429, not_bootstrapped: 409 } as const;
      return reply.code(map[res.error as keyof typeof map]).send({ error: { code: res.error, message: res.error } });
    }
    return reply.send({
      accessToken: res.pair.accessToken,
      refreshToken: res.pair.refreshToken,
      expiresIn: res.pair.expiresIn,
      device: res.device,
      server: { name: await serverName(), version: app.version },
    });
  });

  app.get("/api/devices", { preHandler: [requireAuth] }, async () => {
    const rows = await deviceList();
    return rows
      .filter((d) => !d.revoked_at)
      .map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        pairingTag: d.pairing_tag,
        lastSeenAt: d.last_seen_at,
        createdAt: d.created_at,
        push: { registered: Boolean(d.push_alert_token || d.push_voip_token), kinds: d.push_kinds ?? [] },
      }));
  });

  app.delete("/api/devices/:id", { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await revokeDeviceSessions(id);
    await audit(authOf(req).sub, "device.revoke", id);
    return reply.code(204).send();
  });

  app.post("/api/devices/me/push", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = bodyPush.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const a = authOf(req);
    await query(
      `UPDATE devices SET push_alert_token=$2, push_voip_token=$3, push_env=$4, push_kinds=$5 WHERE id=$1`,
      [a.device, parsed.data.token, parsed.data.voipToken ?? null, parsed.data.environment, JSON.stringify(parsed.data.kinds)]
    );
    await audit(a.sub, "push.register", a.device, { env: parsed.data.environment, kinds: parsed.data.kinds.length });
    return reply.code(204).send();
  });

  app.get("/api/push/status", { preHandler: [requireAuth] }, async (req) => {
    const a = authOf(req);
    const d = await deviceById(a.device);
    return {
      alert: { registered: Boolean(d?.push_alert_token) },
      voip: { registered: Boolean(d?.push_voip_token) },
      apns: { configured: flags.apns },
    };
  });
}
