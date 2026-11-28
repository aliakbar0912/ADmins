import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../src/log.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/migrate.js";
import { ombSse } from "../src/omb/sse.js";
import { syncFleet } from "../src/omb/sync.js";
import { omb } from "../src/omb/client.js";
import { MockOmb } from "./mock-omb.js";

process.env.LOG_LEVEL = "error";
process.env.JWT_SECRET = "test-jwt-secret-0123456789abcdef";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789ab";

/** One embedded Postgres + one mock harness shared by the whole run
 * (vitest runs single-fork, non-isolated). */

export interface TestEnv {
  app: Awaited<ReturnType<typeof buildApp>>;
  mock: MockOmb;
  baseUrl: string; // app http url after listen
  cleanup(): Promise<void>;
}

let envPromise: Promise<TestEnv> | null = null;

export function getTestEnv(): Promise<TestEnv> {
  if (!envPromise) envPromise = boot();
  return envPromise;
}

async function boot(): Promise<TestEnv> {
  const dataDir = mkdtempSync(join(tmpdir(), "maus-emb-test-"));
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const port = 35432 + Math.floor(Math.random() * 100);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pg = new (EmbeddedPostgres as any)({
    databaseDir: dataDir,
    user: "maus",
    password: "maus",
    port,
    persistent: false,
    // sandbox containers lack en_US.UTF-8; C.UTF-8 always exists and wins (later flags override)
    initdbFlags: ["--lc-messages=C.UTF-8"],
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("maus");
  process.env.DATABASE_URL = `postgres://maus:maus@127.0.0.1:${port}/maus`;

  const mock = new MockOmb();
  const ombUrl = await mock.listen();
  process.env.OPENMAUSBOT_BASE_URL = ombUrl;

  // config.ts reads env at import time — import AFTER env is final.
  await import("../src/db.js");
  await migrate();
  const app = await buildApp();
  await app.ready();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  const cleanup = async () => {
    ombSse.stop();
    try {
      await app.close();
    } catch { /* ignore */ }
    await mock.close();
    const { closePool } = await import("../src/db.js");
    await closePool().catch(() => {});
    try {
      await pg.stop();
    } catch { /* ignore */ }
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  };

  // initial fleet sync + event stream
  await syncFleet(() => omb.bots());
  ombSse.start();

  log.level = "error";
  return { app, mock, baseUrl, cleanup };
}

/** REST helpers */
export async function api(env: TestEnv, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${env.baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch { /* non-json */ }
  return { status: res.status, json, text };
}

export async function ownerTokens(env: TestEnv): Promise<string> {
  const login = await api(env, "POST", "/api/auth/login", undefined, { password: "correct horse battery", deviceName: "vitest", platform: "web" });
  if (login.status !== 200) throw new Error(`login failed: ${login.status} ${login.text}`);
  const body = login.json as { accessToken: string };
  return body.accessToken;
}

let bootstrapped = false;
export async function ensureOwner(env: TestEnv) {
  if (bootstrapped) return;
  const res = await api(env, "POST", "/api/auth/bootstrap", undefined, { password: "correct horse battery", serverName: "MAUS Test" });
  if (res.status !== 200 && res.status !== 409) throw new Error(`bootstrap failed: ${res.status}`);
  bootstrapped = true;
}

export async function wsCollect(env: TestEnv, token: string, want: (frame: Record<string, unknown>) => boolean, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const { WebSocket } = await import("ws");
  const addr = new URL(env.baseUrl);
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
  const frames: Record<string, unknown>[] = [];
  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ws timeout; got ${JSON.stringify(frames).slice(0, 400)}`)), timeoutMs);
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token })));
    ws.on("message", (raw: Buffer) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      frames.push(frame);
      if (want(frame)) {
        clearTimeout(timer);
        resolve(frame);
      }
    });
    ws.on("error", (e: Error) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  ws.close();
  return result;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export { sleep };
