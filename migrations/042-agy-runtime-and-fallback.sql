-- Support Google Antigravity (agy:acp) runtime sessions, inbound runtime
-- selections, 3-way provider health/manual overrides, and 3-way session
-- fallback state.

-- 1. agent_runtime_sessions
CREATE TABLE agent_runtime_sessions_v42 (
  session_key TEXT NOT NULL,
  namespace TEXT NOT NULL
    CHECK(namespace IN ('claude:inline', 'claude:channels', 'codex:app-server', 'agy:acp')),
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'agy')),
  provider_session_id TEXT NOT NULL,
  app_server_session_id TEXT,
  agent TEXT,
  cwd TEXT,
  model TEXT,
  effort TEXT,
  pm_backend TEXT,
  created_ts INTEGER NOT NULL,
  last_active_ts INTEGER NOT NULL,
  generation_id TEXT,
  spawn_profile_id TEXT,
  PRIMARY KEY(session_key, namespace)
);

INSERT INTO agent_runtime_sessions_v42 (
  session_key, namespace, provider, provider_session_id,
  app_server_session_id, agent, cwd, model, effort, pm_backend,
  created_ts, last_active_ts, generation_id, spawn_profile_id
)
SELECT
  session_key, namespace, provider, provider_session_id,
  app_server_session_id, agent, cwd, model, effort, pm_backend,
  created_ts, last_active_ts, generation_id, spawn_profile_id
FROM agent_runtime_sessions;

DROP TABLE agent_runtime_sessions;
ALTER TABLE agent_runtime_sessions_v42 RENAME TO agent_runtime_sessions;

CREATE INDEX idx_agent_runtime_sessions_provider
  ON agent_runtime_sessions(provider, namespace, last_active_ts DESC);
CREATE UNIQUE INDEX idx_agent_runtime_sessions_generation_id
  ON agent_runtime_sessions(generation_id);

-- 2. inbound_runtime_selections
CREATE TABLE inbound_runtime_selections_v42 (
  bot_name TEXT NOT NULL,
  telegram_chat_id TEXT NOT NULL,
  telegram_message_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'agy')),
  selected_ts INTEGER NOT NULL,
  fallback_from_provider TEXT CHECK(fallback_from_provider IN ('claude', 'codex', 'agy')),
  fallback_ts INTEGER,
  PRIMARY KEY(bot_name, telegram_chat_id, telegram_message_id)
);

INSERT INTO inbound_runtime_selections_v42 (
  bot_name, telegram_chat_id, telegram_message_id,
  session_key, provider, selected_ts,
  fallback_from_provider, fallback_ts
)
SELECT
  bot_name, telegram_chat_id, telegram_message_id,
  session_key, provider, selected_ts,
  fallback_from_provider, fallback_ts
FROM inbound_runtime_selections;

DROP TABLE inbound_runtime_selections;
ALTER TABLE inbound_runtime_selections_v42 RENAME TO inbound_runtime_selections;

CREATE INDEX idx_inbound_runtime_session
  ON inbound_runtime_selections(session_key, provider, selected_ts);

-- 3. session_fallback_state
CREATE TABLE session_fallback_state_v42 (
  session_key TEXT PRIMARY KEY,
  last_completed_provider TEXT CHECK(last_completed_provider IN ('claude', 'codex', 'agy')),
  last_claude_turn_ts INTEGER,
  last_codex_turn_ts INTEGER,
  last_agy_turn_ts INTEGER,
  notified_mode TEXT NOT NULL DEFAULT 'primary' CHECK(notified_mode IN ('primary', 'fallback')),
  active_fallback_provider TEXT CHECK(active_fallback_provider IN ('claude', 'codex', 'agy')),
  updated_ts INTEGER NOT NULL
);

INSERT INTO session_fallback_state_v42 (
  session_key, last_completed_provider, last_claude_turn_ts,
  last_codex_turn_ts, last_agy_turn_ts, notified_mode,
  active_fallback_provider, updated_ts
)
SELECT
  session_key,
  last_completed_provider,
  last_claude_turn_ts,
  last_codex_turn_ts,
  NULL,
  notified_mode,
  CASE WHEN notified_mode = 'fallback' THEN last_completed_provider ELSE NULL END,
  updated_ts
FROM session_fallback_state;

DROP TABLE session_fallback_state;
ALTER TABLE session_fallback_state_v42 RENAME TO session_fallback_state;

-- 4. provider_health
CREATE TABLE provider_health_v42 (
  provider TEXT PRIMARY KEY CHECK(provider IN ('claude', 'codex', 'agy')),
  state TEXT NOT NULL CHECK(state IN ('healthy', 'degraded')),
  reason TEXT,
  degraded_at INTEGER,
  recovered_at INTEGER,
  next_probe_at INTEGER,
  probe_interval_ms INTEGER,
  manual_override TEXT CHECK(manual_override IN ('force_target', 'disable_fallback')),
  updated_ts INTEGER NOT NULL
);

-- Copy existing rows first (clearing legacy 'force_fallback', preserving 'disable_fallback').
INSERT INTO provider_health_v42 (
  provider, state, reason, degraded_at, recovered_at,
  next_probe_at, probe_interval_ms, manual_override, updated_ts
)
SELECT
  provider,
  state,
  reason,
  degraded_at,
  recovered_at,
  next_probe_at,
  probe_interval_ms,
  CASE WHEN manual_override = 'disable_fallback' THEN 'disable_fallback' ELSE NULL END,
  updated_ts
FROM provider_health;

-- Translate legacy 2-provider 'force_fallback' to explicit target 'force_target':
--   claude='force_fallback' -> force codex
--   codex='force_fallback'  -> force claude
INSERT INTO provider_health_v42 (
  provider, state, reason, degraded_at, recovered_at,
  next_probe_at, probe_interval_ms, manual_override, updated_ts
)
SELECT
  'codex', 'healthy', NULL, NULL, NULL, NULL, probe_interval_ms, 'force_target', updated_ts
FROM provider_health
WHERE provider = 'claude' AND manual_override = 'force_fallback'
ON CONFLICT(provider) DO UPDATE SET
  manual_override = 'force_target',
  updated_ts = excluded.updated_ts;

INSERT INTO provider_health_v42 (
  provider, state, reason, degraded_at, recovered_at,
  next_probe_at, probe_interval_ms, manual_override, updated_ts
)
SELECT
  'claude', 'healthy', NULL, NULL, NULL, NULL, probe_interval_ms, 'force_target', updated_ts
FROM provider_health
WHERE provider = 'codex' AND manual_override = 'force_fallback'
  AND NOT EXISTS (
    SELECT 1 FROM provider_health WHERE provider = 'claude' AND manual_override = 'force_fallback'
  )
ON CONFLICT(provider) DO UPDATE SET
  manual_override = 'force_target',
  updated_ts = excluded.updated_ts;

-- If /fallback off was active on 041 (and not superseded by a legacy force_fallback),
-- propagate disable_fallback to 'agy' too.
INSERT INTO provider_health_v42 (
  provider, state, reason, degraded_at, recovered_at,
  next_probe_at, probe_interval_ms, manual_override, updated_ts
)
SELECT
  'agy', 'healthy', NULL, NULL, NULL, NULL, probe_interval_ms, 'disable_fallback', updated_ts
FROM provider_health
WHERE manual_override = 'disable_fallback'
  AND NOT EXISTS (
    SELECT 1 FROM provider_health WHERE manual_override = 'force_fallback'
  )
LIMIT 1
ON CONFLICT(provider) DO UPDATE SET
  manual_override = 'disable_fallback',
  updated_ts = excluded.updated_ts;

DROP TABLE provider_health;
ALTER TABLE provider_health_v42 RENAME TO provider_health;
