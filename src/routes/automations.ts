import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth, authOf } from "../auth.js";
import { listAutomations, createAutomation, updateAutomation, deleteAutomation, runAutomation, getAutomation, automationRuns } from "../automations.js";
import { audit } from "../audit.js";

const triggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("schedule"), cron: z.string().min(9).max(100).optional(), everyMinutes: z.number().int().min(1).max(1440).optional() }),
  z.object({ type: z.literal("webhook") }),
  z.object({ type: z.literal("event"), event: z.string().min(1).max(60), agentId: z.string().optional() }),
]);
const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agent_message"), agentId: z.string(), text: z.string().min(1).max(8000) }),
  z.object({ type: z.literal("call_request"), agentId: z.string(), text: z.string().max(200).optional() }),
]);

export default async function automationRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/api/automations", async () => {
    const rows = await listAutomations();
    return rows.map((a) => ({ ...a, webhookPath: `/api/automations/${a.id}/webhook` }));
  });

  app.post("/api/automations", async (req, reply) => {
    const body = z.object({ name: z.string().min(1).max(80), enabled: z.boolean().optional(), trigger: triggerSchema, action: actionSchema }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: body.error.issues[0]?.message ?? "invalid body" } });
    if (body.data.trigger.type === "schedule" && !body.data.trigger.cron && !body.data.trigger.everyMinutes) {
      return reply.code(400).send({ error: { code: "bad_request", message: "schedule trigger needs cron or everyMinutes" } });
    }
    const row = await createAutomation(body.data);
    return reply.code(201).send(row);
  });

  app.patch("/api/automations/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ name: z.string().min(1).max(80).optional(), enabled: z.boolean().optional(), trigger: triggerSchema.optional(), action: actionSchema.optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "bad_request", message: "invalid body" } });
    const row = await updateAutomation(id, body.data);
    if (!row) return reply.code(404).send({ error: { code: "not_found", message: "automation not found" } });
    return row;
  });

  app.delete("/api/automations/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = await deleteAutomation(id);
    return ok ? reply.code(204).send() : reply.code(404).send({ error: { code: "not_found", message: "automation not found" } });
  });

  app.post("/api/automations/:id/run", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await getAutomation(id);
    if (!row) return reply.code(404).send({ error: { code: "not_found", message: "automation not found" } });
    const result = await runAutomation(row, "manual");
    await audit(authOf(req).sub, "automation.run", id, result);
    return reply.code(result.ok ? 200 : 422).send(result);
  });

  app.get("/api/automations/:id/runs", async (req) => {
    const { id } = req.params as { id: string };
    const limit = Math.min(50, Number((req.query as { limit?: string }).limit ?? 20));
    return { runs: await automationRuns(id, limit) };
  });
}

/** Webhook trigger route is UNAUTHENTICATED (secret-in-URL instead) and must
 * live outside the auth preHandler scope. Called by OpenMausBot webhook
 * triggers or any external system holding the automation secret. */
export async function automationWebhookRoutes(app: FastifyInstance) {
  app.post("/api/automations/:id/webhook", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = (req.query as { secret?: string }).secret;
    const row = await getAutomation(id);
    if (!row || row.trigger.type !== "webhook") return reply.code(404).send({ error: { code: "not_found", message: "no webhook automation" } });
    if (!q || q !== row.secret) return reply.code(401).send({ error: { code: "bad_secret", message: "invalid secret" } });
    const result = await runAutomation(row, "webhook");
    return reply.code(result.ok ? 200 : 422).send(result);
  });
}
