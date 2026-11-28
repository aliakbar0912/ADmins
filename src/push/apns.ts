import http2 from "node:http2";
import { importPKCS8, SignJWT } from "jose";
import { config, flags } from "../config.js";
import { log } from "../log.js";
import { query, one } from "../db.js";
import { now } from "../util/crypto.js";

/** APNs provider (HTTP/2, token-based auth — no certificates needed).
 * Two surfaces: standard alert pushes and PushKit VoIP pushes (push-type: voip)
 * for incoming calls. Devices prune their tokens on 410 (Unregistered). */

const APNS_HOST = config.APNS_ENVIRONMENT === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";

let authClient: http2.ClientHttp2Session | null = null;
let apnsJwt: string | null = null;
let apnsJwtExp = 0;

async function apnsToken(): Promise<string> {
  if (apnsJwt && Date.now() < apnsJwtExp - 60_000) return apnsJwt;
  const key = await importPKCS8(config.APNS_PRIVATE_KEY!.replace(/\\n/g, "\n"), "ES256");
  apnsJwt = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: config.APNS_KEY_ID })
    .setIssuedAt()
    .setIssuer(config.APNS_TEAM_ID!)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 1800)
    .sign(key);
  apnsJwtExp = Date.now() + 1800 * 1000;
  return apnsJwt;
}

function client(): http2.ClientHttp2Session {
  if (authClient && !authClient.destroyed && !authClient.closed) return authClient;
  authClient = http2.connect(`https://${APNS_HOST}`);
  authClient.on("error", (e) => log.warn({ e: String(e) }, "apns connection error"));
  return authClient;
}

interface ApnsResult {
  ok: boolean;
  status: number;
  reason?: string;
}

function post(path: string, body: string, headers: Record<string, string>): Promise<ApnsResult> {
  return new Promise((resolve, reject) => {
    const c = client();
    const req = c.request({ ":method": "POST", ":path": path, ...headers });
    const timer = setTimeout(() => {
      req.close();
      reject(new Error("apns timeout"));
    }, 10_000);
    req.setEncoding("utf8");
    let data = "";
    let status = 500;
    req.on("data", (d) => (data += d));
    req.on("response", (h) => (status = (h[":status"] as number) ?? 500));
    req.on("end", () => {
      clearTimeout(timer);
      let reason: string | undefined;
      try {
        reason = data ? (JSON.parse(data) as { reason?: string }).reason : undefined;
      } catch { /* body optional */ }
      resolve({ ok: status === 200, status, reason });
    });
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end(body);
  });
}

async function send(deviceToken: string, payload: object, opts: { pushType: "alert" | "voip" | "background"; collapseId?: string; priority?: number }): Promise<ApnsResult> {
  if (!flags.apns) return { ok: false, status: 0, reason: "apns_not_configured" };
  const token = await apnsToken();
  return post("/3/device/" + deviceToken, JSON.stringify(payload), {
    "content-type": "application/json",
    "apns-topic": opts.pushType === "voip" ? `${config.APNS_BUNDLE_ID}.voip` : config.APNS_BUNDLE_ID!,
    "apns-push-type": opts.pushType,
    authorization: `bearer ${token}`,
    ...(opts.collapseId ? { "apns-collapse-id": opts.collapseId } : {}),
    "apns-priority": String(opts.priority ?? 10),
  });
}

export async function sendAlertPush(n: {
  kind: string;
  title: string;
  body?: string;
  threadId?: string;
  agentId?: string;
}): Promise<void> {
  if (!flags.apns) return;
  const devices = await query<{ id: string; push_alert_token: string | null; push_env: string | null; push_kinds: string[] }>(
    "SELECT id, push_alert_token, push_env, push_kinds FROM devices WHERE status='active' AND push_alert_token IS NOT NULL"
  );
  for (const d of devices.rows) {
    if (!(d.push_kinds ?? []).includes(n.kind)) continue;
    const payload = {
      aps: {
        alert: { title: n.title, ...(n.body ? { body: n.body } : {}) },
        sound: "default",
        "interruption-level": n.kind === "approval" || n.kind === "question" ? "time-sensitive" : "active",
      },
      maus: { kind: n.kind, threadId: n.threadId, agentId: n.agentId },
    };
    const res = await send(d.push_alert_token!, payload, { pushType: "alert", collapseId: `maus.${n.threadId ?? n.kind}` });
    if (res.status === 410) await pruneToken(d.id, "alert");
    else if (!res.ok) log.debug({ status: res.status, reason: res.reason }, "alert push rejected");
  }
}

export async function sendVoipPush(call: { callId: string; agentId: string; agentName: string; mode: string }): Promise<void> {
  if (!flags.apns) {
    log.info({ callId: call.callId }, "voip push skipped: apns not configured");
    return;
  }
  const device = await one<{ id: string; push_voip_token: string | null }>(
    "SELECT id, push_voip_token FROM devices WHERE status='active' AND push_voip_token IS NOT NULL LIMIT 1"
  );
  if (!device?.push_voip_token) {
    log.info({ callId: call.callId }, "voip push skipped: no registered voip token");
    return;
  }
  const payload = { maus: { type: "call", callId: call.callId, agentId: call.agentId, agentName: call.agentName, mode: call.mode } };
  const res = await send(device.push_voip_token, payload, { pushType: "voip" });
  if (res.status === 410) await pruneToken(device.id, "voip");
  if (!res.ok) log.warn({ status: res.status, reason: res.reason }, "voip push rejected");
}

async function pruneToken(deviceId: string, which: "alert" | "voip") {
  const col = which === "alert" ? "push_alert_token" : "push_voip_token";
  await query(`UPDATE devices SET ${col}=NULL WHERE id=$1`, [deviceId]);
  log.info({ deviceId, which }, "pruned dead push token (410)");
}
