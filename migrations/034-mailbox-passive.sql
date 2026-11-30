ALTER TABLE mailbox_messages
  ADD COLUMN delivery TEXT NOT NULL DEFAULT 'wake'
  CHECK (delivery IN ('wake', 'passive'));

CREATE TABLE mailbox_passive_queue (
  message_id   TEXT PRIMARY KEY REFERENCES mailbox_messages(id),
  bot_name     TEXT NOT NULL,
  route_id     TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending', 'in_flight', 'delivered', 'expired')),
  claim_owner  TEXT,
  claimed_at   INTEGER,
  delivered_at INTEGER,
  created_at   INTEGER NOT NULL
);

CREATE INDEX mailbox_passive_pending_idx
  ON mailbox_passive_queue (bot_name, route_id, state, created_at);

CREATE INDEX mailbox_passive_claim_idx
  ON mailbox_passive_queue (bot_name, claim_owner)
  WHERE state = 'in_flight';
