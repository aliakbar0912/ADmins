import { flags } from "../config.js";

/** Text-to-speech adapters (bridge mode). Each synthesizes 16-bit PCM mono
 * 16 kHz in chunks; providers stream where supported. Keys stay server-side. */

export interface TtsAdapter {
  name: string;
  configured(): boolean;
  /** Returns an async iterable of Int16 PCM chunks (16 kHz mono). */
  synthesize(text: string, opts: { voiceId?: string; speed?: number }): AsyncIterable<Buffer>;
}

async function* pcmFromMp3Stream(body: ReadableStream<Uint8Array>): AsyncIterable<Buffer> {
  // Providers return mp3/pcm; bridge clients accept PCM16. When the provider
  // emits PCM directly we pass through; mp3 is decoded with a tiny passthrough
  // decoder ONLY when provider supports PCM output — both ElevenLabs and
  // Cartesia support pcm_44100/pcm_24000; we request PCM to avoid decoding.
  for await (const chunk of body) yield Buffer.from(chunk);
}

class ElevenLabsTts implements TtsAdapter {
  name = "elevenlabs";
  configured() {
    return flags.elevenlabs;
  }
  async *synthesize(text: string, opts: { voiceId?: string; speed?: number }): AsyncIterable<Buffer> {
    const voice = opts.voiceId || "21m00Tcm4TlvDq8ikWAM"; // Rachel default
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=pcm_16000`,
      {
        method: "POST",
        headers: {
          "xi-api-key": process.env.ELEVENLABS_API_KEY!,
          "content-type": "application/json",
          accept: "audio/*",
        },
        body: JSON.stringify({
          text,
          model_id: "eleven_turbo_v2_5",
          voice_settings: { stability: 0.5, similarity_boost: 0.75, speed: opts.speed ?? 1.0 },
        }),
        signal: AbortSignal.timeout(30_000),
      }
    );
    if (!res.ok || !res.body) throw new Error(`elevenlabs tts ${res.status}`);
    yield* pcmFromMp3Stream(res.body);
  }
}

class FishTts implements TtsAdapter {
  name = "fish";
  configured() {
    return flags.fish;
  }
  async *synthesize(text: string, opts: { voiceId?: string; speed?: number }): AsyncIterable<Buffer> {
    const res = await fetch("https://api.fish.audio/v1/tts", {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.FISH_API_KEY!}`,
        "content-type": "application/json",
        accept: "audio/*",
      },
      body: JSON.stringify({ text, reference_id: opts.voiceId || undefined, format: "pcm", normalize: true }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok || !res.body) throw new Error(`fish tts ${res.status}`);
    yield* pcmFromMp3Stream(res.body);
  }
}

class CartesiaTts implements TtsAdapter {
  name = "cartesia";
  configured() {
    return flags.cartesia;
  }
  async *synthesize(text: string, opts: { voiceId?: string; speed?: number }): AsyncIterable<Buffer> {
    const res = await fetch("https://api.cartesia.ai/tts/sse", {
      method: "POST",
      headers: {
        "x-api-key": process.env.CARTESIA_API_KEY!,
        "cartesia-version": "2024-06-10",
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        model_id: "sonic-2",
        transcript: text,
        voice: { id: opts.voiceId || "a167e90f-621a-4de1-bee0-0e07e61dc328" },
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 16000 },
        stream: true,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok || !res.body) throw new Error(`cartesia tts ${res.status}`);
    // SSE events: data: {"audio": "<base64 pcm>"}
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const evt = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const dataLine = evt.split("\n").find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        try {
          const obj = JSON.parse(dataLine.slice(5).trim()) as { audio?: string; done?: boolean };
          if (obj.audio) yield Buffer.from(obj.audio, "base64");
        } catch { /* skip */ }
      }
    }
  }
}

export const ttsAdapters: Record<string, TtsAdapter> = {
  elevenlabs: new ElevenLabsTts(),
  fish: new FishTts(),
  cartesia: new CartesiaTts(),
};

export function ttsFor(name?: string): TtsAdapter | null {
  const a = ttsAdapters[name ?? "elevenlabs"] ?? ttsAdapters["elevenlabs"]!;
  return a.configured() ? a : null;
}
