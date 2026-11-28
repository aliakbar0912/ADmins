import http from "node:http";
import type { AddressInfo } from "node:net";

/** A faithful mock of the OpenMausBot harness covering the verified surface
 * MAUS AI uses (see docs/OPENMAUSBOT-INTEGRATION.md). Frames follow
 * packages/phone-protocol/src/wire.ts shapes. */

export interface MockBot {
  id: string;
  name: string;
  title: string;
  description: string;
  threadId: string;
  model: string;
  activity: string;
  busy: boolean;
}

export class MockOmb {
  private server: http.Server;
  private sseClients: http.ServerResponse[] = [];
  private seq = 0;
  readonly bots: MockBot[];
  /** messages the harness "received" from MAUS (botId → texts) */
  readonly received: Array<{ botId: string; text: string; sendId?: string }> = [];
  readonly cardAnswers: Array<{ botId: string; messageId: string; option: string }> = [];
  readonly interrupts: string[] = [];
  readonly profilePatches: Array<{ botId: string; patch: Record<string, unknown> }> = [];
  readonly modelPatches: Array<{ botId: string; patch: Record<string, unknown> }> = [];
  liveSessions = 0;
  liveSessionsEnded = 0;
  /** when set, /api/health fails (simulates harness down) */
  down = false;

  constructor(bots?: Partial<MockBot>[]) {
    this.bots = (bots ?? [
      { id: "bot_scout", name: "Scout", title: "Research scout", description: "Finds things", threadId: "th_scout", model: "claude-sonnet-4", activity: "idle", busy: false },
      { id: "bot_ops", name: "Ops", title: "Ops bot", description: "Runs operations", threadId: "th_ops", model: "codex-mini", activity: "working", busy: true },
    ]).map((b) => ({
      id: "bot_x", name: "Bot", title: "", description: "", threadId: "th_x", model: "claude-sonnet-4", activity: "idle", busy: false, ...b,
    })) as MockBot[];

    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): Promise<void> {
    for (const c of this.sseClients) {
      try {
        c.end();
      } catch { /* ignore */ }
    }
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** push a wire frame onto every open event stream */
  pushFrame(frame: Record<string, unknown>): void {
    this.seq += 1;
    const payload = { seq: this.seq, ...frame };
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) res.write(data);
  }

  /** Simulate a user message turn: streaming patches, then a settled message. */
  simulateTurn(botId: string, replyText: string): void {
    const bot = this.bots.find((b) => b.id === botId)!;
    const msgId = `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const threadId = bot.threadId;
    const base = { id: msgId, role: "bot", kind: "text", threadId, turnId: `t_${msgId}`, at: Date.now() };
    let acc = "";
    const words = replyText.split(" ");
    const step = () => {
      if (acc.split(" ").length >= words.length) {
        this.pushFrame({ kind: "message", threadId, message: { ...base, text: replyText, turnTerminal: true } });
        return;
      }
      acc += (acc ? " " : "") + words[acc.split(" ").length];
      this.pushFrame({ kind: "message.patch", threadId, message: { ...base, text: acc } });
      setTimeout(step, 10);
    };
    setTimeout(step, 10);
  }

  simulateCard(botId: string, card: Record<string, unknown>): void {
    const bot = this.bots.find((b) => b.id === botId)!;
    this.pushFrame({
      kind: "message",
      threadId: bot.threadId,
      message: { id: `m_card_${Date.now()}`, role: "bot", kind: "options", at: Date.now(), card },
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = (req.url ?? "").split("?")[0];
    const method = req.method ?? "GET";
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const readBody = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      try {
        return JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    if (this.down) return json(503, { error: "harness down" });

    // SSE events
    if (method === "GET" && url === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ kind: "hello", cursor: "main:0", resumed: false })}\n\n`);
      this.sseClients.push(res);
      req.on("close", () => {
        this.sseClients = this.sseClients.filter((c) => c !== res);
      });
      return;
    }

    if (method === "GET" && url === "/api/health") return json(200, { ok: true });
    if (method === "GET" && url === "/api/config") return json(200, { tts: { configured: true }, composio: { configured: false } });
    if (method === "GET" && url === "/api/instances") {
      return json(200, {
        instances: [
          { instanceId: "claude", name: "Claude", engine: "claude", models: [{ id: "claude-sonnet-4", label: "Sonnet 4" }, { id: "claude-opus-4", label: "Opus 4" }] },
          { instanceId: "codex", name: "Codex", engine: "codex", models: [{ id: "codex-mini", label: "Codex Mini" }] },
        ],
      });
    }
    if (method === "GET" && url === "/api/bots") {
      return json(200, {
        bots: this.bots.map((b) => ({
          id: b.id,
          threadId: b.threadId,
          mainThreadId: b.threadId,
          name: b.name,
          title: b.title,
          description: b.description,
          notifications: true,
          avatarUrl: null,
          color: "green",
          unread: false,
          activity: b.activity,
          busy: b.busy,
          modelSelection: { instanceId: b.model.startsWith("codex") ? "codex" : "claude", model: b.model },
          createdAt: Date.now() - 86400000,
          tasks: [{ threadId: b.threadId, title: `${b.name} chat`, createdAt: Date.now() - 3600_000, updatedAt: Date.now() - 60_000, unread: false }],
        })),
      });
    }

    let m: RegExpMatchArray | null;
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/messages$/)) && method === "POST") {
      const body = await readBody();
      this.received.push({ botId: m[1]!, text: String(body.text ?? ""), sendId: body.sendId as string | undefined });
      setTimeout(() => this.simulateTurn(m![1]!, `Roger. You said: ${String(body.text ?? "").slice(0, 60)}`), 20);
      return json(200, { ok: true });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/cards\/([\w-]+)$/)) && method === "PATCH") {
      const body = await readBody();
      this.cardAnswers.push({ botId: m[1]!, messageId: m[2]!, option: String(body.option ?? "") });
      return json(200, { ok: true });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/interrupt$/)) && method === "POST") {
      this.interrupts.push(m[1]!);
      return json(200, { ok: true });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/read$/)) && method === "POST") return json(200, { ok: true });
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/profile$/)) && method === "PATCH") {
      this.profilePatches.push({ botId: m[1]!, patch: await readBody() });
      return json(200, { ok: true });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/model$/)) && method === "PATCH") {
      this.modelPatches.push({ botId: m[1]!, patch: await readBody() });
      return json(200, { ok: true });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/activity$/)) && method === "GET") {
      return json(200, { activity: [{ id: "a1", kind: "task", text: "Researched launch plan", at: Date.now() - 600_000 }] });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/overview$/)) && method === "GET") {
      return json(200, { bot: { id: m[1] }, usage: { turns: 12, costUsd: 0.42 } });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/skills$/)) && method === "GET") {
      return json(200, { skills: [{ name: "web-research", description: "Searches the web", enabled: true }] });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)\/mcp-servers$/)) && method === "GET") {
      return json(200, { servers: [{ name: "filesystem", enabled: true, on: true }] });
    }
    if ((m = url.match(/^\/api\/bots\/([\w-]+)$/)) && method === "DELETE") {
      this.bots = this.bots.filter((b) => b.id !== m![1]);
      return json(200, { ok: true });
    }
    if ((m = url.match(/^\/api\/threads\/([\w-]+)\/messages$/)) && method === "GET") {
      const q = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const limit = Number(q.get("limit") ?? 50);
      return json(200, {
        messages: [
          { id: `m_seed_2_${m[1]}`, role: "bot", kind: "text", text: "Welcome back. What do you need?", at: Date.now() - 120_000, turnTerminal: true },
          { id: `m_seed_1_${m[1]}`, role: "user", kind: "text", text: "Hello!", at: Date.now() - 180_000 },
        ].slice(0, limit),
        hasMore: false,
      });
    }
    if ((m = url.match(/^\/api\/threads\/([\w-]+)\/respond$/)) && method === "POST") return json(200, { ok: true });
    if (url === "/api/search" && method === "GET") {
      return json(200, { hits: [{ threadId: "th_scout", messageId: "m_seed_2_th_scout", text: "Welcome back. What do you need?", at: Date.now() - 120_000 }] });
    }
    if (url === "/api/live/session" && method === "POST") {
      this.liveSessions += 1;
      return json(200, { sessionId: `sess_${this.liveSessions}`, url: "wss://realtime.mock/openai", model: "gpt-realtime", voice: "alloy" });
    }
    if (url === "/api/live/call" && method === "GET") return json(200, { call: null });
    if (url === "/api/live/call/end" && method === "POST") {
      this.liveSessionsEnded += 1;
      return json(200, { ok: true });
    }
    if (url === "/api/tts/voices" && method === "GET") {
      return json(200, { voices: [{ id: "voice_rachel", name: "Rachel", provider: "elevenlabs" }] });
    }
    return json(404, { error: `no route: ${method} ${url}` });
  }
}
