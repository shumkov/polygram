-- Live voice calls started from the Telegram Mini App (/talk). One row per
-- call, written when the daemon accepts the call, so a daemon restart in the
-- middle of a call loses nothing.
--
-- call_id is 128 random bits (base64url) and is the permission check on every
-- talk-service request for the call. thread_id is the forum topic, NULL for a
-- private chat or a forum's General. user_id is the caller's Telegram id.
-- status is 'active' or 'ended'; end_reason says why a call ended (a newer
-- call of the same user supersedes an active one). task_count counts the
-- tasks the call handed to the agent.
CREATE TABLE voice_calls (
  call_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  thread_id TEXT,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_reason TEXT,
  task_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_voice_calls_user_status ON voice_calls(user_id, status);
