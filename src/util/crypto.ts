import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { customAlphabet } from "nanoid";
import { config } from "../config.js";

/** AES-256-GCM envelope encryption for secrets stored in the database
 * (provider keys never cross the API unmasked). */
const key = createHash("sha256").update(config.ENCRYPTION_KEY).digest();

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${enc.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

export function decryptSecret(blob: string): string {
  const [v, ivB, dataB, tagB] = blob.split(".");
  if (v !== "v1" || !ivB || !dataB || !tagB) throw new Error("bad secret blob");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataB, "base64url")), decipher.final()]).toString("utf8");
}

export function maskSecret(blob: string | null | undefined): string | null {
  if (!blob) return null;
  try {
    const plain = decryptSecret(blob);
    return plain ? `${plain.slice(0, 3)}…${plain.slice(-2)}` : null;
  } catch {
    return "???";
  }
}

/** Opaque ids: prefix + readable alphabet, no look-alikes. */
const nid = customAlphabet("346789ABCDEFGHJKLMNPQRTUVWXYabcdefghijkmnpqrstuvwxyz", 21);
export const id = (prefix: string) => `${prefix}_${nid()}`;
export const pairingCode = customAlphabet("0123456789", 6);
export const webhookSecret = () => customAlphabet("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 32)();

export function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export const now = () => Date.now();
