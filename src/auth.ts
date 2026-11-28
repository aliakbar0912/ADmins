import { hash, verify } from "@node-rs/argon2";
import { FastifyReply } from "fastify";
import { query, one } from "./db.js";
import { audit } from "./audit.js";
import { log } from "./log.js";
import { config } from "./config.js";
import { id, now, pairingCode, sha256, safeEqual } from "./util/crypto.js";
import { signAccessToken, verifyAccessToken, ACCESS_TTL_SEC, REFRESH_TTL_MS } from "./util/jwt.js";
import type { FastifyRequest } from "fastify";

export interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  pairing_tag: string;
  status: string;
  push_alert_token: string | null;
  push_voip_token: string | null;
  push_env: string | null;
  push_kinds: string[];
  last_seen_at: number | null;
  created_at: number;
  revoked_at: number | null;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

const ARGON_OPTS = { memorySize: 19456, timeCost: 2, parallelism: 1 } as const; // OWASP m=19MiB,t=2

async function hashPassword(pw: string) {
  return hash(pw, ARGON_OPTS);
}
async function checkPassword(stored: string, pw: string) {
  try {
    return await verify(stored, pw, ARGON_OPTS);
  } catch {
    return false;
  }
}

async function ownerId(): Promise<string | null> {
  const row = await one<{ id: string }>("SELECT id FROM users WHERE role='owner' LIMIT 1");
  return row?.id ?? null;
}

/** First-run owner bootstrap. Refuses when an owner already exists. */
export async function bootstrap(password: string, serverName?: string) {
  if (await ownerId()) {
    return { error: "owner_exists" as const };
  }
  if (password.length < 8) return { error: "weak_password" as const };
  const uid = id("usr");
  await query("INSERT INTO users (id, role, password_hash, created_at, updated_at) VALUES ($1,'owner',$2,$3,$3)", [
    uid,
    await hashPassword(password),
    now(),
  ]);
  if (serverName) await setSetting("serverName", serverName);
  await audit(uid, "auth.bootstrap");
  return { userId: uid };
}

export async function login(password: string, deviceName: string, platform: "ios" | "web"): Promise<
  | { error: "invalid" }
  | { ok: true; pair: TokenPair; device: { id: string; pairingTag: string } }
> {
  const uid = await ownerId();
  if (!uid) return { error: "invalid" };
  const row = await one<{ password_hash: string }>("SELECT password_hash FROM users WHERE id=$1", [uid]);
  if (!row || !(await checkPassword(row.password_hash, password))) {
    await audit("unknown", "auth.login_failed", platform);
    return { error: "invalid" };
  }
  const device = await createDevice(deviceName || (platform === "ios" ? "iPhone" : "Web"), platform);
  const pair = await issueTokens(uid, device.id);
  await audit(uid, "auth.login", device.id, { platform });
  return { ok: true, pair, device: { id: device.id, pairingTag: device.pairing_tag } };
}

async function createDevice(name: string, platform: "ios" | "web") {
  const d = id("dev");
  const tag = sha256(`${d}${Date.now()}`).slice(0, 8);
  await query(
    "INSERT INTO devices (id, name, platform, pairing_tag, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$5)",
    [d, name.slice(0, 60), platform, tag, now()]
  );
  return { id: d, pairing_tag: tag, platform };
}

async function issueTokens(userId: string, deviceId: string, familyId?: string): Promise<TokenPair> {
  const sid = id("ses");
  const family = familyId ?? id("fam");
  const refreshToken = `${family}.${id("rf")}`;
  await query(
    "INSERT INTO sessions (id, user_id, device_id, family_id, refresh_hash, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [sid, userId, deviceId, family, sha256(refreshToken), now() + REFRESH_TTL_MS, now()]
  );
  const accessToken = await signAccessToken({ sub: userId, device: deviceId, sid, role: "owner" });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SEC };
}

/** Refresh rotation with reuse detection: replaying a rotated token kills the family. */
export async function rotateRefresh(refreshToken: string): Promise<
  { error: "invalid" | "reuse" } | { ok: true; pair: TokenPair }
> {
  const row = await one<{ id: string; user_id: string; device_id: string; family_id: string; revoked_at: number | null }>(
    "SELECT id, user_id, device_id, family_id, revoked_at FROM sessions WHERE refresh_hash=$1",
    [sha256(refreshToken)]
  );
  if (!row) return { error: "invalid" };
  if (row.revoked_at) {
    // reuse of a rotated/revoked token → revoke the whole family
    await query("UPDATE sessions SET revoked_at=$1 WHERE family_id=$2", [now(), row.family_id]);
    await audit("system", "auth.refresh_reuse", row.family_id);
    return { error: "reuse" };
  }
  // family must still be alive (not revoked elsewhere)
  const famDead = await one<{ id: string }>(
    "SELECT id FROM sessions WHERE family_id=$1 AND revoked_at IS NOT NULL LIMIT 1",
    [row.family_id]
  );
  if (famDead) return { error: "invalid" };
  await query("UPDATE sessions SET revoked_at=$1, rotated_at=$1 WHERE id=$2", [now(), row.id]);
  const pair = await issueTokens(row.user_id, row.device_id, row.family_id);
  return { ok: true, pair };
}

export async function revokeRefresh(refreshToken: string) {
  await query("UPDATE sessions SET revoked_at=$1 WHERE refresh_hash=$2", [now(), sha256(refreshToken)]);
}

export async function revokeDeviceSessions(deviceId: string) {
  await query("UPDATE sessions SET revoked_at=$1 WHERE device_id=$2", [now(), deviceId]);
  await query("UPDATE devices SET revoked_at=$1, status='revoked' WHERE id=$2", [now(), deviceId]);
}

/** Fastify preHandler: verify JWT, check session alive, attach auth + touch device. */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const hdr = req.headers.authorization;
  if (!hdr?.startsWith("Bearer ")) {
    return reply.code(401).send({ error: { code: "unauthorized", message: "missing bearer token" } });
  }
  const claims = await verifyAccessToken(hdr.slice(7));
  if (!claims) {
    return reply.code(401).send({ error: { code: "unauthorized", message: "invalid token" } });
  }
  const sess = await one<{ revoked_at: number | null }>("SELECT revoked_at FROM sessions WHERE id=$1", [claims.sid]);
  if (!sess || sess.revoked_at) {
    return reply.code(401).send({ error: { code: "unauthorized", message: "session revoked" } });
  }
  (req as unknown as { auth: AuthContext }).auth = { ...claims, token: hdr.slice(7) };
  void query("UPDATE devices SET last_seen_at=$1 WHERE id=$2", [now(), claims.device]).catch((e) =>
    log.warn({ e: String(e) }, "device touch failed")
  );
}

export interface AuthContext {
  sub: string;
  device: string;
  sid: string;
  role: string;
  token: string;
}

export function authOf(req: FastifyRequest): AuthContext {
  return (req as unknown as { auth: AuthContext }).auth;
}

/** Pairing flow: owner (web) creates a code; a new device claims it. */
export async function startPairing(): Promise<{ code: string; expiresAt: number }> {
  const code = pairingCode();
  const expiresAt = now() + 10 * 60 * 1000;
  await query("DELETE FROM pairing_codes WHERE expires_at < $1", [now()]);
  await query("INSERT INTO pairing_codes (code, expires_at, created_at) VALUES ($1,$2,$3)", [code, expiresAt, now()]);
  log.info({ code }, "pairing code created"); // printed for headless pairing from server console
  return { code, expiresAt };
}

export async function claimPairing(code: string, deviceName: string, platform: "ios" | "web") {
  const row = await one<{ code: string; expires_at: number; used_at: number | null; attempts: number }>(
    "SELECT code, expires_at, used_at, attempts FROM pairing_codes WHERE code=$1",
    [code]
  );
  if (!row) return { error: "invalid_code" as const };
  if (row.used_at) return { error: "invalid_code" as const };
  if (row.expires_at < now()) return { error: "expired" as const };
  if (row.attempts >= 5) return { error: "too_many_attempts" as const };
  const uid = await ownerId();
  if (!uid) return { error: "not_bootstrapped" as const };
  const device = await createDevice(deviceName || "Paired device", platform);
  const pair = await issueTokens(uid, device.id);
  await query("UPDATE pairing_codes SET used_at=$1 WHERE code=$2", [now(), code]);
  await audit(uid, "auth.paired", device.id, { platform });
  return { ok: true as const, pair, device: { id: device.id, pairingTag: device.pairing_tag, platform: device.platform } };
}

export async function bumpPairingAttempts(code: string) {
  await query("UPDATE pairing_codes SET attempts = attempts + 1 WHERE code=$1", [code]);
}

/** Generic settings helpers (server_settings). */
export async function getSetting<T>(key: string): Promise<T | null> {
  const row = await one<{ value: T }>("SELECT value FROM server_settings WHERE key=$1", [key]);
  return row?.value ?? null;
}

export async function setSetting(key: string, value: unknown) {
  await query(
    `INSERT INTO server_settings (key, value, updated_at) VALUES ($1,$2,$3)
     ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=$3`,
    [key, JSON.stringify(value), now()]
  );
}

export async function serverName(): Promise<string> {
  return (await getSetting<string>("serverName")) ?? config.PUBLIC_URL ?? "MAUS AI";
}

export async function deviceById(did: string): Promise<DeviceRow | null> {
  return one<DeviceRow>("SELECT * FROM devices WHERE id=$1", [did]);
}

export async function deviceList(): Promise<DeviceRow[]> {
  const r = await query<DeviceRow>("SELECT * FROM devices ORDER BY created_at DESC");
  return r.rows;
}

export { safeEqual, sha256 };
