import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, ensureOwner, getTestEnv, ownerTokens, wsCollect, sleep, type TestEnv } from "./harness.js";

let env: TestEnv;
let token: string;

beforeAll(async () => {
  env = await getTestEnv();
  await ensureOwner(env);
  token = await ownerTokens(env);
});

afterAll(async () => {
  // shared env lives for the whole run; vitest tears the process down
});

describe("auth & devices", () => {
  it("bootstraps only once", async () => {
    const res = await api(env, "POST", "/api/auth/bootstrap", undefined, { password: "another password 123" });
    expect(res.status).toBe(409);
  });

  it("rejects wrong password", async () => {
    const res = await api(env, "POST", "/api/auth/login", undefined, { password: "wrong", deviceName: "x", platform: "web" });
    expect(res.status).toBe(401);
  });

  it("logs in and issues rotating refresh tokens", async () => {
    const login = await api(env, "POST", "/api/auth/login", undefined, { password: "correct horse battery", deviceName: "rotator", platform: "web" });
    expect(login.status).toBe(200);
    const body = login.json as { accessToken: string; refreshToken: string };
    const r1 = await api(env, "POST", "/api/auth/refresh", undefined, { refreshToken: body.refreshToken });
    expect(r1.status).toBe(200);
    const rotated = (r1.json as { refreshToken: string }).refreshToken;
    // replay of the rotated token must kill the family
    const r2 = await api(env, "POST", "/api/auth/refresh", undefined, { refreshToken: body.refreshToken });
    expect(r2.status).toBe(401);
    expect((r2.json as { error: { code: string } }).error.code).toBe("refresh_reuse");
    const r3 = await api(env, "POST", "/api/auth/refresh", undefined, { refreshToken: rotated });
    expect(r3.status).toBe(401);
  });

  it("pairs a device with a code and lists devices", async () => {
    const start = await api(env, "POST", "/api/devices/pair/start", token);
    expect(start.status).toBe(200);
    const code = (start.json as { code: string }).code;
    const claim = await api(env, "POST", "/api/devices/pair/claim", undefined, { code, deviceName: "iPhone", platform: "ios" });
    expect(claim.status).toBe(200);
    expect((claim.json as { device: { platform: string } }).device.platform).toBe("ios");
    const devices = await api(env, "GET", "/api/devices", token);
    expect(devices.status).toBe(200);
    const list = devices.json as Array<{ name: string }>;
    expect(list.some((d) => d.name === "iPhone")).toBe(true);
  });

  it("registers push tokens on a device", async () => {
    const res = await api(env, "POST", "/api/devices/me/push", token, {
      token: "a".repeat(64),
      voipToken: "b".repeat(64),
      environment: "sandbox",
      kinds: ["approval", "call"],
    });
    expect(res.status).toBe(204);
    const status = await api(env, "GET", "/api/push/status", token);
    expect(status.status).toBe(200);
    const body = status.json as { alert: { registered: boolean }; voip: { registered: boolean } };
    expect(body.alert.registered).toBe(true);
    expect(body.voip.registered).toBe(true);
  });

  it("requires auth on protected routes", async () => {
    const res = await api(env, "GET", "/api/agents");
    expect(res.status).toBe(401);
  });
});

describe("realtime gateway", () => {
  it("accepts a websocket with token and replays frames", async () => {
    const frame = await wsCollect(env, token, (f) => f.type === "hello");
    expect(frame.type).toBe("hello");
    expect(typeof frame.seq).toBe("number");
  });

  it("rejects a websocket without a token", async () => {
    const { WebSocket } = await import("ws");
    const addr = new URL(env.baseUrl);
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
    const code = await new Promise<number>((resolve) => {
      ws.on("close", (c) => resolve(c));
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello" })));
    }).catch(() => 0);
    expect([4401, 1008, 1006]).toContain(code || 1006);
    ws.terminate();
  });
});

describe("agents mirror & conversations", () => {
  it("mirrors the harness fleet", async () => {
    const res = await api(env, "GET", "/api/agents?includeTasks=1", token);
    expect(res.status).toBe(200);
    const agents = res.json as Array<{ id: string; name: string; model: { model: string }; tasks?: unknown[] }>;
    expect(agents.map((a) => a.name).sort()).toEqual(["Ops", "Scout"]);
    const scout = agents.find((a) => a.name === "Scout")!;
    expect(scout.model.model).toBe("claude-sonnet-4");
    expect(Array.isArray(scout.tasks)).toBe(true);
  });

  it("shows real overview numbers (no fake data)", async () => {
    const res = await api(env, "GET", "/api/overview", token);
    expect(res.status).toBe(200);
    const body = res.json as { agents: { total: number; online: number }; server: { omb: { connected: boolean } } };
    expect(body.agents.total).toBe(2);
    expect(body.server.omb.connected).toBe(true);
  });

  it("sends a message and streams the reply over websocket", async () => {
    const collector = wsCollect(env, token, (f) => {
      const payload = f.payload as { type?: string; frame?: { kind?: string; threadId?: string; message?: { text?: string } } } | undefined;
      return payload?.type === "omb" && payload.frame?.kind === "message" && payload.frame.threadId === "th_scout" &&
        Boolean(payload.frame.message?.text?.includes("hello scout"));
    });
    const res = await api(env, "POST", "/api/conversations/th_scout/messages", token, { text: "hello scout", sendId: "send-1" });
    expect(res.status).toBe(200);
    const frame = await collector;
    const message = ((frame.payload as { frame: { message: { text: string; turnTerminal: boolean } } }).frame).message;
    expect(message.turnTerminal).toBe(true);
    expect(message.text).toContain("hello scout");
    expect(env.mock.received.some((r) => r.text === "hello scout" && r.botId === "bot_scout")).toBe(true);
  });

  it("deduplicates duplicate sendId", async () => {
    const res = await api(env, "POST", "/api/conversations/th_scout/messages", token, { text: "again", sendId: "send-1" });
    expect(res.status).toBe(409);
  });

  it("interrupts a busy agent through the harness", async () => {
    const res = await api(env, "POST", "/api/agents/bot_ops/interrupt", token);
    expect(res.status).toBe(204);
    expect(env.mock.interrupts).toContain("bot_ops");
  });

  it("lists paged transcript", async () => {
    const res = await api(env, "GET", "/api/conversations/th_scout/messages?limit=1", token);
    expect(res.status).toBe(200);
    const body = res.json as { messages: Array<{ id: string }>; hasMore: boolean };
    expect(body.messages.length).toBe(1);
    expect(body.hasMore).toBe(false);
  });

  it("patches agent model through the harness", async () => {
    const res = await api(env, "PATCH", "/api/agents/bot_scout", token, { model: { instanceId: "claude", model: "claude-opus-4" } });
    expect(res.status).toBe(200);
    expect(env.mock.modelPatches[0]?.patch).toEqual({ instanceId: "claude", model: "claude-opus-4" });
  });

  it("forwards search", async () => {
    const res = await api(env, "GET", "/api/search?q=welcome", token);
    expect(res.status).toBe(200);
    expect((res.json as { hits: unknown[] }).hits.length).toBeGreaterThan(0);
  });
});

describe("approvals", () => {
  it("creates a notification for an approval card and answers it", async () => {
    env.mock.simulateCard("bot_scout", {
      title: "Run shell command",
      subtitle: "ls -la",
      options: ["Allow", "Deny"],
      requestType: "permission",
      requestId: "req_1",
    });
    await sleep(300);
    const notes = await api(env, "GET", "/api/notifications?limit=10", token);
    const body = notes.json as Array<{ kind: string; title: string }>;
    expect(body.some((n) => n.kind === "approval")).toBe(true);
  });

  it("answers a card on the right thread", async () => {
    const res = await api(env, "POST", "/api/conversations/th_scout/cards/m_card_1", token, { option: "Allow" });
    expect(res.status).toBe(204);
    expect(env.mock.cardAnswers[0]?.option).toBe("Allow");
  });
});
