/**
 * Authoritative speaker name resolution for live voice calls.
 *
 * The talk service only reports what a voice called itself (`{ kind: 'named',
 * name }`) or `{ kind: 'unknown' }`; it never supplies a Telegram user id.
 * This module resolves spoken names strictly from daemon-owned sources:
 *   - configured mailbox assistants (`config.bot.mailbox.assistants`)
 *   - private chats belonging to this bot (`config.chats`)
 *   - recent inbound posters in the call's own chat (`messages` table)
 *   - optional explicit aliases (`config.bot.voiceCallApp.speakerAliases`)
 *
 * Ambiguous matches (more than one distinct user id) return null rather than
 * guessing. `listKnownSpeakers` returns a strictly scoped, sanitized list of
 * first names for the talker prompt, never user ids.
 */

'use strict';

const POSITIVE_ID = /^[1-9]\d*$/;
const MAX_SPEAKER_NAME_CHARS = 40;
const MAX_KNOWN_SPEAKERS = 16;
const RECENT_MESSAGE_ROWS = 500;
const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const STRESS_MARK = /\u0301/g;
const PERSON_NAME = /^\p{L}[\p{L}'-]*(?: [\p{L}][\p{L}'-]*){0,2}$/u;
const FIRST_NAME_TOKEN = /^[\p{L}][\p{L}'-]{0,31}$/u;
const CONTROL_CHARS = /[\r\n\x00-\x1F\x7F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

const PLACEHOLDERS = new Set([
  'unknown', 'guest', 'user', 'caller', 'speaker', 'stranger', 'anonymous', 'someone', 'nobody',
  'неизвестный', 'неизвестная', 'гость', 'пользователь', 'звонящий', 'собеседник', 'аноним',
]);

// Practical Russian Cyrillic → Latin map for matching spoken Russian names
// against Latin Telegram display names and assistant keys.
const RU_TO_LATIN = Object.freeze({
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
});

function refusal(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Strips control/bidi characters and collapses whitespace into one plain line. */
function stripControls(text) {
  return String(text || '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Validates and cleans a person's spoken name: 1–3 words of Unicode letters,
 * hyphens or apostrophes, up to 40 chars, never a generic placeholder.
 */
function cleanSpeakerName(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\r\n\x00-\x1F\x7F]/.test(raw)) return null;
  const cleaned = raw.replace(STRESS_MARK, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > MAX_SPEAKER_NAME_CHARS) return null;
  if (!PERSON_NAME.test(cleaned)) return null;
  const words = cleaned.toLowerCase().split(' ');
  if (PLACEHOLDERS.has(cleaned.toLowerCase()) || words.every((w) => PLACEHOLDERS.has(w))) return null;
  return cleaned;
}

/** Practical Russian Cyrillic → lowercase Latin transliteration. */
function transliterateRu(text) {
  const lower = String(text || '').replace(STRESS_MARK, '').toLowerCase();
  let out = '';
  for (const ch of lower) out += Object.hasOwn(RU_TO_LATIN, ch) ? RU_TO_LATIN[ch] : ch;
  return out;
}

/** Canonical comparison keys for a name (both native lowercase and Latinized). */
function nameKeys(text) {
  const base = stripControls(text).replace(STRESS_MARK, '').toLowerCase();
  if (!base) return [];
  const latin = transliterateRu(base).replace(/\s+/g, ' ').trim();
  return latin && latin !== base ? [base, latin] : [base];
}

function firstWord(text) {
  return stripControls(text).split(' ')[0] || '';
}

function capitalize(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

/**
 * Validates the optional `speaker` object on IPC `call_submit`.
 * Missing `speaker` defaults to `{ kind: 'caller' }`. Any malformed shape or
 * extra property (such as a client-supplied `userId`) is refused.
 * @returns {{ kind: 'caller' } | { kind: 'unknown' } | { kind: 'named', name: string }}
 */
function validateSpeakerPayload(speaker) {
  if (speaker === undefined) return { kind: 'caller' };
  if (!speaker || typeof speaker !== 'object' || Array.isArray(speaker)) {
    throw refusal('VOICE_CALL_BAD_SPEAKER', 'Speaker must be an object');
  }
  const keys = Object.keys(speaker);
  if (speaker.kind === 'caller') {
    if (keys.length === 1) return { kind: 'caller' };
    if (keys.length === 2 && Object.hasOwn(speaker, 'claimed') && typeof speaker.claimed === 'boolean') {
      return speaker.claimed ? { kind: 'caller', claimed: true } : { kind: 'caller' };
    }
    if (keys.length === 2 && Object.hasOwn(speaker, 'degraded') && typeof speaker.degraded === 'boolean') {
      return speaker.degraded ? { kind: 'caller', degraded: true } : { kind: 'caller' };
    }
    throw refusal('VOICE_CALL_BAD_SPEAKER', 'Unexpected speaker field');
  }
  if (speaker.kind === 'unknown') {
    if (keys.length !== 1) throw refusal('VOICE_CALL_BAD_SPEAKER', 'Unexpected speaker field');
    return { kind: 'unknown' };
  }
  if (speaker.kind === 'named') {
    if (keys.length !== 2 || !Object.hasOwn(speaker, 'name')) {
      throw refusal('VOICE_CALL_BAD_SPEAKER', 'Named speaker must carry only kind and name');
    }
    const name = cleanSpeakerName(speaker.name);
    if (!name) throw refusal('VOICE_CALL_BAD_SPEAKER', 'Speaker name is invalid');
    return { kind: 'named', name };
  }
  throw refusal('VOICE_CALL_BAD_SPEAKER', 'Unknown speaker kind');
}

function recentChatPosters(db, chatId, now = Date.now()) {
  if (!db?.raw) return [];
  try {
    const rows = db.raw.prepare(
      'SELECT user_id, user, ts FROM messages WHERE chat_id = ? AND direction = \'in\' AND ts >= ? ORDER BY ts DESC LIMIT ?',
    ).all(String(chatId), now - RECENT_WINDOW_MS, RECENT_MESSAGE_ROWS);
    // Keep only each user_id's latest display name (rows are newest first).
    const latest = new Map();
    for (const row of rows) {
      const uid = row?.user_id == null ? '' : String(row.user_id).trim();
      const user = typeof row?.user === 'string' ? stripControls(row.user) : '';
      if (!POSITIVE_ID.test(uid) || !user || latest.has(uid)) continue;
      latest.set(uid, user);
    }
    return [...latest.entries()].map(([userId, name]) => ({ userId, name }));
  } catch {
    return [];
  }
}

function collectCandidates({ config, db, botName, chatId, now = Date.now() }) {
  const byId = new Map(); // userId → { userId, displayName, names: Set<string> }
  const add = (userId, rawName, preferred = false) => {
    const uid = String(userId ?? '');
    if (!POSITIVE_ID.test(uid)) return;
    const clean = stripControls(rawName);
    let entry = byId.get(uid);
    if (!entry) {
      entry = { userId: uid, displayName: clean || uid, names: new Set() };
      byId.set(uid, entry);
    }
    if (clean) {
      if (preferred || !entry.displayName || entry.displayName === uid) entry.displayName = clean;
      entry.names.add(clean);
    }
  };

  const chats = config?.chats || {};
  // 1. Mailbox assistants: operator-configured person keys → Telegram user id.
  const assistants = config?.bot?.mailbox?.assistants;
  if (assistants && typeof assistants === 'object' && !Array.isArray(assistants)) {
    for (const [key, val] of Object.entries(assistants)) {
      const uid = String(val ?? '');
      if (!POSITIVE_ID.test(uid)) continue;
      const chatName = typeof chats[uid]?.name === 'string' ? chats[uid].name : '';
      add(uid, chatName || capitalize(key), true);
      add(uid, key);
      add(uid, capitalize(key));
    }
  }

  // 2. Configured private chats belonging to this bot.
  for (const [id, chat] of Object.entries(chats)) {
    if (!POSITIVE_ID.test(id) || !chat || typeof chat !== 'object') continue;
    if (botName && chat.bot && chat.bot !== botName) continue;
    if (typeof chat.name === 'string' && chat.name.trim()) add(id, chat.name);
  }

  // 3. Recent inbound posters strictly in this chat (latest name per user id).
  if (chatId != null) {
    for (const poster of recentChatPosters(db, chatId, now)) {
      add(poster.userId, poster.name);
    }
  }

  return byId;
}

/**
 * Resolves a spoken speaker name to `{ userId, name }` using daemon-owned
 * sources only, or returns null when unknown or ambiguous.
 */
function resolveSpeakerName({ config, db, botName = null, chatId = null, speakerName, now = Date.now() }) {
  const cleaned = cleanSpeakerName(speakerName);
  if (!cleaned) return null;
  const queryKeys = new Set(nameKeys(cleaned));
  if (!queryKeys.size) return null;

  const candidates = collectCandidates({ config, db, botName, chatId, now });

  // Explicit operator aliases (validated positive numeric user ids only).
  const aliases = config?.bot?.voiceCallApp?.speakerAliases;
  if (aliases && typeof aliases === 'object' && !Array.isArray(aliases)) {
    const aliasMatches = new Set();
    for (const [alias, target] of Object.entries(aliases)) {
      const uid = String(target ?? '');
      if (!POSITIVE_ID.test(uid)) continue;
      if (nameKeys(alias).some((k) => queryKeys.has(k))) aliasMatches.add(uid);
    }
    if (aliasMatches.size === 1) {
      const uid = [...aliasMatches][0];
      const known = candidates.get(uid);
      return { userId: uid, name: known ? known.displayName : cleaned };
    }
    if (aliasMatches.size > 1) return null;
  }

  const singleWord = !cleaned.includes(' ');
  const matches = new Set();
  for (const [uid, entry] of candidates) {
    for (const rawName of entry.names) {
      const fullKeys = nameKeys(rawName);
      if (fullKeys.some((k) => queryKeys.has(k))) {
        matches.add(uid);
        break;
      }
      if (singleWord) {
        const firstKeys = nameKeys(firstWord(rawName));
        if (firstKeys.some((k) => queryKeys.has(k))) {
          matches.add(uid);
          break;
        }
      }
    }
  }

  if (matches.size !== 1) return null;
  const uid = [...matches][0];
  const entry = candidates.get(uid);
  return { userId: uid, name: entry.displayName };
}

/**
 * Strictly scoped, sanitized list of first names of people who may share a
 * call in `chatId`, for the talker's prompt hint (never sent to the page).
 *   - Group/topic: recent posters in this chat + assistants confirmed as
 *     members of this chat (when membership is supplied).
 *   - Private DM: mailbox assistants only when this DM is itself a configured
 *     assistant in a roles mailbox; otherwise empty.
 */
function listKnownSpeakers({ config, db, botName = null, chatId, membership = null, now = Date.now() }) {
  const id = String(chatId ?? '');
  const isPrivate = POSITIVE_ID.test(id);
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (out.length >= MAX_KNOWN_SPEAKERS) return;
    const valid = cleanSpeakerName(raw);
    if (!valid) return;
    const token = firstWord(valid);
    if (!token || !FIRST_NAME_TOKEN.test(token)) return;
    const key = token.toLowerCase();
    if (PLACEHOLDERS.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(token);
  };

  const assistants = config?.bot?.mailbox?.assistants;
  const hasAssistants = assistants && typeof assistants === 'object' && !Array.isArray(assistants);
  const chats = config?.chats || {};

  if (isPrivate) {
    if (!hasAssistants || config?.bot?.mailbox?.intra !== 'roles') return [];
    const ownAssistant = Object.values(assistants).some((val) => String(val ?? '') === id);
    if (!ownAssistant) return [];
    for (const [key, val] of Object.entries(assistants)) {
      const uid = String(val ?? '');
      if (!POSITIVE_ID.test(uid)) continue;
      const chatName = typeof chats[uid]?.name === 'string' ? chats[uid].name : '';
      push(chatName || capitalize(key));
    }
    return out;
  }

  // Group or forum topic: recent posters in this chat.
  for (const poster of recentChatPosters(db, id, now)) {
    push(poster.name);
  }
  // Plus configured assistants known to be members of this group.
  if (hasAssistants && membership) {
    for (const [key, val] of Object.entries(assistants)) {
      const uid = String(val ?? '');
      if (!POSITIVE_ID.test(uid)) continue;
      if (membership.state(id, uid) !== 'member') continue;
      const chatName = typeof chats[uid]?.name === 'string' ? chats[uid].name : '';
      push(chatName || capitalize(key));
    }
  }
  return out;
}

module.exports = {
  cleanSpeakerName,
  transliterateRu,
  nameKeys,
  stripControls,
  validateSpeakerPayload,
  resolveSpeakerName,
  listKnownSpeakers,
  FIRST_NAME_TOKEN,
  MAX_KNOWN_SPEAKERS,
};
