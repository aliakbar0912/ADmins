-- MAUS AI initial schema. All timestamps are epoch milliseconds (bigint).
-- App-specific state only: OpenMausBot remains the source of truth for agents,
-- transcripts and approvals. Mirrors here exist for dashboards and search speed.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  role          TEXT NOT NULL DEFAULT 'owner',
  password_hash TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  platform         TEXT NOT NULL,            -- ios | web
  pairing_tag      TEXT NOT NULL UNIQUE,
  status           TEXT NOT NULL DEFAULT 'active',
  push_alert_token TEXT,
  push_voip_token  TEXT,
  push_env         TEXT,
  push_kinds       JSONB NOT NULL DEFAULT '[]',
  last_seen_at     BIGINT,
  created_at       BIGINT NOT NULL,
  revoked_at       BIGINT
);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  device_id    TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  family_id    TEXT NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  expires_at   BIGINT NOT NULL,
  rotated_at   BIGINT,
  revoked_at   BIGINT,
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_device_idx ON sessions(device_id);
CREATE INDEX IF NOT EXISTS sessions_family_idx ON sessions(family_id);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code        TEXT PRIMARY KEY,
  expires_at  BIGINT NOT NULL,
  used_at     BIGINT,
  attempts    INT NOT NULL DEFAULT 0,
  created_at  BIGINT NOT NULL
);

-- Mirror of OpenMausBot fleet (WireBot subset). Refreshed from /api/bots + SSE.
CREATE TABLE IF NOT EXISTS agent_mirror (
  id                  TEXT PRIMARY KEY,      -- OMB bot id
  name                TEXT NOT NULL,
  title               TEXT NOT NULL DEFAULT '',
  description         TEXT NOT NULL DEFAULT '',
  avatar_url          TEXT,
  color               TEXT,
  activity            TEXT,
  busy                BOOLEAN DEFAULT false,
  unread              BOOLEAN DEFAULT false,
  model               JSONB,
  thread_id           TEXT,
  voice               TEXT,
  live_voice          TEXT,
  approval_mode       TEXT,
  notifications       BOOLEAN DEFAULT true,
  soul                TEXT,
  last_interaction_at BIGINT,
  raw                 JSONB NOT NULL DEFAULT '{}',
  synced_at           BIGINT NOT NULL
);

-- Mirror of conversations for dashboard previews.
CREATE TABLE IF NOT EXISTS conversation_mirror (
  thread_id            TEXT PRIMARY KEY,
  agent_id             TEXT,
  title                TEXT NOT NULL DEFAULT '',
  unread               BOOLEAN DEFAULT false,
  last_message_preview TEXT,
  last_message_at      BIGINT,
  updated_at           BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_agent_idx ON conversation_mirror(agent_id);

CREATE TABLE IF NOT EXISTS calls (
  id               TEXT PRIMARY KEY,
  agent_id         TEXT,
  agent_name       TEXT,
  agent_avatar_url TEXT,
  direction        TEXT NOT NULL,             -- outgoing | incoming
  mode             TEXT NOT NULL,             -- native | bridge | livekit
  status           TEXT NOT NULL,             -- ringing | active | ended | missed | declined | failed
  started_at       BIGINT NOT NULL,
  answered_at      BIGINT,
  ended_at         BIGINT,
  duration_sec     INT,
  end_reason       TEXT,
  session          JSONB,                     -- OMB live-session payload (native mode)
  room             JSONB                      -- LiveKit room info (livekit mode)
);
CREATE INDEX IF NOT EXISTS calls_agent_idx ON calls(agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS calls_status_idx ON calls(status);

CREATE TABLE IF NOT EXISTS call_events (
  id      BIGSERIAL PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  at      BIGINT NOT NULL,
  type    TEXT NOT NULL,
  detail  JSONB
);
CREATE INDEX IF NOT EXISTS call_events_call_idx ON call_events(call_id);

CREATE TABLE IF NOT EXISTS call_transcript (
  id      BIGSERIAL PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  at      BIGINT NOT NULL,
  role    TEXT NOT NULL,                      -- user | agent
  text    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS call_transcript_call_idx ON call_transcript(call_id);

CREATE TABLE IF NOT EXISTS call_settings (
  agent_id         TEXT PRIMARY KEY,
  allowed          BOOLEAN NOT NULL DEFAULT true,
  quiet_start      TEXT,                      -- "HH:MM" inclusive
  quiet_end        TEXT,                      -- "HH:MM" exclusive; equal means no quiet window
  max_duration_sec INT NOT NULL DEFAULT 1800,
  modes            JSONB,                     -- ["native","bridge","livekit"] subset; null = all
  retry            JSONB,                     -- { maxAttempts, backoffMin }
  updated_at       BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_configs (
  id           TEXT PRIMARY KEY DEFAULT 'default',
  mode         TEXT NOT NULL DEFAULT 'native',
  stt_provider TEXT NOT NULL DEFAULT 'deepgram',
  tts_provider TEXT NOT NULL DEFAULT 'elevenlabs',
  language     TEXT NOT NULL DEFAULT 'en',
  updated_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,                   -- approval | question | done | call | system
  title      TEXT NOT NULL,
  body       TEXT,
  thread_id  TEXT,
  agent_id   TEXT,
  read       BOOLEAN NOT NULL DEFAULT false,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_created_idx ON notifications(created_at DESC);

CREATE TABLE IF NOT EXISTS automations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  trigger     JSONB NOT NULL,                 -- { type: schedule|webhook|event, cron?, event?, agentId? }
  action      JSONB NOT NULL,                 -- { type: agent_message|call_request, agentId, text? }
  secret      TEXT NOT NULL,
  last_run_at BIGINT,
  next_run_at BIGINT,
  run_count   INT NOT NULL DEFAULT 0,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id            TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  started_at    BIGINT NOT NULL,
  finished_at   BIGINT,
  status        TEXT NOT NULL,                -- running | ok | error
  detail        JSONB
);
CREATE INDEX IF NOT EXISTS automation_runs_idx ON automation_runs(automation_id, started_at DESC);

CREATE TABLE IF NOT EXISTS server_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id     BIGSERIAL PRIMARY KEY,
  ts     BIGINT NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail JSONB
);
CREATE INDEX IF NOT EXISTS audit_ts_idx ON audit_logs(ts DESC);
