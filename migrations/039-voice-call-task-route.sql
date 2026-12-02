-- A voice call task's route (docs/voice-call-roles-spec.md, "Phase 2"): the
-- implicit route `session:<sessionKey>` its job was submitted to, the call's
-- home or a role's topic. call_status and the header trust boundary read it;
-- a task number is never reused for another route. NULL on rows from before
-- this migration, which went to the home.
ALTER TABLE voice_call_tasks ADD COLUMN route_id TEXT;
