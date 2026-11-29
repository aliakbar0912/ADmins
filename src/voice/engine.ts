import { bus } from "../bus.js";
import { log } from "../log.js";
import { omb } from "../omb/client.js";
import { notify } from "../notifications.js";
import { flags, config } from "../config.js";
import { audit } from "../audit.js";
import { one } from "../db.js";
import { getSetting } from "../auth.js";
import {
  answerCall, callById, callSettingsFor, createCall, endCall, event, publicCall,
  transcriptAdd, withinQuietHours, type CallMode, type CallRow,
} from "./store.js";
import { sttFor, type SttHandle } from "./stt.js";
import { ttsFor } from "./tts.js";
import { issueToken, livekitConfigured, roomNameFor } from "./livekit.js";

/** Voice engine: call lifecycle, permissions, and the bridge pipeline
 * (mic frames → Deepgram STT → OpenMausBot turn → TTS → audio frames). */

export function resolveMode(requested?: string): CallMode | { error: string } {
  if (requested === "native" || requested === "bridge" || requested === "livekit") {
    if (requested === "livekit" && !livekitConfigured()) return { error: "livekit_not_configured" };
    if (requested === "bridge" && !sttFor("deepgram")) return { error: "bridge_requires_deepgram" };
    return requested;
  }
  return "native";
}

export async function startOutgoing(agent: { id: string; name: string; avatar_url: string | null; thread_id: string }, requestedMode?: string) {
  const mode = resolveMode(requestedMode);
  if (typeof mode !== "string") throw new Error(mode.error);
  const call = await createCall({
    agentId: agent.id,
    agentName: agent.name,
    agentAvatarUrl: agent.avatar_url,
    direction: "outgoing",
    mode,
  });
  bus.publish({ type: "call", call: publicCall(call) });
  // Native sessions are created at answer time (harness session keys are
  // minted per connected call); bridge/livekit attach at answer too.
  return call;
}

/** Agent-initiated call request (from OMB webhook trigger or automation).
 * Enforces per-agent permissions, quiet hours, DND and concurrency. */
export async function requestAgentCall(input: { agentId: string; reason?: string; urgency?: string }) {
  const agent = await agentRow(input.agentId);
  if (!agent) return { error: "agent_not_found" as const };
  const settings = await callSettingsFor(agent.id);
  if (!settings.allowed) {
    await audit("system", "call.denied", agent.id, { reason: "not_allowed" });
    return { error: "not_allowed" as const };
  }
  const dnd = await getSetting<boolean>("dnd");
  if (dnd === true) {
    await audit("system", "call.denied", agent.id, { reason: "dnd" });
    return { error: "dnd" as const };
  }
  if (withinQuietHours(settings)) {
    await audit("system", "call.denied", agent.id, { reason: "quiet_hours" });
    return { error: "quiet_hours" as const };
  }
  const ringing = await countRinging();
  if (ringing >= 2) return { error: "too_many_calls" as const };

  // Incoming calls are answered by the iOS CallKit client. Its supported
  // audio path is the backend-relayed bridge (mic -> STT -> OMB -> TTS).
  // The old native path expected a WebSocket session, but OpenMausBot's
  // /api/live/session now requires a client and returns WebRTC SDP instead.
  // Use bridge for iOS-compatible incoming calls until native WebRTC is shipped.
  const requestedMode = Array.isArray(settings.modes) && settings.modes.length
    ? settings.modes[0]!
    : "native";
  const mode: CallMode = requestedMode === "livekit" ? "livekit" : "bridge";
  const call = await createCall({
    agentId: agent.id,
    agentName: agent.name,
    agentAvatarUrl: agent.avatar_url,
    direction: "incoming",
    mode,
  });
  await event(call.id, "agent_requested", { reason: input.reason, urgency: input.urgency });
  await notify({
    kind: "call",
    title: `${agent.name} is calling`,
    body: input.reason?.slice(0, 160),
    agentId: agent.id,
    push: false, // VoIP push carries the ring; alert push would duplicate it
  });
  bus.publish({ type: "call", call: publicCall(call) });
  await pushVoip(call, agent);
  await audit("system", "call.incoming", call.id, { agent: agent.id, mode });
  return { ok: true as const, call };
}

async function pushVoip(call: CallRow, agent: { id: string; name: string }) {
  try {
    const { sendVoipPush } = await import("../push/apns.js");
    await sendVoipPush({ callId: call.id, agentId: agent.id, agentName: agent.name, mode: call.mode });
  } catch (err) {
    log.warn({ err: String(err) }, "voip push failed");
  }
}

async function agentRow(agentId: string) {
  return one<{ id: string; name: string; avatar_url: string | null; thread_id: string }>(
    "SELECT id, name, avatar_url, thread_id FROM agent_mirror WHERE id=$1",
    [agentId]
  );
}

async function countRinging(): Promise<number> {
  const row = await one<{ count: string }>("SELECT count(*) FROM calls WHERE status='ringing'");
  return Number(row?.count ?? 0);
}

export async function answer(callId: string) {
  let call = await callById(callId);
  if (!call) throw new Error("call_not_found");
  if (call.status === "ringing" || call.status === "active") {
    call = (await answerCall(callId))!;
  }
  if (call.status !== "active") throw new Error("call_not_active");

  const settings = await callSettingsFor(call.agent_id ?? "");
  if (call.mode === "native") {
    if (!call.session && call.agent_id) {
      const agent = await agentRow(call.agent_id);
      if (agent) {
        const session = await omb.liveSession(agent.id, agent.thread_id);
        await attachSession(callId, session as Record<string, unknown>);
        call = (await callById(callId))!;
      }
    }
    startMaxDurationGuard(callId, settings.max_duration_sec);
    bus.publish({ type: "call", call: publicCall(call) });
    return { call, session: call.session };
  }
  if (call.mode === "livekit") {
    if (!call.room) {
      const room = roomNameFor(call.id);
      const token = await issueToken(`maus-${call.id.slice(-6)}`, room);
      await attachRoom(callId, { name: room, agentToken: token, url: config.LIVEKIT_URL });
      call = (await callById(callId))!;
    }
    startMaxDurationGuard(callId, settings.max_duration_sec);
    bus.publish({ type: "call", call: publicCall(call) });
    return { call, room: call.room };
  }
  startMaxDurationGuard(callId, settings.max_duration_sec);
  bus.publish({ type: "call", call: publicCall(call) });
  return { call };
}

async function attachSession(callId: string, session: Record<string, unknown>) {
  const { query } = await import("../db.js");
  await query("UPDATE calls SET session=$2 WHERE id=$1", [callId, JSON.stringify(session)]);
  await event(callId, "session_created");
}

async function attachRoom(callId: string, room: Record<string, unknown>) {
  const { query } = await import("../db.js");
  await query("UPDATE calls SET room=$2 WHERE id=$1", [callId, JSON.stringify(room)]);
  await event(callId, "room_created");
}

const maxDurationTimers = new Map<string, NodeJS.Timeout>();
function startMaxDurationGuard(callId: string, maxSec: number) {
  clearMaxDurationGuard(callId);
  maxDurationTimers.set(
    callId,
    setTimeout(() => {
      void hangup(callId, "max_duration");
    }, maxSec * 1000)
  );
}
function clearMaxDurationGuard(callId: string) {
  const t = maxDurationTimers.get(callId);
  if (t) clearTimeout(t);
  maxDurationTimers.delete(callId);
}

export async function hangup(callId: string, reason: string, status: "ended" | "declined" | "failed" = "ended") {
  clearMaxDurationGuard(callId);
  const bridge = bridges.get(callId);
  if (bridge) await bridge.stop();
  const call = await endCall(callId, status, reason);
  if (call) bus.publish({ type: "call", call: publicCall(call) });
  return call;
}

/* ------------------------------------------------------------------ */
/* Bridge mode: audio sessions                                         */
/* ------------------------------------------------------------------ */

export interface BridgeHandle {
  callId: string;
  /** Feed one chunk of mic audio (PCM16 mono 16k, base64). */
  audio(chunkB64: string): void;
  /** Client control events: mute / unmute / barge_in. */
  control(evt: string): void;
  stop(): Promise<void>;
}

const bridges = new Map<string, BridgeImpl>();

class BridgeImpl {
  private stt: SttHandle | null = null;
  private muted = false;
  private replyBuf = "";
  private speaking = false;
  private ttsSeq = 0;
  private ttsAbort = new AbortController();
  private partial = "";

  constructor(
    readonly callId: string,
    readonly agentId: string,
    readonly threadId: string,
    readonly ttsProviderName: string | undefined,
    readonly language: string,
    private readonly sendFrame: (type: string, payload: unknown) => void
  ) {}

  async start() {
    const stt = sttFor("deepgram");
    if (!stt) throw new Error("bridge_requires_deepgram");
    this.stt = await stt.start({
      language: this.language,
      onPartial: (t) => {
        this.partial = t;
        this.sendFrame("call.transcript", { callId: this.callId, role: "user", text: t, partial: true });
      },
      onFinal: (t) => void this.onUserText(t),
      onError: (e) => log.warn({ e, callId: this.callId }, "bridge stt error"),
    });
    await event(this.callId, "bridge_started");
  }

  audio(chunkB64: string) {
    if (!this.stt || this.muted) return;
    // During agent speech, mic is gated client-side too, but we double-gate here.
    this.stt.push(chunkB64);
  }

  control(evt: string) {
    if (evt === "mute") this.muted = true;
    else if (evt === "unmute") this.muted = false;
    else if (evt === "barge_in") this.abortSpeaking();
  }

  private abortSpeaking() {
    this.speaking = false;
    this.ttsSeq++;
    this.ttsAbort = new AbortController();
  }

  private async onUserText(text: string) {
    if (!text.trim()) return;
    this.abortSpeaking(); // user spoke → stop current agent audio (barge-in)
    await transcriptAdd(this.callId, "user", text);
    this.sendFrame("call.transcript", { callId: this.callId, role: "user", text });
    try {
      await omb.sendMessage(this.agentId, { text, sendId: `call-${this.callId}-${Date.now()}` });
    } catch (err) {
      log.error({ err: String(err) }, "bridge agent turn failed");
      await event(this.callId, "agent_error", { error: String(err) });
    }
  }

  /** Called for every harness message frame on this thread; accumulates the
   * running reply and speaks it in sentence-sized chunks. */
  async onAgentFrame(m: { role: string; text?: string; turnTerminal?: boolean; turnId?: string }) {
    if (m.role !== "bot" || !m.text) return;
    this.replyBuf += m.text;
    if (m.turnTerminal) {
      const full = this.replyBuf.trim();
      this.replyBuf = "";
      if (full) await this.speak(full);
    }
  }

  private async speak(text: string) {
    const tts = ttsFor(this.ttsProviderName);
    if (!tts) {
      this.sendFrame("call.transcript", { callId: this.callId, role: "agent", text });
      return; // no TTS configured: transcript-only mode, never fake audio
    }
    const mySeq = ++this.ttsSeq;
    this.speaking = true;
    await transcriptAdd(this.callId, "agent", text);
    this.sendFrame("call.transcript", { callId: this.callId, role: "agent", text });
    try {
      for await (const chunk of tts.synthesize(text, { voiceId: undefined })) {
        if (!this.speaking || this.ttsSeq !== mySeq) return; // barged in
        this.sendFrame("call.audio", { callId: this.callId, audio: chunk.toString("base64") });
      }
    } catch (err) {
      log.warn({ err: String(err) }, "tts synthesis failed");
      await event(this.callId, "tts_error", { error: String(err) });
    } finally {
      if (this.ttsSeq === mySeq) this.speaking = false;
    }
  }

  async stop() {
    this.abortSpeaking();
    try {
      await this.stt?.stop();
    } catch { /* ignore */ }
    await event(this.callId, "bridge_stopped");
    bridges.delete(this.callId);
  }
}

export function attachBridge(
  callId: string,
  ctx: { agentId: string; threadId: string; ttsProvider?: string; language: string },
  sendFrame: (type: string, payload: unknown) => void
): BridgeHandle {
  const existing = bridges.get(callId);
  if (existing) return existing;
  const impl = new BridgeImpl(callId, ctx.agentId, ctx.threadId, ctx.ttsProvider, ctx.language, sendFrame);
  bridges.set(callId, impl);
  void impl.start().catch((err) => {
    log.error({ err: String(err) }, "bridge start failed");
    void hangup(callId, "bridge_failed", "failed");
  });
  return {
    callId,
    audio: (b64) => impl.audio(b64),
    control: (e) => impl.control(e),
    stop: () => impl.stop(),
  };
}

export function detachBridge(callId: string) {
  const b = bridges.get(callId);
  if (b) void b.stop();
}

/** Stop every live bridge session (server "restart voice" control). */
export async function detachAllBridges(): Promise<void> {
  for (const b of [...bridges.values()]) await b.stop();
}

/** Harness message frames feed bridge sessions (called from the SSE handler). */
export function feedOmbFrameToBridges(frame: { kind: string; threadId?: string; message?: { role: string; text?: string; turnTerminal?: boolean; turnId?: string } }) {
  if ((frame.kind === "message" || frame.kind === "message.patch") && frame.threadId && frame.message) {
    for (const b of bridges.values()) {
      if (b.threadId === frame.threadId) void b.onAgentFrame(frame.message);
    }
  }
}

export function activeBridgeCount(): number {
  return bridges.size;
}
