/**
 * Creating a Google Meet for `/meet` with no link (docs/meet-bot-spec.md,
 * "/meet without a link").
 *
 * The meeting is created as the bot's Workspace user (`meetBot.createAs.user`,
 * shumabit@umi.store) through a service account with domain-wide delegation
 * (`meetBot.createAs.keyFile`, its JSON key): a JWT for that user with the
 * one scope that creates spaces, exchanged for an access token (cached until
 * a minute before it expires), then the Meet REST API's spaces.create.
 *
 * The access type is TRUSTED (Ivan, 2026-12-02): members of the host's
 * organization join directly; everyone else, the signed-out bot included,
 * asks to join and a person admits them, as in a meeting someone shared.
 *
 * The key file must be the daemon user's own private regular file (not a
 * link); no key material or token ever goes into an error or a log.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCOPE = 'https://www.googleapis.com/auth/meetings.space.created';
const SPACES_URL = 'https://meet.googleapis.com/v2/spaces';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const ACCESS_TYPE = 'TRUSTED';
const TOKEN_LIFETIME_S = 3600;
const TOKEN_RENEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_KEY_BYTES = 16 * 1024;
const MEET_LINK = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/;
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}$/;
// What a Google error may say back to the chat: codes and statuses only.
const TOKEN_WORD = /^[A-Za-z0-9_.-]{1,64}$/;

function spaceError(code, message) {
  return Object.assign(new Error(message), { code });
}

function readKeyFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw spaceError('MEET_SPACE_NOT_CONFIGURED', 'The key file must be an absolute path');
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch {
    throw spaceError('MEET_SPACE_NOT_CONFIGURED', 'The key file cannot be read (a link is not followed)');
  }
  let raw;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_KEY_BYTES) throw spaceError('MEET_SPACE_NOT_CONFIGURED', 'The key file is not a small regular file');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw spaceError('MEET_SPACE_NOT_CONFIGURED', 'The key file is not the daemon user\'s');
    if ((stat.mode & 0o077) !== 0) throw spaceError('MEET_SPACE_NOT_CONFIGURED', 'The key file must be readable by its owner only');
    raw = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  let key;
  try { key = JSON.parse(raw); } catch { key = null; }
  if (!key || typeof key.client_email !== 'string' || typeof key.private_key !== 'string' || !key.private_key.includes('PRIVATE KEY')) {
    throw spaceError('MEET_SPACE_NOT_CONFIGURED', 'The key file is not a service account key');
  }
  const tokenUri = typeof key.token_uri === 'string' && key.token_uri.startsWith('https://') ? key.token_uri : DEFAULT_TOKEN_URI;
  return { email: key.client_email, privateKey: key.private_key, keyId: typeof key.private_key_id === 'string' ? key.private_key_id : null, tokenUri };
}

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

function assertion(key, user, nowMs) {
  const iat = Math.floor(nowMs / 1000);
  const header = b64({ alg: 'RS256', typ: 'JWT', ...(key.keyId ? { kid: key.keyId } : {}) });
  const claims = b64({ iss: key.email, sub: user, scope: SCOPE, aud: key.tokenUri, iat, exp: iat + TOKEN_LIFETIME_S });
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), key.privateKey).toString('base64url');
  return `${header}.${claims}.${signature}`;
}

// Google's reason for a refusal, as codes only.
async function reasonOf(res) {
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  const words = [body?.error?.status, typeof body?.error === 'string' ? body.error : null]
    .filter((w) => typeof w === 'string' && TOKEN_WORD.test(w));
  return words.length ? words.join(' ') : `HTTP ${res.status}`;
}

/**
 * @param {object} opts
 * @param {string} opts.keyFile  the service account's JSON key (absolute)
 * @param {string} opts.user     the Workspace user the meeting belongs to
 * @returns {{ create: () => Promise<{ link: string, code: string }> }}
 */
function createMeetSpaces({ keyFile, user, fetchImpl = globalThis.fetch, now = Date.now }) {
  let token = null; // { value, expiresAt }

  async function accessToken(key) {
    if (token && now() < token.expiresAt - TOKEN_RENEW_MS) return token.value;
    const res = await fetchImpl(key.tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion(key, user, now()) }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw spaceError('MEET_SPACE_REFUSED', `Google refused the sign-in: ${await reasonOf(res)}`);
    const body = await res.json().catch(() => null);
    if (typeof body?.access_token !== 'string' || !body.access_token) throw spaceError('MEET_SPACE_BAD_RESPONSE', 'Google sent no access token');
    const lifetimeS = Number.isFinite(body.expires_in) ? body.expires_in : TOKEN_LIFETIME_S;
    token = { value: body.access_token, expiresAt: now() + lifetimeS * 1000 };
    return token.value;
  }

  async function create() {
    const key = readKeyFile(keyFile);
    const bearer = await accessToken(key);
    const res = await fetchImpl(SPACES_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ config: { accessType: ACCESS_TYPE, entryPointAccess: 'ALL' } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status === 401) token = null;
      throw spaceError('MEET_SPACE_REFUSED', `Google refused the meeting: ${await reasonOf(res)}`);
    }
    const body = await res.json().catch(() => null);
    const match = typeof body?.meetingUri === 'string' ? MEET_LINK.exec(body.meetingUri) : null;
    if (!match) throw spaceError('MEET_SPACE_BAD_RESPONSE', 'Google sent no Meet link');
    return { link: body.meetingUri, code: match[1] };
  }

  return { create };
}

/**
 * The creator `meetBot.createAs` ({ keyFile, user }) describes, or null
 * when it is not set.
 * @throws MEET_NOT_CONFIGURED for a setting that is there but malformed
 */
function meetSpacesFromConfig(meetBot, deps = {}) {
  const value = meetBot?.createAs;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || typeof value.keyFile !== 'string' || !path.isAbsolute(value.keyFile)
    || typeof value.user !== 'string' || !EMAIL.test(value.user)) {
    throw spaceError('MEET_NOT_CONFIGURED', 'meetBot.createAs needs an absolute keyFile and the user\'s email');
  }
  return createMeetSpaces({ keyFile: value.keyFile, user: value.user, ...deps });
}

module.exports = { createMeetSpaces, meetSpacesFromConfig, SCOPE, ACCESS_TYPE };
