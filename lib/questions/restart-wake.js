'use strict';

/**
 * Boot: wake every session a restart cut off mid-ask (rows the previous
 * daemon marked wake_owed). Each wake resumes the session and puts the ask's
 * {cancelled, reason: 'restart', answers} result into it as a message, once.
 *
 *   handlers         — question handlers (listRestartWakes, deliverRestartWake,
 *                      skipRestartWake).
 *   spawn            — async (sessionKey) → process with fireUserMessage(text).
 *   hasSavedSession  — (sessionKey) → whether a Claude conversation is saved
 *                      to resume. Without one the spawn would start a blank
 *                      session that knows nothing of the ask, so the wake is
 *                      dropped instead.
 *   recoveryTasksFor — (sessionKey) → the clean-resume claims running for that
 *                      session; the wake waits for them so the two never race
 *                      a spawn.
 *
 * Returns one promise per scheduled wake; each resolves and never rejects.
 */
function scheduleRestartWakes({
  handlers,
  spawn,
  hasSavedSession,
  recoveryTasksFor = () => null,
  logger = console,
}) {
  const fire = async (sessionKey, text) => {
    const entry = await spawn(sessionKey);
    return typeof entry?.fireUserMessage === 'function' && entry.fireUserMessage(text) === true;
  };
  const scheduled = [];
  for (const row of handlers.listRestartWakes()) {
    if (!hasSavedSession(row.session_key)) {
      handlers.skipRestartWake(row, 'no-saved-session');
      continue;
    }
    const wake = () => handlers.deliverRestartWake(row, fire);
    const tasks = recoveryTasksFor(row.session_key);
    scheduled.push((tasks?.length ? Promise.allSettled(tasks).then(wake) : wake())
      .catch((err) => { logger.error?.(`[question-restart-wake] ${row.session_key}: ${err.message}`); }));
  }
  return scheduled;
}

module.exports = { scheduleRestartWakes };
