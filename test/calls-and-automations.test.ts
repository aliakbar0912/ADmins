import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, ensureOwner, getTestEnv, ownerTokens, sleep, type TestEnv } from "./harness.js";
import { cronNext } from "../src/automations.js";
import { withinQuietHours } from "../src/voice/store.js";

let env: TestEnv;
let token: string;

beforeAll(async () => {
  env = await getTestEnv();
  await ensureOwner(env);
  token = await ownerTokens(env);
});

afterAll(async () => {});

describe("calls: native mode", () => {
  it("creates a call, answers it, gets a harness live session, ends it", async () => {
    const created = await api(env, "POST", "/api/calls", token, { agentId: "bot_scout", mode: "native" });
    expect(created.status).toBe(200);
    const call = (created.json as { call: { id: string; status: string; mode: string } }).call;
    expect(call.status).toBe("ringing");
    expect(call.mode).toBe("native");

    const answered = await api(env, "POST", `/api/calls/${call.id}/answer`, token);
    expect(answered.status).toBe(200);
    const body = answered.json as { call: { status: string }; session?: { sessionId?: string } };
    expect(body.call.status).toBe("active");
    expect(body.session?.sessionId).toContain("sess_");
    expect(env.mock.liveSessions).toBeGreaterThanOrEqual(1);

    const ended = await api(env, "POST", `/api/calls/${call.id}/end`, token, { reason: "hangup" });
    expect(ended.status).toBe(200);
    const endedCall = (ended.json as { call: { status: string; durationSec: number } }).call;
    expect(endedCall.status).toBe("ended");
    expect(endedCall.durationSec).toBeGreaterThanOrEqual(0);
  });

  it("declines an incoming agent call", async () => {
    const req = await api(env, "POST", "/internal/agent-call-request", undefined, { agentId: "bot_scout", reason: "task finished" });
    expect(req.status).toBe(401); // no internal secret configured → refused
  });

  it("agent call request works with the internal secret", async () => {
    const { config } = await import("../src/config.js");
    const prev = config.OPENMAUSBOT_WEBHOOK_SECRET;
    (config as { OPENMAUSBOT_WEBHOOK_SECRET?: string }).OPENMAUSBOT_WEBHOOK_SECRET = "test-internal-secret";
    try {
      const req = await fetch(`${env.baseUrl}/internal/agent-call-request`, {
        method: "POST",
        headers: { "x-maus-internal": "test-internal-secret", "content-type": "application/json" },
        body: JSON.stringify({ agentId: "bot_scout", reason: "task finished" }),
      });
      expect(req.status).toBe(201);
      const body = (await req.json()) as { callId: string; status: string };
      expect(body.status).toBe("ringing");
      // incoming call visible in history
      const list = await api(env, "GET", "/api/calls?limit=10", token);
      const calls = list.json as Array<{ id: string; direction: string; status: string }>;
      expect(calls.some((c) => c.id === body.callId && c.direction === "incoming")).toBe(true);
      // decline it
      const declined = await api(env, "POST", `/api/calls/${body.callId}/decline`, token);
      expect(declined.status).toBe(200);
    } finally {
      (config as { OPENMAUSBOT_WEBHOOK_SECRET?: string }).OPENMAUSBOT_WEBHOOK_SECRET = prev;
    }
  });

  it("enforces per-agent call settings (disabled agent)", async () => {
    const patch = await api(env, "PATCH", "/api/agents/bot_scout/call-settings", token, { allowed: false });
    expect(patch.status).toBe(200);
    const denied = await api(env, "POST", "/api/calls", token, { agentId: "bot_scout" });
    expect(denied.status).toBe(403);
    await api(env, "PATCH", "/api/agents/bot_scout/call-settings", token, { allowed: true });
  });

  it("owner can ask an agent to call back via /api/calls/request", async () => {
    const res = await api(env, "POST", "/api/calls/request", token, { agentId: "bot_scout", reason: "check-in" });
    expect(res.status).toBe(200);
    const body = res.json as { call: { id: string; direction: string; status: string; agentId: string } };
    expect(body.call.direction).toBe("incoming");
    expect(body.call.status).toBe("ringing");
    expect(body.call.agentId).toBe("bot_scout");
    // and the owner can decline the ringing bot call right after
    const declined = await api(env, "POST", `/api/calls/${body.call.id}/decline`, token);
    expect(declined.status).toBe(200);
  });

  it("call request fails for an unknown agent", async () => {
    const res = await api(env, "POST", "/api/calls/request", token, { agentId: "bot_ghost" });
    expect(res.status).toBe(404);
    expect((res.json as { error: { code: string } }).error.code).toBe("agent_not_found");
  });

  it("quiet hours block agent-initiated calls", async () => {
    const start = new Date();
    const hh = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    // a window from 1 minute ago to 1 minute ahead always covers "now"
    const from = new Date(start.getTime() - 60_000);
    const to = new Date(start.getTime() + 60_000);
    const patch = await api(env, "PATCH", "/api/agents/bot_ops/call-settings", token, { quietHours: { start: hh(from), end: hh(to) } });
    expect(patch.status).toBe(200);
    expect((patch.json as { quietNow: boolean }).quietNow).toBe(true);

    const { config } = await import("../src/config.js");
    const prev = config.OPENMAUSBOT_WEBHOOK_SECRET;
    (config as { OPENMAUSBOT_WEBHOOK_SECRET?: string }).OPENMAUSBOT_WEBHOOK_SECRET = "test-internal-secret";
    try {
      const req = await fetch(`${env.baseUrl}/internal/agent-call-request`, {
        method: "POST",
        headers: { "x-maus-internal": "test-internal-secret", "content-type": "application/json" },
        body: JSON.stringify({ agentId: "bot_ops", reason: "nightly check" }),
      });
      expect(req.status).toBe(423);
    } finally {
      (config as { OPENMAUSBOT_WEBHOOK_SECRET?: string }).OPENMAUSBOT_WEBHOOK_SECRET = prev;
      await api(env, "PATCH", "/api/agents/bot_ops/call-settings", token, { quietHours: null });
    }
  });

  it("livekit mode is refused when not configured", async () => {
    const res = await api(env, "POST", "/api/calls", token, { agentId: "bot_scout", mode: "livekit" });
    expect(res.status).toBe(409);
    expect((res.json as { error: { code: string } }).error.code).toBe("livekit_not_configured");
  });

  it("voice config reads and saves", async () => {
    const get = await api(env, "GET", "/api/voice/config", token);
    expect(get.status).toBe(200);
    const put = await api(env, "PUT", "/api/voice/config", token, { mode: "bridge", ttsProvider: "fish", language: "en" });
    expect(put.status).toBe(200);
    const get2 = await api(env, "GET", "/api/voice/config", token);
    expect((get2.json as { mode: string }).mode).toBe("bridge");
    expect((get2.json as { stt: { configured: boolean } }).stt.configured).toBe(false); // no deepgram key in tests
    await api(env, "PUT", "/api/voice/config", token, { mode: "native", ttsProvider: "elevenlabs" });
  });
});

describe("automations", () => {
  it("computes cron next-run correctly", () => {
    const from = new Date("2026-06-15T10:30:00"); // Monday
    const next = cronNext("45 10 * * *", from);
    expect(next).toBe(new Date("2026-06-15T10:45:00").getTime());
    const daily = cronNext("0 9 * * *", new Date("2026-06-15T10:30:00"));
    expect(daily).toBe(new Date("2026-06-16T09:00:00").getTime());
  });

  it("creates a webhook automation and runs it via secret URL", async () => {
    const created = await api(env, "POST", "/api/automations", token, {
      name: "Daily standup",
      trigger: { type: "webhook" },
      action: { type: "agent_message", agentId: "bot_scout", text: "Run the daily brief" },
    });
    expect(created.status).toBe(201);
    const row = created.json as { id: string; secret: string };
    expect(row.secret).toBeTruthy();

    const wrong = await fetch(`${env.baseUrl}/api/automations/${row.id}/webhook?secret=wrong`, { method: "POST" });
    expect(wrong.status).toBe(401);

    const run = await fetch(`${env.baseUrl}/api/automations/${row.id}/webhook?secret=${row.secret}`, { method: "POST" });
    expect(run.status).toBe(200);
    await sleep(50);
    expect(env.mock.received.some((r) => r.text === "Run the daily brief")).toBe(true);

    const runs = await api(env, "GET", `/api/automations/${row.id}/runs`, token);
    expect((runs.json as { runs: unknown[] }).runs.length).toBe(1);
  });

  it("creates a schedule automation with nextRunAt", async () => {
    const created = await api(env, "POST", "/api/automations", token, {
      name: "Every 30 min check",
      trigger: { type: "schedule", cron: "*/30 * * * *" },
      action: { type: "call_request", agentId: "bot_scout" },
    });
    expect(created.status).toBe(201);
    const row = created.json as { id: string; nextRunAt: number | null };
    expect(row.nextRunAt).not.toBeNull();
    const del = await api(env, "DELETE", `/api/automations/${row.id}`, token);
    expect(del.status).toBe(204);
  });
});

describe("quiet hours unit", () => {
  it("handles overnight windows", () => {
    const mk = (start: string, end: string) => ({
      agent_id: "x", allowed: true, quiet_start: start, quiet_end: end, max_duration_sec: 1800, modes: null, retry: null, updated_at: 0,
    });
    const at = (h: number, m: number) => {
      const d = new Date();
      d.setHours(h, m, 0, 0);
      return d;
    };
    expect(withinQuietHours(mk("22:00", "07:00"), at(23, 30))).toBe(true);
    expect(withinQuietHours(mk("22:00", "07:00"), at(12, 0))).toBe(false);
    expect(withinQuietHours(mk("13:00", "14:00"), at(13, 30))).toBe(true);
    expect(withinQuietHours(mk("13:00", "13:00"), at(13, 30))).toBe(false);
  });
});
