/**
 * A turn's final text: what voice-note replies and voice-call tasks both read
 * from a finished turn.
 *
 * Final reply text reaches polygram on two call stacks. The handler knows the
 * text it delivered itself (SDK, Codex). Claude CLI replies are delivered by
 * the channels dispatcher, which reports each final (non-interim) reply with
 * the turn id the reply names (`onFinalReplyDelivered`). That id is the one
 * Orchestra minted for the turn and handed to `context.onTurnId`, so a turn
 * holder that bound its id can claim the replies that name it.
 *
 * `createTurnIndex` is that lookup: live turn entries by session and by turn
 * id. A reply without a turn id may go to the session's only live entry when
 * the caller allows it (`soleTurnFallback`): a voice-note reply does, since
 * every turn of an opted-in chat is indexed. An external job's index holds
 * job turns only, while a person's message can run beside one, so it does
 * not guess.
 */

'use strict';

const { reportOf } = require('./external-jobs/voice');
const { parseResponse } = require('./telegram/parse');

/**
 * @param {object} [opts]
 * @param {boolean} [opts.soleTurnFallback]  a reply without a turn id goes to
 *   the session's only live entry
 */
function createTurnIndex({ soleTurnFallback = false } = {}) {
  const bySession = new Map();   // sessionKey → Set<entry>, in add order
  const byTurn = new Map();      // turn id → entry

  return {
    /** Adds a live entry; `entry.sessionKey` names its session. */
    add(entry) {
      let set = bySession.get(entry.sessionKey);
      if (!set) { set = new Set(); bySession.set(entry.sessionKey, set); }
      set.add(entry);
      return entry;
    },
    /** The entry's turn id is known (or changed). */
    bind(entry, turnId) {
      if (turnId == null || !bySession.get(entry.sessionKey)?.has(entry)) return;
      for (const [id, held] of byTurn) if (held === entry && id !== turnId) byTurn.delete(id);
      byTurn.set(turnId, entry);
    },
    remove(entry) {
      for (const [id, held] of byTurn) if (held === entry) byTurn.delete(id);
      const set = bySession.get(entry.sessionKey);
      if (!set) return;
      set.delete(entry);
      if (set.size === 0) bySession.delete(entry.sessionKey);
    },
    /** The live entry a reply of `sessionKey` naming `turnId` belongs to, or null. */
    find(sessionKey, turnId = null) {
      if (turnId != null) {
        const entry = byTurn.get(turnId);
        return entry && entry.sessionKey === sessionKey ? entry : null;
      }
      if (!soleTurnFallback) return null;
      const set = bySession.get(sessionKey);
      if (set?.size !== 1) return null;
      const [only] = set;
      return only;
    },
    /** The session's live entries, oldest first. */
    entries(sessionKey) {
      return [...(bySession.get(sessionKey) || [])];
    },
    count(sessionKey) {
      return bySession.get(sessionKey)?.size ?? 0;
    },
  };
}

/**
 * The text a finished external-job turn said to the chat.
 *
 *   - Codex: its report, the text polygram posted: the NO_REPLY rule is
 *     applied here too (it is idempotent), so the answer does not depend on
 *     whether the dispatch already applied it, and the reply markup is
 *     parsed as for any reply: [redact:…] tags are stripped and their
 *     secrets returned, so they are kept out of anything derived from it;
 *   - Claude CLI: the final reply-tool texts the channels dispatcher
 *     delivered under the turn's id, as parsed and sanitized there. Nothing
 *     else: the turn result's own text joins interim status replies, keeps
 *     the raw reply markup (secret redactions included), and for a folded
 *     turn is the private closing recap; a private final text (no reply
 *     tool) was never posted. A turn whose replies were not matched said
 *     nothing that can be read out; its answer is in the chat.
 *
 * @param {object} result  the external-job dispatch result
 * @param {string[]} replies  final reply texts captured under the turn's id
 *   (already parsed by the channels dispatcher, which reports their secrets)
 * @returns {{ text: string, redactions: string[] }}
 */
function jobFinalText(result, replies = []) {
  const none = { text: '', redactions: [] };
  if (!result || typeof result !== 'object') return none;
  if (result.backend === 'codex' || result.backend === 'agy') {
    if (result.silent || typeof result.text !== 'string') return none;
    const report = reportOf(result.text);
    if (report.silent) return none;
    const parsed = parseResponse(report.text);
    return { text: parsed.text || '', redactions: parsed.redactions || [] };
  }
  return { text: replies.filter((text) => typeof text === 'string' && text.trim()).join('\n\n'), redactions: [] };
}

module.exports = { createTurnIndex, jobFinalText };
