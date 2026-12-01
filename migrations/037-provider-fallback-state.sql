CREATE TABLE IF NOT EXISTS session_fallback_state (
  session_key TEXT PRIMARY KEY,
  last_completed_provider TEXT CHECK(last_completed_provider IN ('claude', 'codex')),
  last_claude_turn_ts INTEGER,
  last_codex_turn_ts INTEGER,
  notified_mode TEXT NOT NULL DEFAULT 'primary' CHECK(notified_mode IN ('primary', 'fallback')),
  updated_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_health (
  provider TEXT PRIMARY KEY CHECK(provider IN ('claude', 'codex')),
  state TEXT NOT NULL CHECK(state IN ('healthy', 'degraded')),
  reason TEXT,
  degraded_at INTEGER,
  recovered_at INTEGER,
  next_probe_at INTEGER,
  probe_interval_ms INTEGER,
  manual_override TEXT CHECK(manual_override IN ('force_fallback', 'disable_fallback')),
  updated_ts INTEGER NOT NULL
);

ALTER TABLE inbound_runtime_selections ADD COLUMN fallback_from_provider TEXT CHECK(fallback_from_provider IN ('claude', 'codex'));
ALTER TABLE inbound_runtime_selections ADD COLUMN fallback_ts INTEGER;
ALTER TABLE external_jobs ADD COLUMN fallback_replayed INTEGER NOT NULL DEFAULT 0;
