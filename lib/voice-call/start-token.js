/**
 * Start tokens for live voice calls.
 *
 * `/talk` hands whoever sent it a Mini App link whose `startapp` parameter is
 * a start token: the chat and topic the call is for, the Telegram user who
 * asked for it, an expiry, and an HMAC over all of them, so the Mini App
 * cannot pick another chat by editing the link, and in a group a member who
 * taps someone else's link opens nothing. Telegram allows only
 * `A-Za-z0-9_-` (up to 512 characters) in `startapp`, so the token is
 * unpadded base64url of a fixed binary layout:
 *
 *   version 3 (1) · chatId int64 (8) · threadId uint32, 0 = none (4)
 *   · userId int64 (8) · expiry unix seconds uint32 (4)
 *   · messageId uint48, 0 = none (6): the /talk message, which the call
 *     screen's chat button links where there is no topic to link
 *   · HMAC-SHA256 of the first 31 bytes (32)
 *
 * 63 bytes are whole base64 groups, so a token has one spelling. Version 2
 * (the same without messageId, 57 bytes) is still read, with no message,
 * so links posted before it keep working while they live (ten minutes).
 * Version 1 had no user; such a token is refused.
 * The HMAC key lives in its own owner-only file that survives restarts, so a
 * link stays valid across a daemon restart until it expires. The token is
 * not a credential on its own: a call also needs that user's signed Telegram
 * initData.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VERSION = 3;
const BODY_BYTES = 31;
// Version 2's body: no messageId.
const V2_BODY_BYTES = 25;
const USER_ID = /^[1-9]\d{0,15}$/;
const MAC_BYTES = 32;
const TOKEN_BYTES = BODY_BYTES + MAC_BYTES;
const TOKEN_CHARS = Math.ceil((TOKEN_BYTES * 4) / 3);
const V2_TOKEN_CHARS = Math.ceil(((V2_BODY_BYTES + MAC_BYTES) * 4) / 3);
const TOKEN_SHAPE = new RegExp(`^(?:[A-Za-z0-9_-]{${TOKEN_CHARS}}|[A-Za-z0-9_-]{${V2_TOKEN_CHARS}})$`);
const MAX_MESSAGE_ID = 2 ** 48 - 1;
const KEY_BYTES = 32;
const MAX_KEY_FILE_BYTES = 1024;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function tokenError(code, message) {
  return Object.assign(new Error(message), { code });
}

function mac(key, body) {
  return crypto.createHmac('sha256', key).update(body).digest();
}

/**
 * @param {object} opts
 * @param {Buffer} opts.key
 * @param {string|number} opts.chatId   a Telegram chat id
 * @param {?string|number} [opts.threadId]  a forum topic id, or null
 * @param {string|number} opts.userId   the Telegram user who asked for the link
 * @param {?number} [opts.messageId]    the message that asked for it (/talk), or null
 * @param {number} [opts.now]           ms
 * @param {number} [opts.ttlMs]
 * @returns {{ token: string, expiresAt: number }}
 */
function createStartToken({ key, chatId, threadId = null, userId, messageId = null, now = Date.now(), ttlMs = DEFAULT_TTL_MS }) {
  const chat = BigInt(String(chatId));
  const thread = threadId == null ? 0 : Number(threadId);
  if (!Number.isSafeInteger(thread) || thread < 0 || thread > 0xffffffff) {
    throw new TypeError('threadId must be a non-negative 32-bit integer');
  }
  const user = typeof userId === 'number' || typeof userId === 'string' ? String(userId) : '';
  if (!USER_ID.test(user) || !Number.isSafeInteger(Number(user))) {
    throw new TypeError('userId must be a positive Telegram user id');
  }
  const message = messageId == null ? 0 : messageId;
  if (!Number.isSafeInteger(message) || message < 0 || message > MAX_MESSAGE_ID) {
    throw new TypeError('messageId must be a Telegram message id');
  }
  const expiry = Math.floor((now + ttlMs) / 1000);
  const body = Buffer.alloc(BODY_BYTES);
  body.writeUInt8(VERSION, 0);
  body.writeBigInt64BE(chat, 1);
  body.writeUInt32BE(thread, 9);
  body.writeBigInt64BE(BigInt(user), 13);
  body.writeUInt32BE(expiry, 21);
  body.writeUIntBE(message, 25, 6);
  const token = Buffer.concat([body, mac(key, body)]).toString('base64url');
  return { token, expiresAt: expiry * 1000 };
}

/**
 * Checks the token's shape, version and HMAC, then its expiry.
 *
 * @returns {{ chatId: string, threadId: ?string, userId: string, expiresAt: number, messageId: ?string }}
 * @throws VOICE_CALL_TOKEN_INVALID or VOICE_CALL_TOKEN_EXPIRED
 */
function verifyStartToken(token, { key, now = Date.now() }) {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) {
    throw tokenError('VOICE_CALL_TOKEN_INVALID', 'Start token is invalid');
  }
  const raw = Buffer.from(token, 'base64url');
  // Each version has its own length; only the canonical encoding is
  // accepted, so one token has one spelling.
  const bodyBytes = raw.length === TOKEN_BYTES && raw.readUInt8(0) === VERSION ? BODY_BYTES
    : raw.length === V2_BODY_BYTES + MAC_BYTES && raw.readUInt8(0) === 2 ? V2_BODY_BYTES : 0;
  if (!bodyBytes || raw.toString('base64url') !== token) {
    throw tokenError('VOICE_CALL_TOKEN_INVALID', 'Start token is invalid');
  }
  const body = raw.subarray(0, bodyBytes);
  if (!crypto.timingSafeEqual(mac(key, body), raw.subarray(bodyBytes))) {
    throw tokenError('VOICE_CALL_TOKEN_INVALID', 'Start token is invalid');
  }
  const expiresAt = body.readUInt32BE(21) * 1000;
  if (now > expiresAt) throw tokenError('VOICE_CALL_TOKEN_EXPIRED', 'Start token has expired');
  const thread = body.readUInt32BE(9);
  const message = bodyBytes === BODY_BYTES ? body.readUIntBE(25, 6) : 0;
  return {
    chatId: body.readBigInt64BE(1).toString(),
    threadId: thread === 0 ? null : String(thread),
    userId: body.readBigInt64BE(13).toString(),
    expiresAt,
    messageId: message === 0 ? null : String(message),
  };
}

function keyUnavailable(message) {
  return tokenError('VOICE_CALL_KEY_UNAVAILABLE', message);
}

function parseKey(text) {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) throw keyUnavailable('Voice call key file is malformed');
  const key = Buffer.from(trimmed, 'base64url');
  if (key.length < KEY_BYTES) throw keyUnavailable('Voice call key file is malformed');
  return key;
}

function readKeyFile(file) {
  let fd;
  try {
    // O_NOFOLLOW: the key path itself must not be a symlink to somewhere else.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw keyUnavailable('Voice call key file cannot be opened');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw keyUnavailable('Voice call key file is not a regular file');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw keyUnavailable('Voice call key file must be owned by the daemon user');
    }
    if ((stat.mode & 0o077) !== 0) throw keyUnavailable('Voice call key file must be mode 0600');
    if (stat.size > MAX_KEY_FILE_BYTES) throw keyUnavailable('Voice call key file is malformed');
    return parseKey(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Not every platform can fsync a directory; the link is still in place.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Reads the HMAC key, creating the file with a fresh random key when it does
 * not exist. A file that is a symlink, is not the daemon user's, or is
 * readable by group or others is refused rather than repaired: someone else
 * may already have read it.
 *
 * The key is written to a temporary file (mode 0600) in the same directory,
 * synced, then hard-linked into place, so the key file appears complete or
 * not at all: a crash cannot leave an empty one. When another process linked
 * its key first, link fails with EEXIST and that key is used.
 *
 * @param {string} file  absolute path; its directory must exist
 * @returns {Buffer}
 */
function loadOrCreateKey(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw keyUnavailable('Voice call key file path must be absolute');
  }
  const existing = readKeyFile(file);
  if (existing) return existing;
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const encoded = `${crypto.randomBytes(KEY_BYTES).toString('base64url')}\n`;
  try {
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, encoded);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    fsyncDirectory(dir);
  } catch {
    throw keyUnavailable('Voice call key file cannot be created');
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
  const created = readKeyFile(file);
  if (!created) throw keyUnavailable('Voice call key file cannot be created');
  return created;
}

module.exports = {
  createStartToken,
  verifyStartToken,
  loadOrCreateKey,
  DEFAULT_TTL_MS,
  TOKEN_CHARS,
};
