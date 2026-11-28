import { config } from "./config.js";
import { log } from "./log.js";
import { buildApp } from "./app.js";
import { migrate } from "./migrate.js";
import { bus } from "./bus.js";
import { omb } from "./omb/client.js";
import { ombSse } from "./omb/sse.js";
import { syncFleet } from "./omb/sync.js";
import { setPushHook } from "./notifications.js";
import { sendAlertPush } from "./push/apns.js";
import { startScheduler, stopScheduler } from "./automations.js";
import { sweepMissedCalls } from "./voice/store.js";

async function main() {
  const app = await buildApp();
  await migrate();

  setPushHook(async (n) => {
    if (n.kind === "approval" || n.kind === "question" || n.kind === "done" || n.kind === "call") {
      await sendAlertPush({ kind: n.kind === "call" ? "call" : n.kind, title: n.title, body: n.body, threadId: n.threadId, agentId: n.agentId });
    }
  });

  const fleetSync = setInterval(async () => {
    try {
      const count = await syncFleet(() => omb.bots());
      log.debug({ count }, "fleet synced");
    } catch (err) {
      log.debug({ err: String(err) }, "fleet sync failed (harness unreachable?)");
    }
  }, 30_000);
  const missedSweep = setInterval(() => void sweepMissedCalls().catch(() => {}), 20_000);

  try {
    await syncFleet(() => omb.bots());
  } catch (err) {
    log.warn({ err: String(err) }, "initial fleet sync failed — is OpenMausBot running?");
  }
  ombSse.start();
  await startScheduler();

  await app.listen({ port: config.PORT, host: config.HOST });
  log.info({ port: config.PORT, omb: config.OPENMAUSBOT_BASE_URL }, "MAUS AI server up");

  const shutdown = async (signal: string) => {
    log.info({ signal }, "shutting down");
    ombSse.stop();
    clearInterval(fleetSync);
    clearInterval(missedSweep);
    stopScheduler();
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void main().catch((err) => {
  log.error({ err: String(err) }, "fatal boot error");
  process.exit(1);
});
