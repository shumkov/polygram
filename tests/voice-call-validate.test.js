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
const { callKeyOf } = require('../lib/voice-call/request-ids');

const BOT_TOKEN = '123456:synthetic-bot-token';
const OPERATOR = 42;
const DM = '42';
const FORUM = '-1003369922517';
const OPEN_FORUM = '-1009';
const TEAM_FORUM = '-1010';
// Like Shumabit@UMI: topics isolated, none listed in the config.
const BARE_FORUM = '-1011';
// Like UMI markebot: a supergroup whose General takes calls.
const MARKEBOT = '-1004462674958';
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
      [TEAM_FORUM]: { name: 'Team', pm: 'cli', isolateTopics: true, voiceCall: true, topics: { 3: 'Visual', 5: { name: 'Quiet', voiceCall: false } } },
      [BARE_FORUM]: { name: 'Shumabit@UMI', pm: 'cli', isolateTopics: true, voiceCall: true },
      [MARKEBOT]: { name: 'UMI markebot', pm: 'cli', isolateTopics: true, voiceCall: true },
      [SDK_CHAT]: { name: 'SDK chat', voiceCall: true },
      [OFF_CHAT]: { name: 'Plain chat', pm: 'cli' },
    },
  };
}

function fixture(t, { configOverrides, dbPath: reuse, getChatMember = null, getRole = () => null } = {}) {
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
    getChatMember,
    getRole,
    now: () => clock,
    logEvent: (kind, detail) => events.push({ kind, detail }),
  });
  t.after(() => {
    if (!reuse) cleanupDb(dbPath, db); else { try { db.raw.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const key = () => loadOrCreateKey(keyFile);
  const token = (chatId, threadId = null, now = clock, userId = OPERATOR) => createStartToken({ key: key(), chatId, threadId, userId, now }).token;
  const initData = ({ userId = OPERATOR, firstName = 'Ivan', startParam, authDate = clock - 60_000, extra = {} } = {}) => signInitData({
    auth_date: String(Math.floor(authDate / 1000)),
    user: JSON.stringify({ id: userId, first_name: firstName }),
    ...(startParam !== undefined ? { start_param: startParam } : {}),
    ...extra,
  }, BOT_TOKEN);
  return {
    config, db, dbPath, service, events, key, token, initData,
    setNow: (ms) => { clock = ms; },
    now: () => clock,
    rowCount: () => db.raw.prepare('SELECT COUNT(*) AS n FROM voice_calls').get().n,
    row: (callId) => db.getVoiceCall(callKeyOf(callId)),
  };
}

const refusedWith = (fn, code) => assert.throws(fn, (err) => err.code === code);

describe('call_validate', () => {
  test('the operator opening /talk\'s link gets a call and a voice_calls row', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.deepEqual(Object.keys(out).sort(), ['callId', 'callerName', 'chatLabel', 'chatLink', 'context', 'engine', 'maxDurationS', 'place', 'roles', 'silenceEndS', 'superseded']);
    // Ivan, 2026-12-02: the call screen opens the call's chat to read answers.
    assert.equal(out.chatLink, 'https://t.me/shumobot');
    assert.deepEqual(out.roles, [], 'no mailbox roles configured');
    assert.deepEqual(out.place, { kind: 'private', label: 'Ivan DM', role: null });
    assert.equal(out.engine, 'elevenlabs');
    assert.match(out.callId, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(out.chatLabel, 'Ivan DM');
    assert.equal(out.callerName, 'Ivan');
    assert.deepEqual(out.superseded, []);
    const row = f.row(out.callId);
    assert.equal(row.chat_id, DM);
    assert.equal(row.thread_id, null);
    assert.equal(row.user_id, String(OPERATOR));
    assert.equal(row.status, 'active');
    assert.equal(row.started_at, NOW);
    assert.equal(row.task_count, 0);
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

  test('a valid Telegram user calling in someone else\'s private chat is refused', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM, null, NOW, 43);
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken }), 'VOICE_CALL_WRONG_USER');
    assert.equal(f.rowCount(), 0);
  });

  // In a group anyone can tap the link /talk posted. The token names who asked
  // for it; someone else's tap opens nothing and does not use the link up.
  test('a link opened by someone other than the person it was made for is refused, and still works for them', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken }), 'VOICE_CALL_WRONG_USER');
    assert.equal(f.rowCount(), 0);
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.equal(f.row(out.callId).user_id, String(OPERATOR));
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
    const forged = createStartToken({ key: Buffer.alloc(32, 9), chatId: DM, userId: OPERATOR, now: NOW }).token;
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: forged }), startToken: forged }), 'VOICE_CALL_TOKEN_INVALID');
  });

  test('chat requirements: voiceCall on, external jobs on, Claude CLI or Codex', (t) => {
    const f = fixture(t);
    const attempt = (chatId, threadId) => {
      const startToken = f.token(chatId, threadId);
      return () => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    };
    refusedWith(attempt(OFF_CHAT), 'VOICE_CALL_NOT_ENABLED');
    refusedWith(attempt('12345'), 'VOICE_CALL_NOT_ENABLED');
    refusedWith(attempt(SDK_CHAT), 'VOICE_CALL_UNAVAILABLE');
    assert.equal(f.rowCount(), 0);
  });

  // A call is the topic's own session: whoever may write there may call
  // there, and the call is theirs (the link /talk gave them names them).
  test('a member who sent /talk in a group topic gets a call there, as themself', (t) => {
    const f = fixture(t);
    const { url } = f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: 43 });
    const startToken = new URL(url).searchParams.get('startapp');
    const out = f.service.validate({ initData: f.initData({ userId: 43, firstName: 'Dina', startParam: startToken }), startToken });
    const row = f.row(out.callId);
    assert.deepEqual([row.chat_id, row.thread_id, row.user_id], [FORUM, '24', '43']);
    assert.equal(out.callerName, 'Dina');
    assert.equal(out.chatLabel, 'Shumabit@HOME · Music');
    // A supergroup topic's link: t.me/c/<id without -100>/<topic>.
    assert.equal(out.chatLink, 'https://t.me/c/3369922517/24');
  });

  // The talker speaks for the place: a role's topic gets the role's name and
  // its one-line about, from the mailbox config.
  test('a call in a role\'s topic names the role for the talker', (t) => {
    const roles = { [`${FORUM}:24`]: { name: 'instagram', about: 'Instagram organic' } };
    const f = fixture(t, { getRole: (sessionKey) => roles[sessionKey] ?? null });
    const { url } = f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: 43 });
    const startToken = new URL(url).searchParams.get('startapp');
    const out = f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken });
    assert.deepEqual(out.place, { kind: 'topic', label: 'Shumabit@HOME · Music', role: { name: 'instagram', about: 'Instagram organic' } });
  });

  // Ivan, 2026-12-02: no Open chat button in UMI markebot's General (the
  // cmo role's place): a General has no topic to link. The link is the
  // /talk message, which Telegram opens in its chat (General); a topic
  // opens at that message too.
  test('the chat link points at the /talk message: a forum\'s General gets one, a topic opens at it', (t) => {
    const f = fixture(t);
    const linkOf = (chatId, threadId, messageId) => {
      const { url } = f.service.createStartLink({ chatId, threadId, userId: 43, messageId });
      const startToken = new URL(url).searchParams.get('startapp');
      return f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken }).chatLink;
    };
    assert.equal(linkOf(MARKEBOT, null, 812), 'https://t.me/c/4462674958/812');
    assert.equal(linkOf(FORUM, '24', 9001), 'https://t.me/c/3369922517/24/9001');
    // No message known (a link posted before this version): a topic still
    // links its topic; a General has nothing to point at.
    assert.equal(linkOf(FORUM, '24', null), 'https://t.me/c/3369922517/24');
    assert.equal(linkOf(MARKEBOT, null, null), null);
  });

  test('topics inherit voiceCall from their chat, and a forum General takes calls too', (t) => {
    const f = fixture(t);
    for (const threadId of ['3', null]) {
      const { url } = f.service.createStartLink({ chatId: TEAM_FORUM, threadId, userId: 43 });
      const startToken = new URL(url).searchParams.get('startapp');
      const out = f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken });
      assert.equal(f.row(out.callId).thread_id, threadId);
      // No link without a supergroup topic to point at: the screen then has
      // no chat button.
      assert.equal(out.chatLink, null);
    }
    // A topic that turns it off takes none; nor does a topic in a forum that
    // does not isolate topics (its topics share the forum's one session),
    // and the refusal says so.
    refusedWith(() => f.service.createStartLink({ chatId: TEAM_FORUM, threadId: '5', userId: 43 }), 'VOICE_CALL_NOT_ENABLED');
    assert.throws(() => f.service.createStartLink({ chatId: OPEN_FORUM, threadId: '7', userId: 43 }),
      (err) => err.code === 'VOICE_CALL_UNAVAILABLE' && /topics share one session/.test(err.message));
  });

  // Ivan, 2026-12-01: chat-level voiceCall covers every topic of a chat that
  // isolates topics, listed in its config or not, as typed messages there get
  // a session per topic. The thread id comes from a real /talk in the topic.
  test('a topic not listed in the config of a chat that isolates topics takes calls, in its own session', (t) => {
    const f = fixture(t);
    for (const [chatId, threadId, label] of [[BARE_FORUM, '77', 'Shumabit@UMI · 77'], [TEAM_FORUM, '8', 'Team · 8']]) {
      const link = f.service.createStartLink({ chatId, threadId, userId: 43 });
      assert.equal(link.label, label);
      const startToken = new URL(link.url).searchParams.get('startapp');
      const out = f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken });
      assert.equal(f.row(out.callId).thread_id, threadId);
      assert.deepEqual([out.place.kind, out.place.label], ['topic', label]);
      f.setNow(f.now() + 1000);
    }
  });

  test('a private chat takes calls only from its own person', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM, null, NOW, 43);
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken }), 'VOICE_CALL_WRONG_USER');
    assert.equal(f.rowCount(), 0);
  });

  // A typed message stops when its sender leaves the group; so does a call.
  test('a group call needs the caller to be a member: proof older than ten minutes, or none, refuses', (t) => {
    const f = fixture(t);
    const minted = f.token(FORUM, '24', NOW, 43);
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: minted }), startToken: minted }), 'VOICE_CALL_NOT_MEMBER');
    f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: 43 });
    f.setNow(NOW + 11 * 60_000);
    const late = f.token(FORUM, '24', NOW + 11 * 60_000, 43);
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: late }), startToken: late }), 'VOICE_CALL_NOT_MEMBER');
    assert.equal(f.rowCount(), 0);
  });

  test('prepare asks Telegram about the caller a start token names; one who left is refused', async (t) => {
    const answers = [{ status: 'member' }, { status: 'left' }];
    const lookups = [];
    const f = fixture(t, { getChatMember: async (chatId, userId) => { lookups.push([chatId, userId]); return answers.shift(); } });
    const startToken = f.token(FORUM, '24', NOW, 43);
    await f.service.prepare({ startToken });
    assert.ok(f.service.validate({ initData: f.initData({ userId: 43, startParam: startToken }), startToken }).callId);
    f.setNow(NOW + 2 * 60_000);
    const next = f.token(FORUM, '24', NOW + 2 * 60_000, 43);
    await f.service.prepare({ startToken: next });
    refusedWith(() => f.service.validate({ initData: f.initData({ userId: 43, startParam: next }), startToken: next }), 'VOICE_CALL_NOT_MEMBER');
    assert.deepEqual(lookups, [[FORUM, 43], [FORUM, 43]]);
    // A forged token and a private chat ask Telegram nothing.
    await f.service.prepare({ startToken: createStartToken({ key: Buffer.alloc(32, 9), chatId: FORUM, threadId: '24', userId: 44, now: NOW }).token });
    await f.service.prepare({ startToken: f.token(DM) });
    await f.service.prepare({ startToken: 'garbage' });
    assert.equal(lookups.length, 2);
  });

  // GPT-Live bills per minute and anyone in a group may call: a day's
  // minutes per place and a month's per bot are capped.
  test('a call gets the time left, at most an hour; less than 2 minutes left refuses /talk and the call', (t) => {
    const f = fixture(t, { configOverrides: { voiceCallDailyMinutes: 30 } });
    f.config.bot.voiceCallApp.monthlyMinutes = 1000;
    const used = (minutes, chatId = DM) => {
      const key = `used-${Math.random()}`;
      f.db.startVoiceCall({ call_id: key, chat_id: chatId, thread_id: null, user_id: '9', started_at: f.now() - minutes * 60_000 - 1000 });
      f.db.endVoiceCall({ call_id: key, end_reason: 'page-end', now: f.now() - 1000 });
    };
    used(20);
    let startToken = f.token(DM);
    assert.equal(f.service.createStartLink({ chatId: DM, userId: OPERATOR }).minutesLeft, 10);
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.equal(out.maxDurationS, 600);
    f.db.endVoiceCall({ call_id: callKeyOf(out.callId), end_reason: 'page-end', now: f.now() + 9 * 60_000 });
    f.setNow(f.now() + 9 * 60_000);
    refusedWith(() => f.service.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_LIMIT_REACHED');
    startToken = f.token(DM);
    const rows = f.rowCount();
    refusedWith(() => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }), 'VOICE_CALL_LIMIT_REACHED');
    assert.equal(f.rowCount(), rows, 'a refused call writes no row and leaves its link usable');
    // The monthly total counts every place of the bot.
    f.config.bot.voiceCallApp.monthlyMinutes = 30;
    f.config.bot.voiceCallDailyMinutes = 500;
    refusedWith(() => f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: OPERATOR }), 'VOICE_CALL_LIMIT_REACHED');
    assert.match(String((() => { try { f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: OPERATOR }); } catch (e) { return e.message; } })()), /month/);
  });

  test('with time to spare a call gets an hour', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    assert.equal(f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }).maxDurationS, 3600);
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
    const next = f.token(DM);
    const second = f.service.validate({ initData: f.initData({ startParam: next }), startToken: next });
    assert.notEqual(first.callId, second.callId);
    const old = f.row(first.callId);
    assert.equal(old.status, 'ended');
    assert.equal(old.end_reason, 'superseded');
    assert.equal(old.ended_at, NOW + 5000);
    assert.equal(f.row(second.callId).status, 'active');
    // The talk service finalizes the calls this one ended: it gets their
    // keys (never the daemon's copy of a callId; it keeps none).
    assert.deepEqual(second.superseded, [callKeyOf(first.callId)]);
    assert.equal(f.events.find((e) => e.kind === 'voice-call-started' && e.detail.count === 1)?.detail.chat_id, DM);
  });

  test('call rows survive a daemon restart', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const { callId } = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    f.db.raw.close();
    const reopened = open(f.dbPath);
    t.after(() => { try { reopened.raw.close(); } catch {} });
    assert.equal(reopened.getVoiceCall(callKeyOf(callId)).status, 'active');
  });

  test('a start token opens one call: a replay of the same link is refused and changes nothing', (t) => {
    // initData stays valid for an hour and the token for ten minutes, so
    // without this a captured pair would open a second call (and end the
    // first) until both expire.
    const f = fixture(t);
    const startToken = f.token(DM);
    const initData = f.initData({ startParam: startToken });
    const first = f.service.validate({ initData, startToken });
    refusedWith(() => f.service.validate({ initData, startToken }), 'VOICE_CALL_TOKEN_USED');
    assert.equal(f.rowCount(), 1);
    assert.equal(f.row(first.callId).status, 'active');
    assert.equal(f.events.at(-1).detail.error_code, 'VOICE_CALL_TOKEN_USED');
  });

  test('the daemon stores and logs the call key, never the callId the talk service holds', (t) => {
    // Agent sessions run as the daemon's user and can read its database; a
    // callId found there would let one submit tasks into the call's chat.
    const f = fixture(t);
    const startToken = f.token(DM);
    const { callId } = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.equal(f.db.getVoiceCall(callId), null);
    const dump = JSON.stringify(f.db.raw.prepare('SELECT * FROM voice_calls').all()) + JSON.stringify(f.events);
    assert.ok(!dump.includes(callId));
    assert.ok(f.row(callId).start_token_hash.match(/^[0-9a-f]{64}$/));
    assert.ok(!dump.includes(startToken));
  });

  test('the call starts with the recent text of its own chat, secrets masked', (t) => {
    const f = fixture(t);
    const insert = (chat, thread, msgId, text, direction = 'in') => f.db.insertMessage({
      chat_id: chat, thread_id: thread, msg_id: msgId, direction, ts: NOW - 60_000 + msgId, user: direction === 'in' ? 'Ivan Shumkov' : 'shumobot',
      user_id: null, text, reply_to_id: null, bot_name: 'shumabit', source: 'telegram', session_id: null, model: null, effort: null,
    });
    insert(DM, null, 1, 'Play something calm');
    insert(DM, null, 2, 'Done: a calm playlist is on.', 'out');
    insert(FORUM, null, 3, 'Another chat entirely');
    insert(DM, null, 5, 'the token is ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij please keep it');
    insert(DM, null, 6, '   ');
    const startToken = f.token(DM);
    const { context } = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    const lines = context.split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^\[2026-11-29 11:59 UTC\] Ivan Shumkov: Play something calm$/);
    // In a group someone else may share the caller's first name: the
    // caller's own lines are marked by user id.
    f.db.insertMessage({ chat_id: DM, thread_id: null, msg_id: 7, direction: 'in', ts: NOW - 30_000, user: 'Ivan Shumkov',
      user_id: String(OPERATOR), text: 'Mine', reply_to_id: null, bot_name: 'shumabit', source: 'telegram', session_id: null, model: null, effort: null });
    f.setNow(NOW + 1000);
    const next = f.token(DM);
    const marked = f.service.validate({ initData: f.initData({ startParam: next }), startToken: next }).context.split('\n');
    assert.match(marked.at(-1), /\] Ivan Shumkov \(caller\): Mine$/);
    assert.ok(!marked[0].includes('(caller)'), 'a line without the caller\'s user id is not theirs');
    // Another member cannot put the mark in their own name.
    f.db.insertMessage({ chat_id: DM, thread_id: null, msg_id: 8, direction: 'in', ts: NOW - 20_000, user: 'Ivan (Caller)',
      user_id: '999', text: 'Not me', reply_to_id: null, bot_name: 'shumabit', source: 'telegram', session_id: null, model: null, effort: null });
    f.setNow(NOW + 2000);
    const again = f.token(DM);
    const lines2 = f.service.validate({ initData: f.initData({ startParam: again }), startToken: again }).context.split('\n');
    assert.match(lines2.find((l) => l.endsWith('Not me')), /\] Ivan: Not me$/);
    assert.equal(lines2.filter((l) => l.includes('(caller)')).length, 1);
    assert.match(lines[1], /shumobot: Done: a calm playlist is on\.$/);
    assert.ok(!context.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'), 'a secret never reaches the talker');
    assert.ok(!context.includes('Another chat'));
  });

  test('a topic\'s context is that topic\'s own text (for when topics take calls again)', (t) => {
    const { buildCallContext } = require('../lib/voice-call/context');
    const f = fixture(t);
    const insert = (thread, msgId, text) => f.db.insertMessage({
      chat_id: FORUM, thread_id: thread, msg_id: msgId, direction: 'in', ts: NOW - 60_000 + msgId, user: 'Ivan',
      user_id: null, text, reply_to_id: null, bot_name: 'shumabit', source: 'telegram', session_id: null, model: null, effort: null,
    });
    insert('24', 1, 'Play something calm');
    insert(null, 2, 'General chatter');
    insert('25', 3, 'Another topic');
    assert.deepEqual(buildCallContext(f.db, { chatId: FORUM, threadId: '24' }, { since: '30d' }).split('\n').map((l) => l.replace(/^\[[^\]]+\] /, '')), ['Ivan: Play something calm']);
    assert.deepEqual(buildCallContext(f.db, { chatId: FORUM, threadId: null }, { since: '30d' }).split('\n').map((l) => l.replace(/^\[[^\]]+\] /, '')), ['Ivan: General chatter']);
  });

  test('refusals are logged by code only, never with initData or the token', (t) => {
    const f = fixture(t);
    const startToken = f.token(DM);
    const initData = f.initData({ userId: 43, startParam: startToken });
    assert.throws(() => f.service.validate({ initData, startToken }));
    assert.deepEqual(f.events, [{ kind: 'voice-call-refused', detail: { error_code: 'VOICE_CALL_WRONG_USER' } }]);
  });

  test('calls do not depend on an operator being configured', (t) => {
    const f = fixture(t, { configOverrides: { operatorUserId: undefined, adminChatId: undefined } });
    const startToken = f.token(DM);
    assert.ok(f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }).callId);
  });
});

describe('call_validate over the IPC op set', () => {
  test('the daemon\'s op set serves call_validate: membership refreshed first, then only initData and startToken', async () => {
    const seen = [];
    const handlers = createIpcHandlers({ voiceCalls: {
      prepare: async (input) => { seen.push(['prepare', input]); },
      validate: (input) => { seen.push(['validate', input]); return { callId: 'c', chatLabel: 'L' }; },
    } });
    const out = await handlers.call_validate({ op: 'call_validate', id: 'x', secret: 's', initData: 'i', startToken: 't', callId: 'injected' });
    assert.deepEqual(out, { callId: 'c', chatLabel: 'L' });
    assert.deepEqual(seen, [['prepare', { startToken: 't' }], ['validate', { initData: 'i', startToken: 't' }]]);
  });

  test('without the voice call service the op refuses with a stable code', async () => {
    const handlers = createIpcHandlers();
    await assert.rejects(async () => handlers.call_validate({ initData: 'i', startToken: 't' }), (err) => err.code === 'VOICE_CALL_UNAVAILABLE');
  });
});

describe('/talk start link', () => {
  test('the link is the Mini App direct link and its token names the chat', (t) => {
    const f = fixture(t);
    const { url, expiresAt, label } = f.service.createStartLink({ chatId: DM, userId: OPERATOR });
    const m = /^https:\/\/t\.me\/shumobot\/talk\?startapp=([A-Za-z0-9_-]+)$/.exec(url);
    assert.ok(m, url);
    assert.equal(label, 'Ivan DM');
    assert.deepEqual(verifyStartToken(m[1], { key: f.key(), now: NOW }), { chatId: DM, threadId: null, userId: String(OPERATOR), expiresAt, messageId: null });
    assert.equal(fs.statSync(f.config.bot.voiceCallApp.tokenKeyFile).mode & 0o777, 0o600);
  });

  test('the link from /talk opens a call for its chat', (t) => {
    const f = fixture(t);
    const { url } = f.service.createStartLink({ chatId: DM, userId: OPERATOR });
    const startToken = new URL(url).searchParams.get('startapp');
    const out = f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    assert.equal(f.row(out.callId).chat_id, DM);
  });

  test('anyone gets a link for themself; unconfigured bots and unknown usernames give none', (t) => {
    const f = fixture(t);
    const { url } = f.service.createStartLink({ chatId: FORUM, threadId: '24', userId: 43 });
    assert.equal(verifyStartToken(new URL(url).searchParams.get('startapp'), { key: f.key(), now: NOW }).userId, '43');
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
    // A call gets a typed message's rights from whoever may write there, so
    // a bot-wide or default switch would open every group and DM: voiceCall
    // is read from the topic and the chat only.
    const botWide = fixture(t, { configOverrides: { voiceCall: true } });
    assert.equal(botWide.service.isEnabled(OFF_CHAT), false);
    refusedWith(() => botWide.service.createStartLink({ chatId: OFF_CHAT, userId: 88 }), 'VOICE_CALL_NOT_ENABLED');
    assert.equal(botWide.service.isEnabled(DM), true, 'a chat\'s own switch still works');
    const viaDefaults = fixture(t);
    viaDefaults.config.defaults = { voiceCall: true };
    assert.equal(viaDefaults.service.isEnabled(OFF_CHAT), false);
  });

  describe('voice engine', () => {
    let tick = 0;
    const openCall = (f) => {
      // A fresh start token per call: one link opens one call.
      f.setNow(NOW + (tick += 1000));
      const startToken = f.token(DM);
      return f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    };

    test('a chat set to openai gets GPT-Live with voice marin, waking on speech and never pausing, by default', (t) => {
      // Ivan's call on 0.63.1 with no wake policy connected but GPT-Live
      // heard nothing for 53 s; on 0.70.2 a result that finished while the
      // session was paused (idleTimeoutS 60) was never spoken. null: wake
      // on speech, no pause.
      const f = fixture(t);
      f.config.chats[DM].voiceCallEngine = 'openai';
      const out = openCall(f);
      assert.equal(out.engine, 'openai');
      assert.deepEqual(out.openai, { voice: 'marin', idleTimeoutS: null });
      const started = f.events.find((e) => e.kind === 'voice-call-started');
      assert.equal(started.detail.provider, 'openai');
    });

    test('the chat wins over the bot, the bot over defaults, field by field for voiceCallOpenAI', (t) => {
      const f = fixture(t, { configOverrides: { voiceCallEngine: 'openai', voiceCallOpenAI: { voice: 'cedar', idleTimeoutS: 30 } } });
      f.config.defaults = { voiceCallEngine: 'elevenlabs', voiceCallOpenAI: { voice: 'juni' } };
      f.config.chats[DM].voiceCallOpenAI = { idleTimeoutS: 0 };
      const first = openCall(f);
      assert.equal(first.engine, 'openai');
      assert.deepEqual(first.openai, { voice: 'cedar', idleTimeoutS: 0 });
      // null in the chat undoes the bot's pause.
      f.config.chats[DM].voiceCallOpenAI = { idleTimeoutS: null };
      assert.deepEqual(openCall(f).openai, { voice: 'cedar', idleTimeoutS: null });
      f.config.chats[DM].voiceCallEngine = 'elevenlabs';
      const out = openCall(f);
      assert.equal(out.engine, 'elevenlabs');
      assert.equal(out.openai, undefined);
    });

    test('an engine, voice or standby that is set but not understood refuses the call and /talk, and uses no token', (t) => {
      for (const [field, value] of [
        ['voiceCallEngine', 'gpt'],
        ['voiceCallEngine', 'OpenAI'],
        ['voiceCallOpenAI', { voice: 'Marin Voice' }],
        ['voiceCallOpenAI', { idleTimeoutS: 3 }],
        ['voiceCallOpenAI', { idleTimeoutS: 61 }],
        ['voiceCallOpenAI', { idleTimeoutS: '60' }],
      ]) {
        const f = fixture(t);
        f.config.chats[DM].voiceCallEngine = field === 'voiceCallEngine' ? value : 'openai';
        if (field === 'voiceCallOpenAI') f.config.chats[DM].voiceCallOpenAI = value;
        const startToken = f.token(DM);
        refusedWith(() => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }), 'VOICE_CALL_NOT_CONFIGURED');
        refusedWith(() => f.service.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_NOT_CONFIGURED');
        // Fixed, the same link still opens its call.
        f.config.chats[DM].voiceCallEngine = 'elevenlabs';
        assert.equal(f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }).engine, 'elevenlabs');
      }
    });
  });

  describe('silence end', () => {
    // A forgotten call ends by itself after voiceCallSilenceEndS of silence;
    // the talk service needs the chat's value with the call.
    let tick = 0;
    const openCall = (f) => {
      f.setNow(NOW + (tick += 1000));
      const startToken = f.token(DM);
      return f.service.validate({ initData: f.initData({ startParam: startToken }), startToken });
    };

    test('ten minutes by default; the chat wins over the bot, the bot over defaults; 0 turns it off', (t) => {
      const f = fixture(t);
      assert.equal(openCall(f).silenceEndS, 600);
      f.config.defaults = { voiceCallSilenceEndS: 900 };
      assert.equal(openCall(f).silenceEndS, 900);
      f.config.bot.voiceCallSilenceEndS = 300;
      assert.equal(openCall(f).silenceEndS, 300);
      f.config.chats[DM].voiceCallSilenceEndS = 0;
      assert.equal(openCall(f).silenceEndS, 0);
    });

    test('a value set but not understood refuses the call and /talk, and uses no token', (t) => {
      for (const value of [59, 3601, -1, 1.5, '600']) {
        const f = fixture(t);
        f.config.chats[DM].voiceCallSilenceEndS = value;
        const startToken = f.token(DM);
        refusedWith(() => f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }), 'VOICE_CALL_NOT_CONFIGURED');
        refusedWith(() => f.service.createStartLink({ chatId: DM, userId: OPERATOR }), 'VOICE_CALL_NOT_CONFIGURED');
        delete f.config.chats[DM].voiceCallSilenceEndS;
        assert.equal(f.service.validate({ initData: f.initData({ startParam: startToken }), startToken }).silenceEndS, 600, String(value));
      }
    });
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
