/**
 * The chat context a live voice call starts with.
 *
 * The talker in a call knows nothing but what the talk service puts in its
 * prompt. `call_validate` hands it the last messages of the call's chat or
 * topic once, at the start, so "the order from yesterday" means something.
 * The rows come from the transcript store with the topic scope a per-topic
 * session uses (a forum's General is thread_id IS NULL, never the whole
 * forum), one line each, secrets masked again (rows are masked when stored;
 * the talker's text goes to a third-party model), with a total cap.
 */

'use strict';

const history = require('../history');
const { sanitizeForDurableWrite } = require('../secret-detect');

const DEFAULT_LIMIT = 30;
const DEFAULT_SINCE = '7d';
const MAX_LINE_CHARS = 600;
const MAX_CONTEXT_CHARS = 24 * 1024;

function lineOf(row, callerId) {
  const text = String(row.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const ts = new Date(row.ts).toISOString().replace('T', ' ').slice(0, 16);
  // The mark below is the daemon's: no one can put it in their own name.
  const name = String(row.direction === 'in' ? (row.user || row.user_id || 'user') : (row.user || row.bot_name || 'bot'))
    .replace(/\(\s*caller\s*\)/gi, '').replace(/\s+/g, ' ').trim().slice(0, 64) || 'user';
  // In a group another member may share the caller's name: the caller's
  // own lines are marked by their user id.
  const own = callerId != null && row.direction === 'in' && row.user_id != null && String(row.user_id) === String(callerId);
  const who = own ? `${name} (caller)` : name;
  const clipped = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS - 1)}…` : text;
  return sanitizeForDurableWrite(`[${ts} UTC] ${who}: ${clipped}`).text;
}

/**
 * @param {object} db         lib/db.js wrapper
 * @param {object} place
 * @param {string} place.chatId
 * @param {?string} place.threadId
 * @param {object} [opts]
 * @param {?string} [opts.callerId]  the caller's user id, whose lines are marked "(caller)"
 * @returns {string} oldest line first; '' when the chat has no recent text
 */
function buildCallContext(db, { chatId, threadId = null }, { limit = DEFAULT_LIMIT, since = DEFAULT_SINCE, callerId = null } = {}) {
  const rows = history.recent(db, { chatId, threadId, scopeThread: true, limit, since });
  const lines = rows.map((row) => lineOf(row, callerId)).filter(Boolean);
  // Over the cap, the oldest lines go first: the latest ones matter most.
  let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
  while (lines.length && total > MAX_CONTEXT_CHARS) total -= lines.shift().length + 1;
  return lines.join('\n');
}

module.exports = { buildCallContext, MAX_CONTEXT_CHARS };
