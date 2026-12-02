'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createStartToken, verifyStartToken, loadOrCreateKey, DEFAULT_TTL_MS, TOKEN_CHARS,
} = require('../lib/voice-call/start-token');

const KEY = Buffer.alloc(32, 7);
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const rejectsWith = (fn, code) => assert.throws(fn, (err) => err.code === code);

function flipChar(token, index) {
  const c = token[index];
  return token.slice(0, index) + (c === 'A' ? 'B' : 'A') + token.slice(index + 1);
}

describe('voice call start token', () => {
  test('a token names the chat, topic and person it was made for', () => {
    const { token, expiresAt } = createStartToken({ key: KEY, chatId: '-1003369922517', threadId: '24', userId: '451328391', now: NOW });
    assert.equal(expiresAt, NOW + DEFAULT_TTL_MS);
    assert.deepEqual(verifyStartToken(token, { key: KEY, now: NOW }), {
      chatId: '-1003369922517', threadId: '24', userId: '451328391', expiresAt, messageId: null,
    });
  });

  // Ivan, 2026-12-02: the call screen's chat button links the message that
  // asked for the call (a forum's General has no topic to link).
  test('a token carries the message that asked for it', () => {
    const { token } = createStartToken({ key: KEY, chatId: '-1004462674958', userId: '451328391', messageId: 1234, now: NOW });
    assert.equal(verifyStartToken(token, { key: KEY, now: NOW }).messageId, '1234');
    for (const messageId of [-1, 0.5, 'x', 2 ** 48]) {
      assert.throws(() => createStartToken({ key: KEY, chatId: '1', userId: '1', messageId, now: NOW }), TypeError, String(messageId));
    }
  });

  // A link /talk posted before this version still opens its call while it
  // lives (ten minutes), with no message to link.
  test('a version 2 token (no message) is still accepted, with messageId null', () => {
    const body = Buffer.alloc(25);
    body.writeUInt8(2, 0);
    body.writeBigInt64BE(BigInt('-1004462674958'), 1);
    body.writeUInt32BE(0, 9);
    body.writeBigInt64BE(BigInt('451328391'), 13);
    body.writeUInt32BE(Math.floor((NOW + DEFAULT_TTL_MS) / 1000), 21);
    const v2 = Buffer.concat([body, crypto.createHmac('sha256', KEY).update(body).digest()]).toString('base64url');
    assert.equal(v2.length, 76);
    assert.deepEqual(verifyStartToken(v2, { key: KEY, now: NOW }), {
      chatId: '-1004462674958', threadId: null, userId: '451328391', expiresAt: Math.floor((NOW + DEFAULT_TTL_MS) / 1000) * 1000, messageId: null,
    });
    rejectsWith(() => verifyStartToken(flipChar(v2, 10), { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
  });

  // In a group anyone may tap the link /talk posts: the token says who asked
  // for it, so only that person's Telegram can open the call.
  test('a token cannot be made without the person who asked for it', () => {
    for (const userId of [undefined, null, '', '0', '-5', 'abc', '1.5', 2 ** 53]) {
      assert.throws(() => createStartToken({ key: KEY, chatId: '-1003369922517', userId, now: NOW }), TypeError, String(userId));
    }
  });

  test('a token from before the caller was bound (version 1) is refused', () => {
    const body = Buffer.alloc(17);
    body.writeUInt8(1, 0);
    body.writeBigInt64BE(BigInt('-1003369922517'), 1);
    body.writeUInt32BE(24, 9);
    body.writeUInt32BE(Math.floor((NOW + DEFAULT_TTL_MS) / 1000), 13);
    const v1 = Buffer.concat([body, crypto.createHmac('sha256', KEY).update(body).digest()]).toString('base64url');
    rejectsWith(() => verifyStartToken(v1, { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
  });

  test('a token without a topic reads back with threadId null', () => {
    const { token } = createStartToken({ key: KEY, chatId: 123456789, userId: 123456789, now: NOW });
    assert.equal(verifyStartToken(token, { key: KEY, now: NOW }).threadId, null);
  });

  test('the token fits Telegram startapp: base64url characters, well under 512', () => {
    const { token } = createStartToken({ key: KEY, chatId: '-1003369922517', threadId: '2147483647', userId: '9007199254740991', now: NOW });
    assert.match(token, /^[A-Za-z0-9_-]+$/);
    assert.ok(token.length <= 512);
  });

  test('changing any character (another chat, topic, person or expiry) breaks the HMAC', () => {
    const { token } = createStartToken({ key: KEY, chatId: '-1003369922517', threadId: '24', userId: '451328391', now: NOW });
    for (const i of [1, 4, 13, 18, 22, 28, 32, 40, 60, token.length - 2]) {
      rejectsWith(() => verifyStartToken(flipChar(token, i), { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
    }
  });

  test('a token made with another key is refused', () => {
    const { token } = createStartToken({ key: Buffer.alloc(32, 8), chatId: '1', userId: '1', now: NOW });
    rejectsWith(() => verifyStartToken(token, { key: KEY, now: NOW }), 'VOICE_CALL_TOKEN_INVALID');
  });

  // 63 bytes (57 before message ids) are a whole number of base64 groups:
  // every character carries data, so a token has exactly one spelling (no
  // unused low bits to vary).
  test('a token has one spelling: every character carries data', () => {
    const { token } = createStartToken({ key: KEY, chatId: '1', userId: '1', now: NOW });
    assert.equal(token.length, TOKEN_CHARS);
    assert.equal(TOKEN_CHARS, 84);
    assert.equal(Buffer.from(token, 'base64url').length * 4, TOKEN_CHARS * 3);
  });

  test('a token is valid for ten minutes and expired after', () => {
    const { token } = createStartToken({ key: KEY, chatId: '1', userId: '1', now: NOW });
    assert.equal(verifyStartToken(token, { key: KEY, now: NOW + DEFAULT_TTL_MS - 1000 }).chatId, '1');
    rejectsWith(() => verifyStartToken(token, { key: KEY, now: NOW + DEFAULT_TTL_MS + 1000 }), 'VOICE_CALL_TOKEN_EXPIRED');
  });

  test('malformed tokens are invalid', () => {
    const { token } = createStartToken({ key: KEY, chatId: '1', userId: '1', now: NOW });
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
      const { token } = createStartToken({ key: first, chatId: '5', userId: '5', now: NOW });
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
