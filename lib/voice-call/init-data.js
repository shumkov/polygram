/**
 * Validation of Telegram Mini App initData.
 *
 * The Mini App page receives `initData` from Telegram and passes it through
 * unchanged; only the daemon, which holds the bot token, can check it.
 * Telegram's scheme:
 *   secret key       = HMAC-SHA256(key "WebAppData", data botToken)
 *   data-check string = every field except `hash`, as `key=value`, sorted by
 *                       key, joined with "\n" (`signature` is a field like any
 *                       other and stays in)
 *   valid            ⇔ hex(HMAC-SHA256(secret key, data-check string)) == hash
 *
 * Nothing in initData is read before the hash matches: an unsigned field is
 * whatever the caller wanted it to be.
 */

'use strict';

const crypto = require('crypto');

const MAX_INIT_DATA_CHARS = 16 * 1024;
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;
// A clock ahead of ours by more than this is not a clock difference.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
// Telegram names are at most 64 characters; this only bounds what is stored.
const MAX_NAME_CHARS = 256;

function initDataError(code, message) {
  return Object.assign(new Error(message), { code });
}

const invalid = () => initDataError('VOICE_CALL_INIT_DATA_INVALID', 'Telegram initData is invalid');

/**
 * @param {string} initData   the raw `Telegram.WebApp.initData` query string
 * @param {string} botToken
 * @param {object} [opts]
 * @param {number} [opts.now]        ms
 * @param {number} [opts.maxAgeMs]   how old `auth_date` may be
 * @returns {{ userId: string, firstName: ?string, authDate: number, startParam: ?string }}
 * @throws VOICE_CALL_INIT_DATA_INVALID or VOICE_CALL_INIT_DATA_EXPIRED
 */
function verifyInitData(initData, botToken, { now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (typeof botToken !== 'string' || !botToken) {
    throw initDataError('VOICE_CALL_NOT_CONFIGURED', 'Bot token is not available');
  }
  if (typeof initData !== 'string' || !initData || initData.length > MAX_INIT_DATA_CHARS) throw invalid();

  const fields = new Map();
  for (const [key, value] of new URLSearchParams(initData)) {
    // Telegram never repeats a field; a repeated one would make "the" value
    // ambiguous between this check and whoever reads the field later.
    if (fields.has(key)) throw invalid();
    fields.set(key, value);
  }
  const hash = fields.get('hash');
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) throw invalid();

  const dataCheckString = [...fields.keys()]
    .filter((key) => key !== 'hash')
    .sort()
    .map((key) => `${key}=${fields.get(key)}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(hash, 'hex'))) throw invalid();

  const authDateText = fields.get('auth_date');
  if (typeof authDateText !== 'string' || !/^\d{1,12}$/.test(authDateText)) throw invalid();
  const authDate = Number(authDateText) * 1000;
  if (authDate - now > MAX_FUTURE_SKEW_MS) throw invalid();
  if (now - authDate > maxAgeMs) {
    throw initDataError('VOICE_CALL_INIT_DATA_EXPIRED', 'Telegram initData has expired');
  }

  let user;
  try { user = JSON.parse(fields.get('user') ?? ''); } catch { throw invalid(); }
  const userId = user?.id;
  if (!Number.isSafeInteger(userId) || userId <= 0) throw invalid();

  const firstName = typeof user.first_name === 'string' && user.first_name.trim()
    ? user.first_name.trim().replace(/\s+/g, ' ').slice(0, 64) : null;
  // The sender name a typed message's prompt carries: first_name, else
  // username, as Telegram sent them (lib/prompt.js buildPrompt).
  const name = (typeof user.first_name === 'string' && user.first_name)
    || (typeof user.username === 'string' && user.username) || null;
  return {
    userId: String(userId),
    firstName,
    name: name === null ? null : name.slice(0, MAX_NAME_CHARS),
    authDate,
    startParam: fields.has('start_param') ? fields.get('start_param') : null,
  };
}

/**
 * Builds a signed initData string, for tests and local fixtures: the same
 * scheme Telegram uses, so a fixture cannot drift from the check.
 *
 * @param {Record<string, string>} fields  without `hash`
 * @param {string} botToken
 * @returns {string}
 */
function signInitData(fields, botToken) {
  const dataCheckString = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

module.exports = { verifyInitData, signInitData, DEFAULT_MAX_AGE_MS };
