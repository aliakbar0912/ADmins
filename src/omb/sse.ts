import { config } from "../config.js";
import { log } from "../log.js";
import { bus } from "../bus.js";
import { onOmbFrame } from "./sync.js";
import type { OmbFrame } from "./types.js";

/** Resumable consumer for the harness event stream (GET /api/events).
 * One connection for the whole MAUS backend; frames are fanned out to app
 * clients over the MAUS WebSocket bus and folded into mirrors. */

const MAX_BACKOFF_MS = 30_000;

export class OmbSse {
  private cursor: string | null = null;
  private abort: AbortController | null = null;
  private backoff = 1000;
  private running = false;
  lastEventAt: number | null = null;
  connected = false;

  start() {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop() {
    this.running = false;
    this.abort?.abort();
  }

  private async loop() {
    while (this.running) {
      try {
        await this.connectOnce();
        this.backoff = 1000;
      } catch (err) {
        this.connected = false;
        log.warn({ err: String(err) }, "omb stream error; retrying");
      }
      if (!this.running) break;
      await sleep(this.backoff);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    }
  }

  private async connectOnce(): Promise<void> {
    this.abort = new AbortController();
    const url = new URL(`${(process.env.OPENMAUSBOT_BASE_URL ?? config.OPENMAUSBOT_BASE_URL).replace(/\/$/, "")}/api/events`);
    if (this.cursor) url.searchParams.set("since", this.cursor);
    const headers: Record<string, string> = { accept: "text/event-stream" };
    const token = process.env.OPENMAUSBOT_TOKEN ?? config.OPENMAUSBOT_TOKEN;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(url, {
      headers,
      signal: this.abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`events stream status ${res.status}`);
    this.connected = true;
    log.info({ cursor: this.cursor }, "omb event stream connected");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const frame of parseSse(rawEvent)) this.handle(frame);
      }
    }
    throw new Error("stream closed");
  }

  private async handle(frame: OmbFrame): Promise<void> {
    this.lastEventAt = Date.now();
    if (frame.kind === "hello") {
      // hello.cursor is "<stream id>:<last seq>"; resend it as since on reconnect.
      if (typeof frame.cursor === "string") this.cursor = frame.cursor;
      return;
    }
    try {
      onOmbFrame(frame);
    } catch (err) {
      log.error({ err: String(err), kind: frame.kind }, "frame fold failed");
    }
    try {
      const { feedOmbFrameToBridges } = await import("../voice/engine.js");
      feedOmbFrameToBridges(frame as never);
    } catch { /* bridge module unavailable */ }
    bus.publish({ type: "omb", frame });
  }
}

/** Minimal SSE parser: `data:` lines only (the harness emits data frames). */
export function parseSse(rawEvent: string): OmbFrame[] {
  const out: OmbFrame[] = [];
  for (const line of rawEvent.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trimStart();
    if (!data || data === "[DONE]") continue;
    try {
      out.push(JSON.parse(data) as OmbFrame);
    } catch {
      /* malformed frame: skip, never kill the stream */
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const ombSse = new OmbSse();
