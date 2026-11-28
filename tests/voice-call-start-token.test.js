'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createStartToken, verifyStartToken, loadOrCreateKey, DEFAULT_TTL_MS,
} = require('../lib/voice-call/start-token');

const KEY = Buffer.alloc(32, 7);
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const rejectsWith = (fn, code) => assert.throws(fn, (err) => err.code === code);

function flipChar(token, index) {
  const c = token[index];
  return token.slice(0, index) + (c === 'A' ? 'B' : 'A') + token.slice(index + 1);
}

describe('voice call start token', () => {
  test('a token names the chat and topic it was made for', () => {
    const { token, expiresAt } = createStartToken({ key: KEY, chatId: '-1003369922517', threadId: '24', now: NOW });
    assert.equal(expiresAt, NOW + DEFAULT_TTL_MS);
    assert.deepEqual(verifyStartToken(token, { key: KEY, now: NOW }), { chatId: '-1003369922517', threadId: '24', expiresAt });
  });

  test('a token without a topic reads back with threadId null', () => {
    const { token } = createStartToken({ key: KEY, chatId: 123456789, now: NOW });
    assert.equal(verifyStartToken(token, { key: KEY, now: NOW }).threadId, null);
  });

  test('the token fits Telegram startapp: base64url characters, well under 512', () => {
    const { token } = createStartToken({ key: KEY, chatId: '-1003369922517', threadId: '2147483647', now: NOW });
    assert.match(token, /^[A-Za-z0-9_-]+$/);
    assert.ok(token.length <= 512);
  });

  test('changing any character (another chat, topic or expiry) breaks the HMAC', () => {
    const { token } = createStartToken({ key: KEY, chatId: '-1003369922517', threadId: '24', now: NOW });
    for (const i of [1, 4, 13, 18, 22, 40, token.length - 2]) {
      rejectsWith(() => verifyStartToken(flipChar(token, i), { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
    }
  });

  test('a token made with another key is refused', () => {
    const { token } = createStartToken({ key: Buffer.alloc(32, 8), chatId: '1', now: NOW });
    rejectsWith(() => verifyStartToken(token, { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
  });

  test('only the canonical encoding is accepted', () => {
    const { token } = createStartToken({ key: KEY, chatId: '1', now: NOW });
    // The last character carries 2 unused bits; setting them keeps the bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(token.at(-1));
    const twin = token.slice(0, -1) + alphabet[last | 1];
    assert.notEqual(twin, token);
    assert.deepEqual(Buffer.from(twin, 'base64url'), Buffer.from(token, 'base64url'));
    rejectsWith(() => verifyStartToken(twin, { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
  });

  test('a token is valid for ten minutes and expired after', () => {
    const { token } = createStartToken({ key: KEY, chatId: '1', now: NOW });
    assert.equal(verifyStartToken(token, { key: KEY, now: NOW + DEFAULT_TTL_MS - 1000 }).chatId, '1');
    rejectsWith(() => verifyStartToken(token, { key: KEY, now: NOW + DEFAULT_TTL_MS + 1000 }), 'VOICE_CALL_TOKEN_EXPIRED');
  });

  test('malformed tokens are invalid', () => {
    const { token } = createStartToken({ key: KEY, chatId: '1', now: NOW });
    for (const bad of [undefined, '', token.slice(0, -1), `${token}A`, token.replace(/./, '+')]) {
      rejectsWith(() => verifyStartToken(bad, { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
    }
  });
});

describe('voice call start-token key file', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'voice-call-key-'));

  test('a missing key file is created mode 0600 and reused, so links survive a restart', () => {
    const dir = tmp();
    try {
      const file = path.join(dir, 'voice-call.key');
      const first = loadOrCreateKey(file);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.ok(first.length >= 32);
      const { token } = createStartToken({ key: first, chatId: '5', now: NOW });
      const second = loadOrCreateKey(file);
      assert.deepEqual(second, first);
      assert.equal(verifyStartToken(token, { key: second, now: NOW }).chatId, '5');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a failed write while creating the key leaves no key file, so the next start creates one', (t) => {
    // A crash or a full disk between creating the file and writing the key
    // must not leave an empty key file that every later start refuses.
    const dir = tmp();
    try {
      const file = path.join(dir, 'voice-call.key');
      const original = fs.writeFileSync;
      let failures = 1;
      t.mock.method(fs, 'writeFileSync', function (...args) {
        if (failures > 0) { failures -= 1; throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); }
        return original.apply(this, args);
      });
      rejectsWith(() => loadOrCreateKey(file), 'VOICE_CALL_KEY_UNAVAILABLE');
      assert.equal(fs.existsSync(file), false);
      assert.deepEqual(fs.readdirSync(dir), []);
      const key = loadOrCreateKey(file);
      assert.ok(key.length >= 32);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.deepEqual(fs.readdirSync(dir), ['voice-call.key']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('when two starts race, both use the key that was linked first', () => {
    const dir = tmp();
    try {
      const file = path.join(dir, 'voice-call.key');
      const theirs = `${Buffer.alloc(32, 3).toString('base64url')}\n`;
      const originalLink = fs.linkSync;
      // The other process links its key between our write and our link.
      const restore = () => { fs.linkSync = originalLink; };
      fs.linkSync = (src, dst) => {
        restore();
        fs.writeFileSync(dst, theirs, { mode: 0o600, flag: 'wx' });
        return originalLink(src, dst);
      };
      try {
        assert.deepEqual(loadOrCreateKey(file), Buffer.alloc(32, 3));
      } finally { restore(); }
      assert.deepEqual(fs.readdirSync(dir), ['voice-call.key']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a key file readable by group or others is refused, not silently repaired', () => {
    const dir = tmp();
    try {
      const file = path.join(dir, 'voice-call.key');
      fs.writeFileSync(file, `${Buffer.alloc(32, 1).toString('base64url')}\n`, { mode: 0o644 });
      fs.chmodSync(file, 0o644);
      rejectsWith(() => loadOrCreateKey(file), 'VOICE_CALL_KEY_UNAVAILABLE');
      assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a symlinked key file is refused', () => {
    const dir = tmp();
    try {
      const target = path.join(dir, 'real.key');
      fs.writeFileSync(target, `${Buffer.alloc(32, 1).toString('base64url')}\n`, { mode: 0o600 });
      const link = path.join(dir, 'voice-call.key');
      fs.symlinkSync(target, link);
      rejectsWith(() => loadOrCreateKey(link), 'VOICE_CALL_KEY_UNAVAILABLE');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a short or malformed key and a relative path are refused', () => {
    const dir = tmp();
    try {
      const file = path.join(dir, 'voice-call.key');
      fs.writeFileSync(file, 'c2hvcnQ\n', { mode: 0o600 });
      rejectsWith(() => loadOrCreateKey(file), 'VOICE_CALL_KEY_UNAVAILABLE');
      fs.writeFileSync(file, 'not base64url!\n', { mode: 0o600 });
      rejectsWith(() => loadOrCreateKey(file), 'VOICE_CALL_KEY_UNAVAILABLE');
      rejectsWith(() => loadOrCreateKey('voice-call.key'), 'VOICE_CALL_KEY_UNAVAILABLE');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
