import { z } from "zod";

/** Runtime configuration. Everything comes from the environment; nothing is
 * hard-coded to any machine. Required keys are validated at boot. */
const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z
    .string()
    .default("postgres://maus:maus@127.0.0.1:5432/maus"),
  REDIS_URL: z.string().optional(), // optional; without it the scheduler runs in-process
  /** 32-byte hex or any long secret; used for AES-256-GCM encryption of stored provider keys. */
  ENCRYPTION_KEY: z.string().min(16).default("maus-dev-encryption-key-change-me"),
  JWT_SECRET: z.string().min(16).default("maus-dev-jwt-secret-change-me-please"),
  /** OpenMausBot harness. Loopback by default: the harness must never be exposed publicly. */
  OPENMAUSBOT_BASE_URL: z.string().default("http://127.0.0.1:8799"),
  OPENMAUSBOT_TOKEN: z.string().optional(),
  OPENMAUSBOT_WEBHOOK_SECRET: z.string().optional(), // shared secret for /internal routes called by OMB webhooks
  PUBLIC_URL: z.string().optional(), // e.g. https://maus.example.com — advertised to clients
  APNS_KEY_ID: z.string().optional(),
  APNS_TEAM_ID: z.string().optional(),
  APNS_PRIVATE_KEY: z.string().optional(), // PEM .p8 contents
  APNS_BUNDLE_ID: z.string().optional(),
  APNS_ENVIRONMENT: z.enum(["production", "sandbox"]).default("production"),
  LIVEKIT_URL: z.string().optional(), // wss://livekit.example.com
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  DEEPGRAM_API_KEY: z.string().optional(),
  ELEVENLABS_API_KEY: z.string().optional(),
  FISH_API_KEY: z.string().optional(),
  CARTESIA_API_KEY: z.string().optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
});

export type Config = z.infer<typeof schema>;

export const config: Config = schema.parse(process.env);

export const flags = {
  livekit: Boolean(config.LIVEKIT_URL && config.LIVEKIT_API_KEY && config.LIVEKIT_API_SECRET),
  deepgram: Boolean(config.DEEPGRAM_API_KEY),
  elevenlabs: Boolean(config.ELEVENLABS_API_KEY),
  fish: Boolean(config.FISH_API_KEY),
  cartesia: Boolean(config.CARTESIA_API_KEY),
  apns: Boolean(config.APNS_KEY_ID && config.APNS_TEAM_ID && config.APNS_PRIVATE_KEY && config.APNS_BUNDLE_ID),
  ombToken: Boolean(config.OPENMAUSBOT_TOKEN),
};
