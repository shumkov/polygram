-- Per-session Codex ownership leases, replacing the daemon-wide singleton lease.
-- Each session_key may hold at most one active or quarantined Codex generation.

CREATE TABLE codex_session_leases (
  session_key TEXT PRIMARY KEY NOT NULL,
  generation_id TEXT UNIQUE REFERENCES codex_generations(generation_id)
    ON DELETE SET NULL,
  stable_host_id TEXT NOT NULL,
  boot_session_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('clear', 'active', 'quarantined')),
  quarantine_reason TEXT,
  acquired_ts INTEGER,
  updated_ts INTEGER NOT NULL,
  released_ts INTEGER
);

CREATE INDEX idx_codex_session_leases_status
  ON codex_session_leases(status, updated_ts);

-- Preserve any live or quarantined daemon lease row by binding it to its
-- generation's session_key. An orphaned active/quarantined row resolves to NULL
-- session_key and intentionally aborts the migration via the NOT NULL constraint.
INSERT INTO codex_session_leases (
  session_key, generation_id, stable_host_id, boot_session_id,
  status, quarantine_reason, acquired_ts, updated_ts, released_ts
)
SELECT
  (SELECT g.session_key FROM codex_generations g WHERE g.generation_id = l.generation_id),
  l.generation_id,
  l.stable_host_id,
  l.boot_session_id,
  l.status,
  l.quarantine_reason,
  l.acquired_ts,
  l.updated_ts,
  l.released_ts
FROM codex_daemon_lease l
WHERE l.status IN ('active', 'quarantined');

DROP TABLE codex_daemon_lease;
