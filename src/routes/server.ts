import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { spawn } from "node:child_process";
import { readdirSync, statSync, unlinkSync, existsSync, mkdirSync, createWriteStream, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireAuth, authOf, getSetting, setSetting } from "../auth.js";
import { audit, auditList } from "../audit.js";
import { dbHealthy } from "../db.js";
import { config, flags } from "../config.js";
import { currentStatus, diskUsage, metricSeries, apiStats, startMetrics } from "../metrics.js";
import { log, logRing } from "../log.js";
import { omb } from "../omb/client.js";
import { ombSse } from "../omb/sse.js";
import { deviceList } from "../auth.js";
import { query, one } from "../db.js";
import { activeBridgeCount } from "../voice/engine.js";
import { livekitConfigured } from "../voice/livekit.js";

const BACKUP_DIR = process.env.MAUS_BACKUP_DIR ?? "/var/lib/maus-ai/backups";

function ensureBackupDir(): string | null {
  const candidates = [BACKUP_DIR, `${process.env.TMPDIR ?? "/tmp"}/maus-backups`];
  for (const dir of candidates) {
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      // probe writability
      const probe = join(dir, ".probe");
      writeFileSync(probe, "x");
      unlinkSync(probe);
      return dir;
    } catch {
      /* try next */
    }
  }
  return null;
}

export default async function serverRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/api/server/status", async () => {
    const dbOk = await dbHealthy();
    const ombHealth = await omb.health();
    const disk = await diskUsage();
    const core = currentStatus();
    return {
      ...core,
      disk,
      version: app.version,
      publicUrl: config.PUBLIC_URL ?? null,
      services: [
        { name: "db", status: dbOk ? "ok" : "down", detail: dbOk ? undefined : "postgres unreachable" },
        { name: "omb", status: ombHealth.ok ? (ombSse.connected ? "ok" : "degraded") : "down", detail: ombHealth.ok ? `event stream ${ombSse.connected ? "live" : "reconnecting"}` : ombHealth.error },
        { name: "livekit", status: livekitConfigured() ? "ok" : "degraded", detail: livekitConfigured() ? config.LIVEKIT_URL : "not configured (native/bridge modes only)" },
        { name: "apns", status: flags.apns ? "ok" : "degraded", detail: flags.apns ? "token auth ready" : "no APNs key configured" },
        { name: "voice-bridge", status: activeBridgeCount() > 0 ? "ok" : "ok", detail: `${activeBridgeCount()} active bridge session(s)` },
      ],
      api: apiStats(),
    };
  });

  app.get("/api/server/metrics", async (req) => {
    const rangeMs = Math.min(3 * 3600 * 1000, Number((req.query as { range?: string }).range === "1h" ? 3600_000 : 3600_000));
    return { series: metricSeries(rangeMs), api: apiStats() };
  });

  app.get("/api/server/logs", async (req) => {
    const q = z.object({ lines: z.coerce.number().int().min(1).max(1000).default(200), level: z.string().optional() }).safeParse(req.query);
    const n = q.success ? q.data.lines : 200;
    let lines = logRing.latest(n);
    if (q.success && q.data.level) lines = lines.filter((l) => l.level === q.data.level);
    return { lines };
  });

  app.get("/api/server/env", async () => {
    return {
      set: {
        OPENMAUSBOT_BASE_URL: config.OPENMAUSBOT_BASE_URL,
        OPENMAUSBOT_TOKEN: flags.ombToken,
        LIVEKIT_URL: config.LIVEKIT_URL ?? null,
        DEEPGRAM_API_KEY: flags.deepgram,
        ELEVENLABS_API_KEY: flags.elevenlabs,
        FISH_API_KEY: flags.fish,
        CARTESIA_API_KEY: flags.cartesia,
        APNS: flags.apns,
        APNS_ENVIRONMENT: config.APNS_ENVIRONMENT,
        REDIS_URL: Boolean(config.REDIS_URL),
      },
    };
  });

  app.put("/api/server/settings", async (req, reply) => {
    const body = z.object({
      key: z.enum(["serverName", "quietHours", "dnd", "callDefaults", "logLevel"]),
      value: z.unknown(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid key" } });
    await setSetting(body.data.key, body.data.value);
    await audit(authOf(req).sub, "settings.update", body.data.key, typeof body.data.value);
    return { ok: true };
  });

  app.get("/api/server/settings", async () => {
    const keys = ["serverName", "quietHours", "dnd", "callDefaults", "voiceMode", "ttsProvider", "voiceLanguage"];
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = await getSetting(k);
    return out;
  });

  app.post("/api/server/health-check", async () => {
    const started = Date.now();
    const results: Array<{ name: string; ok: boolean; latencyMs?: number; detail?: string }> = [];
    const dbStart = Date.now();
    results.push({ name: "db", ok: await dbHealthy(), latencyMs: Date.now() - dbStart });
    const ombRes = await omb.health();
    results.push({ name: "omb", ok: ombRes.ok, latencyMs: ombRes.latencyMs, detail: ombRes.error });
    results.push({ name: "events", ok: ombSse.connected, detail: ombSse.connected ? `last event ${Date.now() - (ombSse.lastEventAt ?? Date.now())}ms ago` : "stream down" });
    return { results, totalMs: Date.now() - started };
  });

  app.post("/api/server/restart/:service", async (req, reply) => {
    const { service } = req.params as { service: string };
    if (service !== "voice") {
      // Process restarts are owned by Docker/systemd restart policies — documented, never faked.
      return reply.code(400).send({
        error: { code: "not_supported", message: "only the in-process voice bridge restarts here; restart the container/systemd unit for everything else" },
      });
    }
    const { detachAllBridges } = await import("../voice/engine.js");
    detachAllBridges();
    await audit(authOf(req).sub, "server.restart_voice");
    return { ok: true };
  });

  app.post("/api/server/backup", async (req, reply) => {
    await audit(authOf(req).sub, "server.backup.start");
    const dir = ensureBackupDir();
    if (!dir) {
      return reply.code(503).send({ error: { code: "backup_failed", message: "no writable backup directory (set MAUS_BACKUP_DIR)" } });
    }
    const file = join(dir, `maus-${new Date().toISOString().replace(/[:.]/g, "-")}.sql.gz`);
    const url = new URL(process.env.DATABASE_URL ?? config.DATABASE_URL);
    return new Promise<void>((resolve) => {
      const dump = spawn("pg_dump", [
        "--no-owner", "--no-privileges",
        "-h", url.hostname,
        "-p", url.port || "5432",
        "-U", decodeURIComponent(url.username),
        "-d", url.pathname.replace(/^\//, ""),
      ], { env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password ?? "") } });
      const gzip = spawn("gzip", []);
      const out = createWriteStream(file);
      let stderr = "";
      let finished = false;
      const fail = (msg: string) => {
        if (finished) return resolve();
        finished = true;
        unlinkSyncSafe(file);
        reply.code(503).send({ error: { code: "backup_failed", message: msg.slice(0, 300) } });
        resolve();
      };
      const succeed = () => {
        if (finished) return resolve();
        finished = true;
        void audit(authOf(req).sub, "server.backup.done", file);
        reply.send({ file: file.split("/").pop(), ok: true });
        resolve();
      };
      dump.stdout.pipe(gzip.stdin);
      gzip.stdout.pipe(out);
      dump.stderr.on("data", (d) => (stderr += d));
      dump.on("error", (e) => fail(`pg_dump unavailable: ${e.message}`));
      dump.on("close", (code) => {
        if (code !== 0) stderr += ` pg_dump exit ${code}`;
      });
      gzip.on("error", () => fail("gzip unavailable"));
      out.on("error", (e) => fail(`backup write failed: ${e.message}`));
      gzip.on("close", () => (stderr ? fail(stderr) : succeed()));
    });
  });

  app.get("/api/server/backups", async () => {
    const dir = ensureBackupDir();
    if (!dir) return { backups: [] };
    return {
      backups: readdirSync(dir)
        .filter((f) => f.endsWith(".sql.gz"))
        .map((f) => {
          const st = statSync(join(dir, f));
          return { file: f, sizeBytes: st.size, createdAt: st.mtimeMs };
        })
        .sort((a, b) => b.createdAt - a.createdAt),
    };
  });

  app.post("/api/server/backup/restore", async (req, reply) => {
    const body = z.object({ file: z.string().regex(/^[\w.-]+\.sql\.gz$/), confirm: z.boolean() }).safeParse(req.body);
    if (!body.success || body.data.confirm !== true) {
      return reply.code(400).send({ error: { code: "confirm_required", message: "pass { file, confirm: true }" } });
    }
    await audit(authOf(req).sub, "server.restore", body.data.file);
    return reply.code(501).send({
      error: {
        code: "use_restore_script",
        message: "restore runs from the host with the VPS database stopped: use deploy/restore.sh — this prevents a web request from destroying the live database",
      },
    });
  });

  app.delete("/api/server/backups/:file", async (req, reply) => {
    const { file } = req.params as { file: string };
    if (!/^[\w.-]+\.sql\.gz$/.test(file)) return reply.code(400).send({ error: { code: "bad_request", message: "bad filename" } });
    const dir = ensureBackupDir();
    if (dir) unlinkSyncSafe(join(dir, file));
    await audit(authOf(req).sub, "server.backup.delete", file);
    return reply.code(204).send();
  });

  app.get("/api/audit", async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), action: z.string().optional(), actor: z.string().optional() }).safeParse(req.query);
    const rows = await auditList(q.success ? q.data : { limit: 100 });
    return { entries: rows };
  });

  app.get("/api/security/overview", async () => {
    const devices = (await deviceList()).filter((d) => !d.revoked_at);
    const sessions = await query<{ count: string }>("SELECT count(*) FROM sessions WHERE revoked_at IS NULL AND expires_at > $1", [Date.now()]);
    const failed = await query<{ count: string }>("SELECT count(*) FROM audit_logs WHERE action='auth.login_failed' AND ts > $1", [Date.now() - 24 * 3600 * 1000]);
    const lastAudit = await auditList({ limit: 10 });
    return {
      devices: devices.map((d) => ({ id: d.id, name: d.name, platform: d.platform, lastSeenAt: d.last_seen_at })),
      activeSessions: Number(sessions.rows[0]?.count ?? 0),
      failedLogins24h: Number(failed.rows[0]?.count ?? 0),
      lastAudit,
      rateLimits: [
        { key: "login", windowSec: 60, max: 10 },
        { key: "pairing", windowSec: 3600, max: 20 },
        { key: "bootstrap", windowSec: 60, max: 5 },
      ],
    };
  });
}

// helpers
function unlinkSyncSafe(p: string) {
  try {
    unlinkSync(p);
  } catch { /* nothing to clean */ }
}
