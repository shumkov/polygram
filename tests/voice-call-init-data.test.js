'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { verifyInitData, signInitData } = require('../lib/voice-call/init-data');

const BOT_TOKEN = '123456:synthetic-bot-token';
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const authDate = (msAgo) => String(Math.floor((NOW - msAgo) / 1000));
const user = (id = 42) => JSON.stringify({ id, first_name: 'Ivan', language_code: 'ru' });

function fields(extra = {}) {
  return { auth_date: authDate(60_000), query_id: 'AAE-synthetic', user: user(), ...extra };
}

function withField(initData, key, value) {
  const params = new URLSearchParams(initData);
  params.set(key, value);
  return params.toString();
}

const verify = (initData, opts = {}) => verifyInitData(initData, BOT_TOKEN, { now: NOW, ...opts });
const rejectsWith = (fn, code) => assert.throws(fn, (err) => err.code === code);

describe('voice call initData check', () => {
  test('valid initData from the operator returns the signed user id, first name and start_param', () => {
    const out = verify(signInitData(fields({ start_param: 'tok' }), BOT_TOKEN));
    assert.deepEqual(out, { userId: '42', firstName: 'Ivan', name: 'Ivan', authDate: Number(authDate(60_000)) * 1000, startParam: 'tok' });
  });

  // A call task names its caller the way a typed message names its sender
  // (lib/prompt.js): first_name as Telegram sent it, else the username.
  test('the sender name is the raw first name, else the username, else null', () => {
    const named = (u) => verify(signInitData(fields({ user: JSON.stringify(u) }), BOT_TOKEN)).name;
    assert.equal(named({ id: 42, first_name: ' Ivan  S ' }), ' Ivan  S ');
    assert.equal(named({ id: 42, username: 'shumkov' }), 'shumkov');
    assert.equal(named({ id: 42, first_name: '', username: 'shumkov' }), 'shumkov');
    assert.equal(named({ id: 42 }), null);
  });

  test('the first name names the caller in the transcript: trimmed, one line, at most 64 characters, else null', () => {
    const named = (u) => verify(signInitData(fields({ user: JSON.stringify(u) }), BOT_TOKEN)).firstName;
    assert.equal(named({ id: 42, first_name: '  Ivan\n  Shumkov ' }), 'Ivan Shumkov');
    assert.equal(named({ id: 42, first_name: 'x'.repeat(100) }).length, 64);
    assert.equal(named({ id: 42 }), null);
    assert.equal(named({ id: 42, first_name: '   ' }), null);
  });

  test('missing start_param is reported as null, not as an empty token', () => {
    assert.equal(verify(signInitData(fields(), BOT_TOKEN)).startParam, null);
  });

  test('a user field changed after signing is refused: identity comes only from signed data', () => {
    const signed = signInitData(fields(), BOT_TOKEN);
    rejectsWith(() => verify(withField(signed, 'user', user(7))), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('a start_param added after signing is refused', () => {
    const signed = signInitData(fields(), BOT_TOKEN);
    rejectsWith(() => verify(withField(signed, 'start_param', 'other')), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('initData signed for another bot is refused', () => {
    rejectsWith(() => verify(signInitData(fields(), '999:other-bot')), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('the secret key is HMAC(key "WebAppData", data botToken), not the other way round', () => {
    // Swapping key and data is the classic mistake; a hash made that way must
    // not validate.
    const f = fields();
    const dcs = Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n');
    const swappedKey = crypto.createHmac('sha256', BOT_TOKEN).update('WebAppData').digest();
    const hash = crypto.createHmac('sha256', swappedKey).update(dcs).digest('hex');
    rejectsWith(() => verify(new URLSearchParams({ ...f, hash }).toString()), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('signature is part of the data-check string: kept when signed, refused when stripped or added', () => {
    const signedWith = signInitData(fields({ signature: 'ed25519-synthetic' }), BOT_TOKEN);
    assert.equal(verify(signedWith).userId, '42');
    const stripped = new URLSearchParams(signedWith);
    stripped.delete('signature');
    rejectsWith(() => verify(stripped.toString()), 'VOICE_CALL_INIT_DATA_INVALID');
    const added = withField(signInitData(fields(), BOT_TOKEN), 'signature', 'ed25519-synthetic');
    rejectsWith(() => verify(added), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('values are checked decoded, as Telegram sends them (%20 and escaped JSON)', () => {
    const userJson = JSON.stringify({ id: 42, first_name: 'Иван Ш', last_name: 'a+b&c' });
    const f = { auth_date: authDate(1000), user: userJson };
    const dcs = Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const hash = crypto.createHmac('sha256', secretKey).update(dcs).digest('hex');
    const raw = `auth_date=${f.auth_date}&user=${encodeURIComponent(userJson)}&hash=${hash}`;
    assert.ok(raw.includes('%20'));
    assert.equal(verify(raw).userId, '42');
  });

  test('auth_date older than one hour is expired; just under one hour is accepted', () => {
    assert.equal(verify(signInitData(fields({ auth_date: authDate(59 * 60_000) }), BOT_TOKEN)).userId, '42');
    rejectsWith(() => verify(signInitData(fields({ auth_date: authDate(61 * 60_000) }), BOT_TOKEN)), 'VOICE_CALL_INIT_DATA_EXPIRED');
  });

  test('auth_date far in the future is refused, a small clock difference is not', () => {
    assert.equal(verify(signInitData(fields({ auth_date: authDate(-60_000) }), BOT_TOKEN)).userId, '42');
    rejectsWith(() => verify(signInitData(fields({ auth_date: authDate(-10 * 60_000) }), BOT_TOKEN)), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('a repeated field is refused even when the hash covers it', () => {
    const signed = signInitData(fields(), BOT_TOKEN);
    rejectsWith(() => verify(`${signed}&user=${encodeURIComponent(user(7))}`), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('signed data without a usable user id or auth_date is refused', () => {
    rejectsWith(() => verify(signInitData({ auth_date: authDate(0) }, BOT_TOKEN)), 'VOICE_CALL_INIT_DATA_INVALID');
    rejectsWith(() => verify(signInitData(fields({ user: user(0) }), BOT_TOKEN)), 'VOICE_CALL_INIT_DATA_INVALID');
    rejectsWith(() => verify(signInitData(fields({ user: '{"id":"42"}' }), BOT_TOKEN)), 'VOICE_CALL_INIT_DATA_INVALID');
    rejectsWith(() => verify(signInitData({ user: user() }, BOT_TOKEN)), 'VOICE_CALL_INIT_DATA_INVALID');
  });

  test('malformed input is invalid, a missing bot token is a configuration error', () => {
    for (const bad of [undefined, '', 'hash=zz', 'a=b', 'x'.repeat(17 * 1024)]) {
      rejectsWith(() => verify(bad), 'VOICE_CALL_INIT_DATA_INVALID');
    }
    rejectsWith(() => verifyInitData(signInitData(fields(), BOT_TOKEN), '', { now: NOW }), 'VOICE_CALL_NOT_CONFIGURED');
  });
});
