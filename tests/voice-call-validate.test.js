'use strict';

// call_validate is the only gate between a public HTTPS endpoint and a live
// voice session in one of the operator's chats. Every refusal here is a way
// someone other than the operator, or another chat than the one /talk was
// typed in, would otherwise get a call.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { open } = require('../lib/db');
const { freshDb, cleanupDb } = require('./helpers/db-fixture');
const { createIpcHandlers } = require('../lib/ipc/handlers');
const { resolvePromptBackend } = require('../lib/prompt');
const { getSessionKey } = require('../lib/session-key');
const { createVoiceCallService } = require('../lib/voice-call/service');
const { signInitData } = require('../lib/voice-call/init-data');
const { createStartToken, verifyStartToken, loadOrCreateKey } = require('../lib/voice-call/start-token');

const BOT_TOKEN = '123456:synthetic-bot-token';
const OPERATOR = 42;
const DM = '42';
const FORUM = '-1003369922517';
const OPEN_FORUM = '-1009';
const SDK_CHAT = '77';
const OFF_CHAT = '88';
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

function baseConfig(keyFile, overrides = {}) {
  return {
    bot: {
      token: BOT_TOKEN,
      operatorUserId: OPERATOR,
      externalJobs: { enabled: true },
      voiceCallApp: { appName: 'talk', tokenKeyFile: keyFile },
      ...overrides,
    },
    chats: {
      [DM]: { name: 'Ivan DM', pm: 'cli', voiceCall: true },
      [FORUM]: {
        name: 'Shumabit@HOME', pm: 'cli', isolateTopics: true,
        topics: { 24: { name: 'Music', voiceCall: true }, 25: { name: 'Off' } },
      },
      [OPEN_FORUM]: { name: 'Shared forum', pm: 'cli', voiceCall: true, topics: { 7: 'Planning' } },
      [SDK_CHAT]: { name: 'SDK chat', voiceCall: true },
      [OFF_CHAT]: { name: 'Plain chat', pm: 'cli' },
    },
  };
}

function fixture(t, { configOverrides, dbPath: reuse } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-call-validate-'));
  const keyFile = path.join(dir, 'voice-call.key');
  const config = baseConfig(keyFile, configOverrides);
  const { db, dbPath } = reuse ? { db: open(reuse), dbPath: reuse } : freshDb('voice-call');
  const events = [];
  let clock = NOW;
  const service = createVoiceCallService({
    config, db, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }),
    getBotUsername: () => 'shumobot',
    now: () => clock,
    logEvent: (kind, detail) => events.push({ kind, detail }),
  });
  t.after(() => {
    if (!reuse) cleanupDb(dbPath, db); else { try { db.raw.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const key = () => loadOrCreateKey(keyFile);
  const token = (chatId, threadId = null, now = clock) => createStartToken({ key: key(), chatId, threadId, now }).token;
  const initData = ({ userId = OPERATOR, startParam, authDate = clock - 60_000, extra = {} } = {}) => signInitData({
    auth_date: String(Math.floor(authDate / 1000)),
    user: JSON.stringify({ id: userId, first_name: 'Ivan' }),
    ...(startParam !== undefined ? { start_param: startParam } : {}),
    ...extra,
  }, BOT_TOKEN);
  return {
    config, db, dbPath, service, events, key, token, initData,
    setNow: (ms) => { clock = ms; },
    rowCount: () => db.raw.prepare('SELECT COUNT(*) AS n FROM voice_calls').get().n,
  };
}

const refusedWith = (fn, code) => assert.throws(fn, (err) => err.code === code);

describe('call_validate', () => {
  test('the operator opening /talk\'s link gets a call and a voice_calls row', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.deepEqual(Object.keys(out).sort(), ['callId', 'chatLabel']);
    assert.match(out.callId, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(out.chatLabel, 'Ivan DM');
    const row = f.db.getVoiceCall(out.callId);
    assert.equal(row.chat_id, DM);
    assert.equal(row.thread_id, null);
    assert.equal(row.user_id, String(OPERATOR));
    assert.equal(row.status, 'active');
    assert.equal(row.started_at, NOW);
    assert.equal(row.task_count, 0);
  });

  test('a topic call is for that topic\'s own session and is labelled with it', (t) => {
    const f = fixture(t);
    const startToken = f.token(FORUM, '24');
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.equal(out.chatLabel, 'Shumabit@HOME · Music');
    assert.equal(f.db.getVoiceCall(out.callId).thread_id, '24');
  });

  test('tampered initData is refused and records nothing', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const params = new URLSearchParams(f.initData({ startParam: startToken }));
    params.set('user', JSON.stringify({ id: OPERATOR, first_name: 'Someone else' }));
    refusedWith(() => f.service.validate({ initData: params.toString(), startToken }), 'VOICE_CALL_INIT_DATA_INVALID');
    assert.equal(f.rowCount(), 0);
  });

  test('initData older than one hour is expired', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const initData = f.initData({ startParam: startToken, authDate: NOW - 61 * 60_000 });
    refusedWith(() => f.service.validate({ initData, startToken }), 'VOICE_CALL_INIT_DATA_EXPIRED');
  });

  test('a valid Telegram user who is not the operator is refused', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken }), 'VOICE_CALL_NOT_OPERATOR');
    assert.equal(f.rowCount(), 0);
  });

  test('a start token that is not the start_param Telegram signed is refused', (t) => {
    // The page could otherwise pair the operator's signed session with a
    // token for another chat.
    const f = fixture(t);
    const signedFor = f.token(DM);
    const other = f.token(FORUM, '24');
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: signedFor }), startToken: other }), 'VOICE_CALL_START_PARAM_MISMATCH');
  });

  test('initData without start_param is refused even with a valid start token', (t) => {
    // A direct Mini App link always puts its startapp value into initData,
    // so a session without one was not opened from /talk's link.
    const f = fixture(t);
    refusedWith(() => f.service.validate({ initData: f.initData(), startToken: f.token(DM) }), 'VOICE_CALL_START_PARAM_MISMATCH');
    assert.equal(f.rowCount(), 0);
  });

  test('an expired or forged start token is refused', (t) => {
    const f = fixture(t);
    const old = f.token(DM, null, NOW - 11 * 60_000);
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: old }), startToken: old }), 'VOICE_CALL_TOKEN_EXPIRED');
    const forged = createStartToken({ key: Buffer.alloc(32, 9), chatId: DM, now: NOW }).token;
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: forged }), startToken: forged }), 'VOICE_CALL_TOKEN_INVALID');
  });

  test('chat requirements: voiceCall on, external jobs on, Claude CLI or Codex, isolated topic', (t) => {
    const f = fixture(t);
    const attempt = (chatId, threadId) => {
      const startToken = f.token(chatId, threadId);
      return () => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    };
    refusedWith(attempt(OFF_CHAT), 'VOICE_CALL_NOT_ENABLED');
    refusedWith(attempt(FORUM, '25'), 'VOICE_CALL_NOT_ENABLED');
    refusedWith(attempt('12345'), 'VOICE_CALL_NOT_ENABLED');
    refusedWith(attempt(SDK_CHAT), 'VOICE_CALL_UNAVAILABLE');
    refusedWith(attempt(OPEN_FORUM, '7'), 'VOICE_CALL_UNAVAILABLE');
    assert.equal(f.rowCount(), 0);
  });

  test('external jobs off for the bot refuses every call', (t) => {
    const f = fixture(t, { configOverrides: { externalJobs: { enabled: false } } });
    const startToken = f.token(DM);
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }), 'VOICE_CALL_UNAVAILABLE');
  });

  test('a new call ends the user\'s earlier active call: one live call per user', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const first = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    f.setNow(NOW + 5000);
    const second = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.notEqual(first.callId, second.callId);
    const old = f.db.getVoiceCall(first.callId);
    assert.equal(old.status, 'ended');
    assert.equal(old.end_reason, 'superseded');
    assert.equal(old.ended_at, NOW + 5000);
    assert.equal(f.db.getVoiceCall(second.callId).status, 'active');
    assert.equal(f.events.find((e) => e.kind === 'voice-call-started' && e.detail.count === 1)?.detail.chat_id, DM);
  });

  test('call rows survive a daemon restart', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const { callId } = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    f.db.raw.close();
    const reopened = open(f.dbPath);
    t.after(() => { try { reopened.raw.close(); } catch {} });
    assert.equal(reopened.getVoiceCall(callId).status, 'active');
  });

  test('refusals are logged by code only, never with initData or the token', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const initData = f.initData({ userId: 43, startParam: startToken });
    assert.throws(() => f.service.validate({ initData, startToken }));
    assert.deepEqual(f.events, [{ kind: 'voice-call-refused', detail: { error_code: 'VOICE_CALL_NOT_OPERATOR' } }]);
  });

  test('without an operator configured nobody can call; a group adminChatId names nobody', (t) => {
    const f = fixture(t, { configOverrides: { operatorUserId: undefined, adminChatId: '-1001' } });
    const startToken = f.token(DM);
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }), 'VOICE_CALL_NOT_OPERATOR');
  });

  test('a private adminChatId is the operator when operatorUserId is unset', (t) => {
    const f = fixture(t, { configOverrides: { operatorUserId: undefined, adminChatId: String(OPERATOR) } });
    const startToken = f.token(DM);
    assert.ok(f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }).callId);
  });
});

describe('call_validate over the IPC op set', () => {
  test('the daemon\'s op set serves call_validate and passes only initData and startToken', async () => {
    const seen = [];
    const handlers = createIpcHandlers({ voiceCalls: { validate: (input) => { seen.push(input); return { callId: 'c', chatLabel: 'L' }; } } });
    const out = await handlers.call_validate({ op: 'call_validate', id: 'x', secret: 's', initData: 'i', startToken: 't', callId: 'injected' });
    assert.deepEqual(out, { callId: 'c', chatLabel: 'L' });
    assert.deepEqual(seen, [{ initData: 'i', startToken: 't' }]);
  });

  test('without the voice call service the op refuses with a stable code', async () => {
    const handlers = createIpcHandlers();
    await assert.rejects(async () => handlers.call_validate({ initData: 'i', startToken: 't' }), (err) => err.code === 'VOICE_CALL_UNAVAILABLE');
  });
});

describe('/talk start link', () => {
  test('the link is the Mini App direct link and its token names the chat and topic', (t) => {
    const f = fixture(t);
    const { url, expiresAt, label } = f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: OPERATOR });
    const m = /^https:\/\/t\.me\/shumobot\/talk\?startapp=([A-Za-z0-9_-]+)$/.exec(url);
    assert.ok(m, url);
    assert.equal(label, 'Shumabit@HOME · Music');
    assert.deepEqual(verifyStartToken(m[1], { key: f.key(), now: NOW }), { chatId: FORUM, threadId: '24', expiresAt });
    assert.equal(fs.statSync(f.config.bot.voiceCallApp.tokenKeyFile).mode & 0o777, 0o600);
  });

  test('the link from /talk opens a call for its chat', (t) => {
    const f = fixture(t);
    const { url } = f.service.createStartLink({ chatId: DM, userId: OPERATOR });
    const startToken = new URL(url).searchParams.get('startapp');
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.equal(f.db.getVoiceCall(out.callId).chat_id, DM);
  });

  test('non-operators, unconfigured bots and unknown usernames get no link', (t) => {
    const f = fixture(t);
    refusedWith(() => f.service.createStartLink({ chatId: DM, userId: 43 }), 'VOICE_CALL_NOT_OPERATOR');
    refusedWith(() => f.service.createStartLink({ chatId: SDK_CHAT, userId: OPERATOR }), 'VOICE_CALL_UNAVAILABLE');
    const g = fixture(t, { configOverrides: { voiceCallApp: { tokenKeyFile: f.config.bot.voiceCallApp.tokenKeyFile } } });
    refusedWith(() => g.service.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_NOT_CONFIGURED');
    const h = fixture(t, { configOverrides: { voiceCallApp: { appName: 'talk' } } });
    refusedWith(() => h.service.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_NOT_CONFIGURED');
    const unknown = createVoiceCallService({
      config: f.config, db: f.db, getSessionKey,
      resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config: f.config, chatId, threadId }),
      getBotUsername: () => null,
    });
    refusedWith(() => unknown.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_UNAVAILABLE');
  });

  test('app settings live in voiceCallApp, apart from the voiceCall flag', (t) => {
    // The override walk reads `voiceCall` at bot level too; settings under
    // the same name would be one key with two meanings.
    const f = fixture(t);
    const keyFile = f.config.bot.voiceCallApp.tokenKeyFile;
    const asFlagName = fixture(t, { configOverrides: { voiceCallApp: undefined, voiceCall: { appName: 'talk', tokenKeyFile: keyFile } } });
    refusedWith(() => asFlagName.service.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_NOT_CONFIGURED');
    const botWide = fixture(t, { configOverrides: { voiceCall: true } });
    assert.equal(botWide.service.isEnabled(OFF_CHAT), true);
    assert.match(botWide.service.createStartLink({ chatId: DM, userId: OPERATOR }).url, /^https:\/\/t\.me\/shumobot\/talk\?startapp=/);
  });

  test('isEnabled follows the topic → chat override walk and is off by default', (t) => {
    const f = fixture(t);
    assert.equal(f.service.isEnabled(DM), true);
    assert.equal(f.service.isEnabled(FORUM, '24'), true);
    assert.equal(f.service.isEnabled(FORUM, '25'), false);
    assert.equal(f.service.isEnabled(FORUM), false);
    assert.equal(f.service.isEnabled(OFF_CHAT), false);
  });
});
