import { beforeAll, describe, expect, it } from "vitest";
import { api, ensureOwner, getTestEnv, ownerTokens, type TestEnv } from "./harness.js";

let env: TestEnv;
let token: string;

beforeAll(async () => {
  env = await getTestEnv();
  await ensureOwner(env);
  token = await ownerTokens(env);
});

describe("server administration", () => {
  it("reports status with real service health", async () => {
    const res = await api(env, "GET", "/api/server/status", token);
    expect(res.status).toBe(200);
    const body = res.json as {
      cpu: { percent: number; cores: number };
      memory: { percent: number };
      services: Array<{ name: string; status: string }>;
      api: { p50Ms: number };
    };
    expect(body.cpu.cores).toBeGreaterThan(0);
    expect(body.services.find((s) => s.name === "db")?.status).toBe("ok");
    expect(body.services.find((s) => s.name === "omb")?.status).toBe("ok");
  });

  it("serves metrics and logs rings", async () => {
    const metrics = await api(env, "GET", "/api/server/metrics?range=1h", token);
    expect(metrics.status).toBe(200);
    expect((metrics.json as { series: unknown[] }).series.length).toBeGreaterThan(0);
    const logs = await api(env, "GET", "/api/server/logs?lines=20", token);
    expect(logs.status).toBe(200);
    expect(Array.isArray((logs.json as { lines: unknown[] }).lines)).toBe(true);
  });

  it("saves and reads allowlisted settings only", async () => {
    const put = await api(env, "PUT", "/api/server/settings", token, { key: "serverName", value: "MAUS HQ" });
    expect(put.status).toBe(200);
    const bad = await api(env, "PUT", "/api/server/settings", token, { key: "DATABASE_URL", value: "postgres://evil" });
    expect(bad.status).toBe(400);
    const get = await api(env, "GET", "/api/server/settings", token);
    expect((get.json as { serverName?: string }).serverName).toBe("MAUS HQ");
  });

  it("env endpoint masks values (booleans only)", async () => {
    const res = await api(env, "GET", "/api/server/env", token);
    expect(res.status).toBe(200);
    const body = res.json as { set: Record<string, unknown> };
    for (const [k, v] of Object.entries(body.set)) {
      if (k !== "OPENMAUSBOT_BASE_URL" && k !== "LIVEKIT_URL" && k !== "APNS_ENVIRONMENT") {
        expect(typeof v === "boolean" || v === null).toBe(true);
      }
    }
  });

  it("health-check returns per-service results", async () => {
    const res = await api(env, "POST", "/api/server/health-check", token);
    expect(res.status).toBe(200);
    const body = res.json as { results: Array<{ name: string; ok: boolean }> };
    expect(body.results.length).toBeGreaterThanOrEqual(3);
    expect(body.results.find((r) => r.name === "omb")?.ok).toBe(true);
  });

  it("refuses to fake process restarts", async () => {
    const res = await api(env, "POST", "/api/server/restart/db", token, {});
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("not_supported");
    const voice = await api(env, "POST", "/api/server/restart/voice", token, {});
    expect(voice.status).toBe(200);
  });

  it("backup endpoint handles missing pg_dump honestly", async () => {
    const res = await api(env, "POST", "/api/server/backup", token, {});
    // Either a real dump file (if pg_dump exists) or a structured 503 — never a fake success.
    if (res.status === 200) {
      expect((res.json as { file: string }).file).toMatch(/\.sql\.gz$/);
      const list = await api(env, "GET", "/api/server/backups", token);
      expect((list.json as { backups: unknown[] }).backups.length).toBeGreaterThan(0);
    } else {
      expect(res.status).toBe(503);
      expect((res.json as { error: { code: string } }).error.code).toMatch(/backup_failed|pg_dump_missing/);
    }
  });

  it("restore refuses over the API (host script required)", async () => {
    const res = await api(env, "POST", "/api/server/backup/restore", token, { file: "maus-x.sql.gz", confirm: true });
    expect(res.status).toBe(501);
  });

  it("audit trail records actions", async () => {
    const res = await api(env, "GET", "/api/audit?limit=50", token);
    expect(res.status).toBe(200);
    const entries = (res.json as { entries: Array<{ action: string }> }).entries;
    expect(entries.some((e) => e.action.startsWith("auth.login"))).toBe(true);
    expect(entries.some((e) => e.action.startsWith("settings.update"))).toBe(true);
  });

  it("security overview aggregates devices and sessions", async () => {
    const res = await api(env, "GET", "/api/security/overview", token);
    expect(res.status).toBe(200);
    const body = res.json as { devices: unknown[]; activeSessions: number; failedLogins24h: number };
    expect(Array.isArray(body.devices)).toBe(true);
    expect(body.activeSessions).toBeGreaterThan(0);
    expect(body.failedLogins24h).toBeGreaterThanOrEqual(1); // wrong-password test
  });
});

describe("sweeper", () => {
  it("marks long-ringing calls as missed", async () => {
    const { config } = await import("../src/config.js");
    const prev = config.OPENMAUSBOT_WEBHOOK_SECRET;
    (config as { OPENMAUSBOT_WEBHOOK_SECRET?: string }).OPENMAUSBOT_WEBHOOK_SECRET = "test-internal-secret";
    const req = await fetch(`${env.baseUrl}/internal/agent-call-request`, {
      method: "POST",
      headers: { "x-maus-internal": "test-internal-secret", "content-type": "application/json" },
      body: JSON.stringify({ agentId: "bot_scout" }),
    });
    expect(req.status).toBe(201);
    const { callId } = (await req.json()) as { callId: string };
    (config as { OPENMAUSBOT_WEBHOOK_SECRET?: string }).OPENMAUSBOT_WEBHOOK_SECRET = prev;

    // force age the call
    const { query } = await import("../src/db.js");
    await query("UPDATE calls SET started_at=$1 WHERE id=$2", [Date.now() - 60_000, callId]);
    const { sweepMissedCalls } = await import("../src/voice/store.js");
    await sweepMissedCalls();
    const detail = await api(env, "GET", `/api/calls/${callId}`, token);
    expect((detail.json as { status: string }).status).toBe("missed");
  });
});
