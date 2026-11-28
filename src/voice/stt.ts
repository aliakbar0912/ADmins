import { flags } from "../config.js";
import { log } from "../log.js";

/** Streaming speech-to-text adapters. Each adapter exposes a uniform
 * `start(onPartial, onFinal)` returning a `push(pcm16Base64)` / `stop()`
 * handle. Providers are optional: callers must check `configured()` first
 * and surface "not configured" instead of pretending. */

export interface SttHandle {
  push(pcm16Base64: string): void;
  stop(): Promise<void>;
}

export interface SttAdapter {
  name: string;
  configured(): boolean;
  start(opts: { language?: string; onPartial: (t: string) => void; onFinal: (t: string) => void; onError: (e: string) => void }): Promise<SttHandle>;
}

class DeepgramStt implements SttAdapter {
  name = "deepgram";
  configured() {
    return flags.deepgram;
  }
  async start(opts: { language?: string; onPartial: (t: string) => void; onFinal: (t: string) => void; onError: (e: string) => void }): Promise<SttHandle> {
    if (!flags.deepgram) throw new Error("Deepgram not configured");
    const { WebSocket } = await import("ws");
    const params = new URLSearchParams({
      model: "nova-3",
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      interim_results: "true",
      endpointing: "650",
      vad_events: "true",
    });
    if (opts.language && opts.language !== "auto") params.set("language", opts.language);
    const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
      headers: { authorization: `Token ${process.env.DEEPGRAM_API_KEY}` },
    });
    const ready = new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString()) as {
          type: string;
          channel?: { alternatives?: Array<{ transcript?: string }> };
          is_final?: boolean;
          speech_final?: boolean;
        };
        if (msg.type !== "Results") return;
        const transcript = msg.channel?.alternatives?.[0]?.transcript ?? "";
        if (!transcript) return;
        if (msg.speech_final || msg.is_final) opts.onFinal(transcript);
        else opts.onPartial(transcript);
      } catch (e) {
        log.debug({ e: String(e) }, "deepgram frame parse");
      }
    });
    ws.on("error", (e: Error) => opts.onError(e.message));
    await ready;
    return {
      push(pcm16Base64: string) {
        if (ws.readyState === ws.OPEN) ws.send(Buffer.from(pcm16Base64, "base64"));
      },
      stop() {
        return new Promise((resolve) => {
          try {
            ws.send(JSON.stringify({ type: "CloseStream" }));
          } catch { /* already closed */ }
          ws.once("close", resolve);
          setTimeout(() => {
            try { ws.terminate(); } catch { /* noop */ }
            resolve();
          }, 1500);
        });
      },
    };
  }
}

class FishStt implements SttAdapter {
  name = "fish";
  configured() {
    return flags.fish;
  }
  async start(_opts: { language?: string; onPartial: (t: string) => void; onFinal: (t: string) => void; onError: (e: string) => void }): Promise<SttHandle> {
    throw new Error("Fish Audio STT uses uploaded turn clips (POST /api/tts/transcribe on the harness); bridge mode requires Deepgram");
  }
}

export const sttAdapters: Record<string, SttAdapter> = { deepgram: new DeepgramStt(), fish: new FishStt() };
export function sttFor(name?: string): SttAdapter | null {
  const a = sttAdapters[name ?? "deepgram"] ?? sttAdapters["deepgram"]!;
  return a.configured() ? a : null;
}
