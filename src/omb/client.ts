import { config } from "../config.js";
import { log } from "../log.js";
import type { InstancesResponse, WireBot, WireMessage } from "./types.js";

/** HTTP client for the OpenMausBot harness. Every route used here is verified
 * against the harness API surface (companion/src/routes.ts allowlist +
 * server/index.ts) — see docs/OPENMAUSBOT-INTEGRATION.md. The harness must be
 * reached on loopback or a trusted private network, never the public internet. */

export class OmbError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json", ...extra };
  const token = process.env.OPENMAUSBOT_TOKEN ?? config.OPENMAUSBOT_TOKEN;
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

export class OmbClient {
  // read lazily so tests (or late config) can retarget the harness URL
  private get base() {
    return (process.env.OPENMAUSBOT_BASE_URL ?? config.OPENMAUSBOT_BASE_URL).replace(/\/$/, "");
  }

  async request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: headers(
        body !== undefined ? { "content-type": "application/json" } : {}
      ),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
      ...init,
    });
    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const msg = (json as { error?: string } | undefined)?.error ?? text.slice(0, 300) ?? res.statusText;
      throw new OmbError(res.status, `omb_${res.status}`, `OMB ${method} ${path}: ${msg}`);
    }
    return json as T;
  }

  async health(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
    const started = Date.now();
    try {
      const res = await fetch(`${this.base}/api/health`, {
        headers: headers(),
        signal: AbortSignal.timeout(5000),
      });
      return { ok: res.ok, latencyMs: Date.now() - started };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  config_() {
    return this.request<Record<string, unknown>>("GET", "/api/config");
  }

  instances(): Promise<InstancesResponse> {
    return this.request<InstancesResponse>("GET", "/api/instances");
  }

  /** Fleet. `messages=N` embeds the newest N messages of each bot's active thread. */
  bots(messages = 0): Promise<{ bots?: WireBot[] } | WireBot[]> {
    return this.request("GET", `/api/bots${messages ? `?messages=${messages}` : ""}`);
  }

  botMessages(threadId: string, before?: string, limit = 50): Promise<{ messages?: WireMessage[]; hasMore?: boolean }> {
    const q = new URLSearchParams();
    if (before) q.set("before", before);
    q.set("limit", String(limit));
    return this.request("GET", `/api/threads/${encodeURIComponent(threadId)}/messages?${q}`);
  }

  /** Send a user message into a thread; streaming reply arrives on the event stream. */
  sendMessage(botId: string, payload: { text: string; sendId?: string; [k: string]: unknown }) {
    return this.request<{ ok?: boolean; threadId?: string }>("POST", `/api/bots/${encodeURIComponent(botId)}/messages`, payload);
  }

  respond(threadId: string, payload: Record<string, unknown>) {
    return this.request("POST", `/api/threads/${encodeURIComponent(threadId)}/respond`, payload);
  }

  /** Answer an approval/question card (message with kind "options"). */
  answerCard(botId: string, messageId: string, payload: { option: string; [k: string]: unknown }) {
    return this.request("PATCH", `/api/bots/${encodeURIComponent(botId)}/cards/${encodeURIComponent(messageId)}`, payload);
  }

  interrupt(botId: string) {
    return this.request("POST", `/api/bots/${encodeURIComponent(botId)}/interrupt`);
  }

  markRead(botId: string) {
    return this.request("POST", `/api/bots/${encodeURIComponent(botId)}/read`);
  }

  botOverview(botId: string) {
    return this.request<Record<string, unknown>>("GET", `/api/bots/${encodeURIComponent(botId)}/overview`);
  }

  botActivity(botId: string) {
    return this.request<Record<string, unknown>>("GET", `/api/bots/${encodeURIComponent(botId)}/activity`);
  }

  botSkills(botId: string) {
    return this.request<Record<string, unknown>>("GET", `/api/bots/${encodeURIComponent(botId)}/skills`);
  }

  botMcpServers(botId: string) {
    return this.request<Record<string, unknown>>("GET", `/api/bots/${encodeURIComponent(botId)}/mcp-servers`);
  }

  patchProfile(botId: string, patch: Record<string, unknown>) {
    return this.request("PATCH", `/api/bots/${encodeURIComponent(botId)}/profile`, patch);
  }

  patchModel(botId: string, patch: Record<string, unknown>) {
    return this.request("PATCH", `/api/bots/${encodeURIComponent(botId)}/model`, patch);
  }

  patchBot(botId: string, patch: Record<string, unknown>) {
    return this.request("PATCH", `/api/bots/${encodeURIComponent(botId)}`, patch);
  }

  deleteBot(botId: string) {
    return this.request("DELETE", `/api/bots/${encodeURIComponent(botId)}`);
  }

  search(q: string) {
    return this.request<Record<string, unknown>>("GET", `/api/search?q=${encodeURIComponent(q)}`);
  }

  ttsVoices() {
    return this.request<Record<string, unknown>>("GET", "/api/tts/voices");
  }

  /** Native live-call session; the harness holds its provider keys and returns
   * session credentials the phone uses to connect. */
  liveSession(botId: string, threadId: string) {
    return this.request<Record<string, unknown>>("POST", "/api/live/session", { botId, threadId });
  }

  liveCallState() {
    return this.request<Record<string, unknown>>("GET", "/api/live/call");
  }

  liveCallEnd(botId: string, callId?: string) {
    return this.request("POST", "/api/live/call/end", { botId, ...(callId ? { callId } : {}) });
  }

  liveSettings(patch: Record<string, unknown>) {
    return this.request("PATCH", "/api/live/settings", patch);
  }

  /** Raw upload proxy (multipart passthrough). */
  async uploadAttachment(buffer: Buffer, filename: string, mime: string): Promise<Record<string, unknown>> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(buffer)], { type: mime }), filename);
    const res = await fetch(`${this.base}/api/attachments`, {
      method: "POST",
      headers: headers({ accept: "application/json" }),
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new OmbError(res.status, `omb_${res.status}`, `upload failed: ${res.statusText}`);
    return (await res.json()) as Record<string, unknown>;
  }

  /** Stream proxied bytes for attachments/exports. */
  async fetchBinary(path: string): Promise<Response> {
    return fetch(`${this.base}${path}`, { headers: headers({ accept: "*/*" }), signal: AbortSignal.timeout(60_000) });
  }
}

export const omb = new OmbClient();
