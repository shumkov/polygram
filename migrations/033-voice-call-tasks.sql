-- Live voice calls, Phase 1: real tasks and the transcript.
--
-- From this schema on, voice_calls.call_id holds the call key, the first 128
-- bits of SHA-256(callId) in base64url, never the callId itself: the callId
-- is the talk service's credential for the call, and agent sessions running
-- as the daemon's user can read this database. Rows written by schema 32
-- (Phase 0 test calls) keep their raw ids and match nothing.
--
-- start_token_hash is the SHA-256 (hex) of the start token that opened the
-- call. It is unique when set, so one /talk link opens one call: a token
-- replayed within its 10 minutes is refused.
--
-- finalized_at is set once, when the call's transcript has been posted (IPC
-- call_end). It is separate from status: a call that a newer call of the
-- same user already ended still gets its transcript posted.
--
-- voice_call_tasks has one row per task the call handed to the chat's agent.
-- task_no is the talk service's number for the task (task_count is the
-- highest so far); the task's external job is
-- `voice-call:<call_id>:<task_no>`. outcome ('done', 'failed' or 'lost') and
-- result (the speech form of the agent's answer, possibly empty) are written
-- once the job's turn settles, so a result survives a daemon restart until
-- the talk service reads it.
ALTER TABLE voice_calls ADD COLUMN start_token_hash TEXT;
ALTER TABLE voice_calls ADD COLUMN finalized_at INTEGER;
CREATE UNIQUE INDEX idx_voice_calls_start_token ON voice_calls(start_token_hash)
  WHERE start_token_hash IS NOT NULL;

CREATE TABLE voice_call_tasks (
  call_id TEXT NOT NULL REFERENCES voice_calls(call_id),
  task_no INTEGER NOT NULL,
  outcome TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  PRIMARY KEY (call_id, task_no)
);
