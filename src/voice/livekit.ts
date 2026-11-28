import { SignJWT } from "jose";
import { config, flags } from "../config.js";
import { randomUUID } from "node:crypto";

/** LiveKit room token issuance (livekit mode). The media path itself requires
 * the optional voice-agent worker on the VPS (deploy/voice-agent/); without
 * LiveKit configured, calls run in native or bridge mode instead. */

export function livekitConfigured(): boolean {
  return flags.livekit;
}

export async function issueToken(identity: string, room: string, ttlSec = 3600, canPublish = true): Promise<string> {
  if (!livekitConfigured()) throw new Error("livekit not configured");
  const secret = new TextEncoder().encode(config.LIVEKIT_API_SECRET!);
  return new SignJWT({
    video: {
      roomJoin: true,
      room,
      canPublish,
      canSubscribe: true,
      canPublishData: true,
    },
    name: identity,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setIssuer(config.LIVEKIT_API_KEY!)
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSec)
    .setJti(randomUUID())
    .sign(secret);
}

export function roomNameFor(callId: string): string {
  return `maus-call-${callId}`;
}
