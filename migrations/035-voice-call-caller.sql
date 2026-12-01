-- Live voice calls in groups: the caller's name as Telegram gave it.
--
-- A call's tasks reach the agent the way a typed message does, with the
-- caller in the <channel> header (user, user_id). user_id was already on the
-- row; caller_name is the name for `user`: the verified initData's
-- first_name, else its username, as polygram takes a message's sender name.
-- NULL for calls from before this column; an older polygram runs on it
-- unchanged.
ALTER TABLE voice_calls ADD COLUMN caller_name TEXT;
