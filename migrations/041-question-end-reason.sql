-- Why a question ended early (restart, replaced, timeout, expired, cancelled),
-- and whether its session is still owed a wake after a restart. A restart
-- cancels an open ask without answering the retiring process; the next daemon
-- wakes the resumed session with the ask's result, once.
ALTER TABLE pending_questions ADD COLUMN end_reason TEXT;
ALTER TABLE pending_questions ADD COLUMN wake_owed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_pq_wake ON pending_questions(bot_name) WHERE wake_owed = 1;
