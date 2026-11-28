import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import multipart from "@fastify/multipart";
import { apiRing } from "./log.js";
import authRoutes from "./routes/auth.js";
import appRoutes from "./routes/app.js";
import callRoutes from "./routes/calls.js";
import serverRoutes from "./routes/server.js";
import automationRoutes, { automationWebhookRoutes } from "./routes/automations.js";
import internalRoutes from "./routes/internal.js";
import wsRoutes from "./routes/ws.js";

/** Build the Fastify instance (no listen, no periodic jobs) — shared by the
 * production entry point and the integration test suite. */
export async function buildApp() {
  const app = Fastify({
    logger: false,
    bodyLimit: 25 * 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(rateLimit, { global: false });
  await app.register(websocket, { options: { maxPayload: 2 * 1024 * 1024 } });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1 } });

  app.addHook("onResponse", async (_req, reply) => {
    try {
      const url = _req.url.split("?")[0] ?? "";
      apiRing.push({ ts: Date.now(), route: url, status: reply.statusCode, durMs: Math.round(reply.elapsedTime) });
    } catch { /* metrics never break requests */ }
  });

  app.get("/api/health", async () => ({ ok: true, time: Date.now() }));

  await app.register(authRoutes);
  await app.register(appRoutes);
  await app.register(callRoutes);
  await app.register(serverRoutes);
  await app.register(automationRoutes);
  await app.register(automationWebhookRoutes);
  await app.register(internalRoutes);
  await app.register(wsRoutes);

  // metrics sampler boots with the app so dashboards always have data
  const { startMetrics } = await import("./metrics.js");
  const stopMetrics = startMetrics(15_000);
  app.addHook("onClose", async () => clearInterval(stopMetrics));

  return app;
}
