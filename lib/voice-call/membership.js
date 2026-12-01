/**
 * Whether a caller still belongs to the group their call is in.
 *
 * A typed message reaches a group's agent only while its sender is a member:
 * Telegram does not let anyone else post. A call's tasks reach the same
 * agent, so a call in a group needs the same: the caller must be a member
 * when the call opens and when each task is handed over.
 *
 * The answer comes from two places. A message the person just sent in the
 * group (their /talk) proves it at that moment (`note`). Telegram's
 * getChatMember confirms it later (`refresh`, at most once a minute per
 * person and group, sharing one lookup between concurrent callers). Checks
 * read the stored answer synchronously (`state`): an answer older than
 * VALID_MS, or none, is 'unknown', which callers treat as "not a member".
 * A member counts only while they may post: a member an admin muted
 * (restricted, can_send_messages false) cannot type, so cannot call. A
 * failed or slow lookup keeps the previous answer, so a short Telegram
 * outage does not end every call, but nothing older than VALID_MS counts;
 * and it is not tried again for a minute, so tasks do not each wait out a
 * lookup during an outage.
 */

'use strict';

const FRESH_MS = 60_000;
const VALID_MS = 10 * 60_000;
const LOOKUP_MS = 5_000;
const MAX_ENTRIES = 1000;
const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member']);

/**
 * @param {object} [opts]
 * @param {?(chatId: string, userId: number) => Promise<object>} [opts.getChatMember]  Telegram's getChatMember
 * @param {() => number} [opts.now]
 * @param {number} [opts.lookupMs]  how long a lookup may take
 * @param {object} [opts.logger]
 */
function createCallMembership({ getChatMember = null, now = Date.now, lookupMs = LOOKUP_MS, logger = console } = {}) {
  const entries = new Map(); // `${chatId}\0${userId}` → { member, at }
  const inflight = new Map();
  const failedAt = new Map(); // key → when the last lookup failed
  const keyOf = (chatId, userId) => `${chatId}\0${userId}`;

  function store(key, member) {
    entries.delete(key);
    entries.set(key, { member, at: now() });
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  }

  /** The person just wrote in the group: they are a member now. */
  function note(chatId, userId) {
    store(keyOf(String(chatId), String(userId)), true);
  }

  /** @returns {'member'|'non-member'|'unknown'} */
  function state(chatId, userId) {
    const entry = entries.get(keyOf(String(chatId), String(userId)));
    if (!entry || now() - entry.at > VALID_MS) return 'unknown';
    return entry.member ? 'member' : 'non-member';
  }

  async function lookup(key, chatId, userId) {
    let timer;
    try {
      const answer = await Promise.race([
        Promise.resolve().then(() => getChatMember(chatId, Number(userId))),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('getChatMember timed out'), { code: 'MEMBERSHIP_TIMEOUT' })), lookupMs);
          timer.unref?.();
        }),
      ]);
      const restrictedMember = answer?.status === 'restricted' && answer?.is_member === true && answer?.can_send_messages !== false;
      store(key, MEMBER_STATUSES.has(answer?.status) || restrictedMember);
      failedAt.delete(key);
    } catch (err) {
      failedAt.delete(key);
      failedAt.set(key, now());
      while (failedAt.size > MAX_ENTRIES) failedAt.delete(failedAt.keys().next().value);
      logger.warn?.(`[voice-call] membership unconfirmed: ${err?.error_code ?? err?.code ?? err?.name ?? 'Error'}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Asks Telegram when the stored answer is older than a minute. Never throws. */
  function refresh(chatId, userId) {
    const chat = String(chatId);
    const user = String(userId);
    const key = keyOf(chat, user);
    const entry = entries.get(key);
    if (typeof getChatMember !== 'function' || (entry && now() - entry.at <= FRESH_MS)) return Promise.resolve();
    if (failedAt.has(key) && now() - failedAt.get(key) <= FRESH_MS) return Promise.resolve();
    if (!inflight.has(key)) {
      inflight.set(key, lookup(key, chat, user).finally(() => inflight.delete(key)));
    }
    return inflight.get(key);
  }

  return { note, state, refresh };
}

module.exports = { createCallMembership, FRESH_MS, VALID_MS };
