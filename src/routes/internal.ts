import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth, getSetting } from "../auth.js";
import { requestAgentCall } from "../voice/engine.js";
import { audit } from "../audit.js";
import { safeEqual } from "../util/crypto.js";
import { config } from "../config.js";

/** Internal endpoints called by OpenMausBot webhook triggers (server-to-server,
 * shared secret). Never exposed through the public docs; guarded by
 * x-maus-internal. */
export default async function internalRoutes(app: FastifyInstance) {
  app.post("/internal/agent-call-request", async (req, reply) => {
    const secret = config.OPENMAUSBOT_WEBHOOK_SECRET;
    const provided = req.headers["x-maus-internal"];
    if (!secret || typeof provided !== "string" || !safeEqual(provided, secret)) {
      return reply.code(401).send({ error: { code: "bad_internal_secret", message: "invalid internal secret" } });
    }
    const body = z.object({
      agentId: z.string(),
      reason: z.string().max(300).optional(),
      urgency: z.enum(["normal", "high"]).optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const res = await requestAgentCall(body.data);
    if ("error" in res) {
      await audit("omb-webhook", "call.agent_request_denied", body.data.agentId, { reason: res.error });
      const map = { agent_not_found: 404, not_allowed: 403, dnd: 423, quiet_hours: 423, too_many_calls: 429 } as const;
      return reply.code(map[res.error as keyof typeof map] ?? 400).send({ error: { code: res.error, message: `call denied: ${res.error}` } });
    }
    await audit("omb-webhook", "call.agent_request", res.call.id, { agentId: body.data.agentId });
    return reply.code(201).send({ callId: res.call.id, status: res.call.status });
  });

  app.get("/internal/health", async () => ({ ok: true }));
}
