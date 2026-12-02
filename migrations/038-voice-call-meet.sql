-- Shumabit in Google Meet (docs/meet-bot-spec.md): a meeting is a voice
-- call row with kind 'meet', so caps, task numbering, results and the end
-- job work as for calls.
--
-- kind is 'talk' (a /talk call) or 'meet'. A meet row starts as status
-- 'requested' (written by /meet or by the calendar reader) under a
-- placeholder call_id 'req:<request_id>' that matches no call key; the talk
-- service claims it once (IPC meet_claim), which sets the real call key and
-- 'active'. 'stopping' asks the talk service to make the bot leave; its
-- call_end then ends the row. request_id is a random handle, not a
-- credential. meet_url is the plain Meet link, bot_id Recall's bot id, mode
-- 'chat' | 'listen' | 'talk'. tasks_allowed and mode_locked are 0 for a
-- calendar meeting whose organizer is not a starter (listen only, no
-- tasks). event_key is the calendar event's id and start, unique when set,
-- so one event is joined once.
ALTER TABLE voice_calls ADD COLUMN kind TEXT NOT NULL DEFAULT 'talk';
ALTER TABLE voice_calls ADD COLUMN request_id TEXT;
ALTER TABLE voice_calls ADD COLUMN meet_url TEXT;
ALTER TABLE voice_calls ADD COLUMN bot_id TEXT;
ALTER TABLE voice_calls ADD COLUMN mode TEXT;
ALTER TABLE voice_calls ADD COLUMN tasks_allowed INTEGER NOT NULL DEFAULT 1;
ALTER TABLE voice_calls ADD COLUMN mode_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE voice_calls ADD COLUMN event_key TEXT;
CREATE UNIQUE INDEX idx_voice_calls_request ON voice_calls(request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX idx_voice_calls_event ON voice_calls(event_key) WHERE event_key IS NOT NULL;
CREATE INDEX idx_voice_calls_kind_status ON voice_calls(kind, status);
