import type { FastifyInstance } from "fastify";
import { bus, type BusClient } from "../bus.js";
import { verifyAccessToken } from "../util/jwt.js";
import { one } from "../db.js";
import { log } from "../log.js";
import { attachBridge } from "../voice/engine.js";
import { getSetting } from "../auth.js";

/** MAUS WebSocket gateway: authenticated fan-out of harness frames, call
 * events, and bridge-mode audio in both directions. */
export default async function wsRoutes(app: FastifyInstance) {
  app.get("/ws", { websocket: true }, async (socket, req) => {
    let client: BusClient | null = null;
    let bridgeHandle: ReturnType<typeof attachBridge> | null = null;
    let alive = true;

    socket.on("close", () => {
      alive = false;
      if (client) bus.remove(client.id);
      if (bridgeHandle) void bridgeHandle.stop();
    });

    const send = (payload: unknown) => {
      if (alive && socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
    };

    socket.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "ping") {
        send({ type: "pong" });
        return;
      }
      if (msg.type === "hello") {
        void handshake(msg).catch(() => socket.close());
        return;
      }
      if (msg.type === "call.attach" && typeof msg.callId === "string") {
        void attachBridgeForCall(msg.callId);
        return;
      }
      if (msg.type === "call.audio" && bridgeHandle && typeof msg.callId === "string" && msg.callId === bridgeHandle.callId && typeof msg.audio === "string") {
        bridgeHandle.audio(msg.audio);
        return;
      }
      if (msg.type === "call.control" && bridgeHandle && typeof msg.callId === "string" && msg.callId === bridgeHandle.callId && typeof msg.event === "string") {
        bridgeHandle.control(msg.event);
        if (msg.event === "end") socket.close();
        return;
      }
    });

    async function attachBridgeForCall(callId: string) {
      const { one } = await import("../db.js");
      const call = await one<{ id: string; agent_id: string | null; status: string; mode: string }>(
        "SELECT id, agent_id, status, mode FROM calls WHERE id=$1",
        [callId]
      );
      if (!call || call.status !== "active" || call.mode !== "bridge" || !call.agent_id) {
        send({ type: "error", error: { code: "call_not_attachable", message: "call must be an active bridge call" } });
        return;
      }
      const agent = await one<{ thread_id: string }>("SELECT thread_id FROM agent_mirror WHERE id=$1", [call.agent_id]);
      if (!agent) {
        send({ type: "error", error: { code: "agent_not_found", message: "agent missing" } });
        return;
      }
      const ttsProvider = (await getSetting<string>("ttsProvider")) ?? "elevenlabs";
      const language = (await getSetting<string>("voiceLanguage")) ?? "en";
      bridgeHandle = attachBridge(
        callId,
        { agentId: call.agent_id, threadId: agent.thread_id, ttsProvider, language },
        (type, payload) => send(payload)
      );
      send({ type: "bridge.attached", callId });
    }

    async function handshake(msg: Record<string, unknown>) {
      const t = typeof msg.token === "string" && msg.token ? msg.token : (req.query as { token?: string }).token;
      if (!t) {
        socket.close(4401, "unauthorized");
        return;
      }
      const claims = await verifyAccessToken(t);
      if (!claims) {
        socket.close(4401, "unauthorized");
        return;
      }
      const sess = await one<{ revoked_at: number | null }>("SELECT revoked_at FROM sessions WHERE id=$1", [claims.sid]);
      if (!sess || sess.revoked_at) {
        socket.close(4401, "unauthorized");
        return;
      }
      const lastSeq = typeof msg.lastSeq === "number" ? msg.lastSeq : 0;
      client = { id: `${claims.device}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, publish: (payload) => send(payload) };
      bus.add(client);
      // replay missed frames
      for (const f of bus.replay(lastSeq)) send(f);
      send({ type: "hello", seq: bus.cursor(), server: { time: Date.now() } });
      log.debug({ device: claims.device }, "ws client connected");
    }
  });
}
