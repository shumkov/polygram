/**
 * Read-only query helpers against polygram transcript DB.
 *
 * All functions take an opened DB wrapper (from `lib/db.js` or a read-only
 * handle). Bot-scope isolation is enforced here: pass `allowedChatIds` and
 * no result will leak outside that list.
 */

const HARD_LIMIT = 500;

function clampLimit(limit, defaultLimit = 20) {
  const n = Number(limit) || defaultLimit;
  if (n < 1) return 1;
  if (n > HARD_LIMIT) return HARD_LIMIT;
  return Math.floor(n);
}

function parseSinceMs(since) {
  if (!since) return null;
  const m = String(since).match(/^(\d+)\s*(h|d|m)?$/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = (m[2] || 'd').toLowerCase();
  const ms = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 86_400_000;
  return n * ms;
}

// Scope semantics:
//   allowedChatIds === null        → scope disabled (admin/global)
//   allowedChatIds === []          → deny all (bot owns no chats yet)
//   allowedChatIds === [id, ...]   → restrict to those chats
// Empty array must NOT be conflated with null, or a newly-configured bot
// with no chats yet would see the entire transcript.
function withChatScope(sql, params, allowedChatIds, column = 'chat_id') {
  if (allowedChatIds === null || allowedChatIds === undefined) return { sql, params };
  const joiner = /where/i.test(sql) ? ' AND' : ' WHERE';
  if (allowedChatIds.length === 0) {
    return { sql: `${sql}${joiner} 1=0`, params };
  }
  const placeholders = allowedChatIds.map(() => '?').join(',');
  return {
    sql: `${sql}${joiner} ${column} IN (${placeholders})`,
    params: [...params, ...allowedChatIds.map(String)],
  };
}

// Thread scope for a session bound to one topic:
//   threadScope === undefined → no thread restriction
//   threadScope === null      → only rows with no thread (a General topic)
//   threadScope === 'id'      → only that thread's rows
function withThreadScope(sql, params, threadScope, column = 'thread_id') {
  if (threadScope === undefined) return { sql, params };
  const joiner = /where/i.test(sql) ? ' AND' : ' WHERE';
  if (threadScope === null) return { sql: `${sql}${joiner} ${column} IS NULL`, params };
  return { sql: `${sql}${joiner} ${column} = ?`, params: [...params, String(threadScope)] };
}

/**
 * FTS5 input sanitizer. Wraps each whitespace-separated token in double
 * quotes so special operators (AND/OR/NEAR/*) become literals.
 */
function fts5Escape(query) {
  return String(query || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => '"' + t.replace(/"/g, '""') + '"')
    .join(' ');
}

function withNotificationStatus(db, rows) {
  // Archived databases predate the optional notification transport.
  if (!db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recorded_notifications'").get()) return rows;
  const statement = db.raw.prepare('SELECT n.id,n.source_id,n.event_id,n.delivery_state,n.delivery_error,n.processed_request_id,j.state execution_state,j.report_state FROM recorded_notifications n LEFT JOIN external_jobs j ON j.bot_name=n.bot_name AND j.session_key=n.session_key AND j.request_id=n.processed_request_id WHERE n.message_id=?');
  return rows.map((row) => {
    const notification = statement.get(row.id);
    return notification ? { ...row, notification: { id: notification.id, sourceId: notification.source_id, eventId: notification.event_id, deliveryState: notification.delivery_state, deliveryError: notification.delivery_error, requestId: notification.processed_request_id, executionState: notification.execution_state, reportState: notification.report_state } } : row;
  });
}

function recent(db, { chatId, threadId = null, scopeThread = false, limit = 20, since = null, afterTs = null, includeOutbound = true, allowedChatIds = null } = {}) {
  const clamped = clampLimit(limit);
  let sql = 'SELECT * FROM messages WHERE chat_id = ?';
  const params = [String(chatId)];
  if (threadId) { sql += ' AND thread_id = ?'; params.push(String(threadId)); }
  // scopeThread: a per-topic (isolateTopics) session must see ONLY its own thread —
  // and a null thread means the General topic, i.e. thread_id IS NULL, NOT "all
  // threads". Without this the General topic preloads the whole chat and bleeds
  // other topics' context (2026-06-09 cross-topic incident). The history-skill CLI
  // keeps the old "null threadId = all threads" default (scopeThread=false).
  else if (scopeThread) { sql += ' AND thread_id IS NULL'; }
  if (!includeOutbound) sql += ` AND direction = 'in'`;
  const sinceMs = parseSinceMs(since);
  if (sinceMs) { sql += ' AND ts >= ?'; params.push(Date.now() - sinceMs); }
  if (afterTs != null) {
    if (!Number.isSafeInteger(afterTs) || afterTs < 0) {
      throw new TypeError('afterTs must be a non-negative safe integer');
    }
    sql += ' AND ts > ?';
    params.push(afterTs);
  }
  const scoped = withChatScope(sql, params, allowedChatIds);
  scoped.sql += ' ORDER BY ts DESC LIMIT ?';
  return withNotificationStatus(db, db.raw.prepare(scoped.sql).all(...scoped.params, clamped).reverse());
}

function around(db, { chatId, msgId, before = 5, after = 5, allowedChatIds = null, threadScope = undefined } = {}) {
  const chat = String(chatId);
  if (allowedChatIds && !allowedChatIds.map(String).includes(chat)) return [];
  const select = (sql, params) => withThreadScope(sql, params, threadScope);
  const anchorQuery = select('SELECT * FROM messages WHERE chat_id = ? AND msg_id = ?', [chat, msgId]);
  const anchor = db.raw.prepare(`${anchorQuery.sql} ORDER BY id DESC LIMIT 1`).get(...anchorQuery.params);
  if (!anchor) return [];
  const b = Math.min(Math.max(0, Number(before) || 0), HARD_LIMIT);
  const a = Math.min(Math.max(0, Number(after) || 0), HARD_LIMIT);
  const beforeQuery = select('SELECT * FROM messages WHERE chat_id = ? AND ts < ?', [chat, anchor.ts]);
  const afterQuery = select('SELECT * FROM messages WHERE chat_id = ? AND ts > ?', [chat, anchor.ts]);
  const beforeRows = db.raw.prepare(`${beforeQuery.sql} ORDER BY ts DESC LIMIT ?`).all(...beforeQuery.params, b).reverse();
  const afterRows = db.raw.prepare(`${afterQuery.sql} ORDER BY ts ASC LIMIT ?`).all(...afterQuery.params, a);
  return withNotificationStatus(db, [...beforeRows, anchor, ...afterRows]);
}

function search(db, { query, chatId = null, threadId = null, user = null, days = null, limit = 20, allowedChatIds = null, threadScope = undefined } = {}) {
  const q = fts5Escape(query);
  if (!q) return [];
  const clamped = clampLimit(limit);
  let sql = `
    SELECT m.* FROM messages_fts
    JOIN messages m ON m.id = messages_fts.rowid
    WHERE messages_fts MATCH ?
  `;
  const params = [q];
  if (chatId) { sql += ' AND m.chat_id = ?'; params.push(String(chatId)); }
  if (threadId) { sql += ' AND m.thread_id = ?'; params.push(String(threadId)); }
  if (user) { sql += ' AND m.user LIKE ?'; params.push(`%${user}%`); }
  if (days) { sql += ' AND m.ts >= ?'; params.push(Date.now() - days * 86_400_000); }
  const chatScoped = withChatScope(sql, params, allowedChatIds, 'm.chat_id');
  const scoped = withThreadScope(chatScoped.sql, chatScoped.params, threadScope, 'm.thread_id');
  scoped.sql += ' ORDER BY m.ts DESC LIMIT ?';
  return withNotificationStatus(db, db.raw.prepare(scoped.sql).all(...scoped.params, clamped));
}

function byUser(db, { user, chatId = null, threadId = null, days = 7, limit = 50, allowedChatIds = null, threadScope = undefined } = {}) {
  const clamped = clampLimit(limit, 50);
  let sql = 'SELECT * FROM messages WHERE user LIKE ?';
  const params = [`%${user}%`];
  if (chatId) { sql += ' AND chat_id = ?'; params.push(String(chatId)); }
  if (threadId) { sql += ' AND thread_id = ?'; params.push(String(threadId)); }
  if (days) { sql += ' AND ts >= ?'; params.push(Date.now() - days * 86_400_000); }
  const chatScoped = withChatScope(sql, params, allowedChatIds);
  const scoped = withThreadScope(chatScoped.sql, chatScoped.params, threadScope);
  scoped.sql += ' ORDER BY ts DESC LIMIT ?';
  return withNotificationStatus(db, db.raw.prepare(scoped.sql).all(...scoped.params, clamped));
}

function getMsg(db, { msgId, chatId = null, allowedChatIds = null, threadScope = undefined } = {}) {
  let sql = 'SELECT * FROM messages WHERE msg_id = ?';
  const params = [msgId];
  if (chatId) { sql += ' AND chat_id = ?'; params.push(String(chatId)); }
  const chatScoped = withChatScope(sql, params, allowedChatIds);
  const scoped = withThreadScope(chatScoped.sql, chatScoped.params, threadScope);
  scoped.sql += ' ORDER BY id DESC LIMIT 1';
  const row = db.raw.prepare(scoped.sql).get(...scoped.params);
  return row ? withNotificationStatus(db, [row])[0] : null;
}

function stats(db, { chatId = null, threadId = null, days = 7, allowedChatIds = null, threadScope = undefined } = {}) {
  const sinceTs = Date.now() - days * 86_400_000;
  let sql = `SELECT user, direction, COUNT(*) AS count FROM messages WHERE ts >= ?`;
  const params = [sinceTs];
  if (chatId) { sql += ' AND chat_id = ?'; params.push(String(chatId)); }
  if (threadId) { sql += ' AND thread_id = ?'; params.push(String(threadId)); }
  const chatScoped = withChatScope(sql, params, allowedChatIds);
  const scoped = withThreadScope(chatScoped.sql, chatScoped.params, threadScope);
  scoped.sql += ' GROUP BY user, direction ORDER BY count DESC';
  return db.raw.prepare(scoped.sql).all(...scoped.params);
}

function formatPretty(rows) {
  return rows.map((r) => {
    const d = new Date(r.ts);
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const who = r.direction === 'out' ? `[bot:${r.bot_name || '?'}]` : (r.user || '?');
    const transport = r.notification ? ` [source:${r.notification.sourceId} delivery:${r.notification.deliveryState}]` : '';
    const text = (r.text || '').replace(/\s+/g, ' ').slice(0, 200);
    return `[${hhmm}] ${who}${transport}: ${text} (msg ${r.msg_id})`;
  }).join('\n');
}

module.exports = {
  recent, around, search, byUser, getMsg, stats,
  formatPretty, fts5Escape, parseSinceMs, clampLimit,
  HARD_LIMIT,
};
