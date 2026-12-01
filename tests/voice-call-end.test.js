'use strict';

// The transcript is how a voice call reaches the agent's session
// afterwards, so a text follow-up has the context. These tests pin that
// nothing is posted to the chat, that the session gets the transcript once,
// secrets masked, as a silent job within the 32 KB job limit, and that a call
// that never started gives its single-use link back.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { freshDb, cleanupDb } = require('./helpers/db-fixture');
const { resolvePromptBackend } = require('../lib/prompt');
const { getSessionKey } = require('../lib/session-key');
const { createVoiceCallService } = require('../lib/voice-call/service');
const { signInitData } = require('../lib/voice-call/init-data');
const { createStartToken, loadOrCreateKey } = require('../lib/voice-call/start-token');
const { callKeyOf } = require('../lib/voice-call/request-ids');
const { createExternalJobService } = require('../lib/external-jobs/service');
const { createExternalJobTargetResolver } = require('../lib/external-jobs/runtime');
const { tailWithin, MAX_JOB_TRANSCRIPT_BYTES } = require('../lib/voice-call/transcript');

const BOT_TOKEN = '123456:synthetic-bot-token';
const OPERATOR = 42;
const DM = '42';
const FORUM = '-1003369922517';
const PRIVATE_CLI = '4242';
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

function fixture(t, { send } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-call-end-'));
  const keyFile = path.join(dir, 'voice-call.key');
  const config = {
    bot: { token: BOT_TOKEN, operatorUserId: OPERATOR, externalJobs: { enabled: true }, voiceCallApp: { appName: 'talk', tokenKeyFile: keyFile } },
    chats: {
      [DM]: { name: 'Ivan DM', pm: 'cli', voiceCall: true },
      [FORUM]: { name: 'Shumabit@HOME', pm: 'cli', isolateTopics: true, topics: { 24: { name: 'Music', voiceCall: true } } },
      [PRIVATE_CLI]: { name: 'Second DM', pm: 'cli', voiceCall: true },
    },
  };
  const { db, dbPath } = freshDb('voice-call-end');
  let clock = NOW;
  const sent = [];
  let nextMessage = 100;
  const tg = async (bot, method, params, meta) => {
    sent.push({ method, params, meta });
    if (send) await send(method, params);
    return { message_id: nextMessage++ };
  };
  const resolveBackend = ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId });
  let jobs = null;
  let jobsAbsent = false;
  const service = createVoiceCallService({
    config, db, getSessionKey, resolveBackend, getBotUsername: () => 'shumobot', getJobs: () => (jobsAbsent ? null : jobs),
    bot: { id: 'bot' }, tg, botName: 'shumabit', now: () => clock, logEvent: () => {}, logger: { warn() {}, error() {}, log() {} },
  });
  const realJobs = createExternalJobService({
    config, db, botName: 'shumabit', now: () => clock,
    resolveTarget: createExternalJobTargetResolver({ config, getSessionKey, resolveBackend }),
    dispatch: async () => ({ deferred: true }), deliverPart: async () => ({}), logger: { error() {}, warn() {} },
  });
  // The next `failing` submits throw with `failCode` (a busy database by default).
  let failing = 0;
  let failCode = 'SQLITE_BUSY';
  jobs = new Proxy(realJobs, {
    get(target, prop) {
      if (prop === 'submit' && failing > 0) {
        return () => { failing -= 1; throw Object.assign(new Error('refused'), { code: failCode }); };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  t.after(() => { cleanupDb(dbPath, db); fs.rmSync(dir, { recursive: true, force: true }); });
  // A private chat's own person calls there; in a group the operator, who
  // just sent /talk there (which proves membership).
  const link = (chatId = DM, threadId = null) => {
    const userId = /^[1-9]/.test(String(chatId)) ? Number(chatId) : OPERATOR;
    if (userId === OPERATOR && String(chatId) !== DM) service.createStartLink({ chatId, threadId, userId });
    const startToken = createStartToken({ key: loadOrCreateKey(keyFile), chatId, threadId, userId, now: clock }).token;
    const initData = signInitData({ auth_date: String(Math.floor((clock - 60_000) / 1000)), user: JSON.stringify({ id: userId, first_name: 'Ivan' }), start_param: startToken }, BOT_TOKEN);
    return { initData, startToken };
  };
  const open = (chatId, threadId) => service.validate(link(chatId, threadId)).callId;
  const endJob = (callId, chatId = DM) => db.raw.prepare('SELECT * FROM external_jobs WHERE route_id=? AND request_id=?').get(`session:${chatId}`, `voice-call-end:${callKeyOf(callId)}`);
  return {
    config, db, service, sent, link, open, endJob, setNow: (ms) => { clock = ms; },
    failSubmits: (n, code = 'SQLITE_BUSY') => { failing = n; failCode = code; }, setJobsAbsent: (absent) => { jobsAbsent = absent; },
  };
}

const TRANSCRIPT = 'Ivan: Сколько заказов на этой неделе?\nShumabit: Секунду, уточню.\nShumabit → agent: Count this week\'s orders\n(result of task t1 arrived)\nShumabit: Двенадцать заказов, детали в чате.';

describe('call_end', () => {
  test('the end of a call posts nothing to the chat: the session gets the transcript in a silent job', async (t) => {
    // Ivan, after a real call (0.62.0): a long call's transcript in the chat
    // is too long to be useful. The session keeps it for text follow-ups.
    const f = fixture(t);
    const callId = f.open(PRIVATE_CLI);
    f.service.submit({ callId, taskId: 't1', task: 'orders' });
    const long = Array.from({ length: 200 }, (_, i) => `Ivan: line ${i}`).join('\n');
    f.setNow(NOW + 12 * 60_000);
    const out = await f.service.end({ callId, transcript: long, reason: 'page-end' });
    assert.deepEqual(f.sent, [], 'no message, no document');
    assert.equal(out.posted, undefined);
    assert.equal(out.jobSubmitted, true);
    const job = f.endJob(callId, PRIVATE_CLI);
    assert.match(job.task, /^\[Voice call ended\] A live voice call in this chat has ended \(Voice call · 12 min · 1 task\)\./);
    assert.match(job.task, /It was not posted in the chat/);
    assert.equal(JSON.parse(job.payload).voiceCall.transcript, long);
    // A shared topic can hold several people's calls: the job says whose.
    assert.deepEqual(JSON.parse(job.payload).voiceCall.caller, { user: 'Ivan', userId: PRIVATE_CLI });
    assert.ok(f.db.getVoiceCall(callKeyOf(callId)).finalized_at);
  });

  test('a call that ended for silence posts one short line in its chat, once; no other end posts anything', async (t) => {
    // A forgotten call ends by itself after its silence; the person sees
    // why in the chat. Nothing else: no transcript, no summary.
    const f = fixture(t);
    const callId = f.open(PRIVATE_CLI);
    f.failSubmits(1);
    await assert.rejects(f.service.end({ callId, transcript: TRANSCRIPT, reason: 'silence' }), (err) => err.code === 'VOICE_CALL_END_JOB_FAILED');
    assert.deepEqual(f.sent.map((m) => [m.method, m.params.chat_id, m.params.text, m.params.message_thread_id]),
      [['sendMessage', PRIVATE_CLI, 'Call ended after 10 minutes of silence.', undefined]]);
    assert.equal(f.sent[0].meta.source, 'voice-call-silence');
    // The talk service hands it over again: the line is not posted twice.
    const out = await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'silence' });
    assert.equal(out.jobSubmitted, true);
    assert.equal(f.sent.length, 1);
    assert.equal(f.db.getVoiceCall(callKeyOf(callId)).end_reason, 'silence');
    // The End button and every other reason post nothing.
    for (const [i, reason] of ['page-end', 'idle', 'max-duration', 'voice-ended'].entries()) {
      // A start token per link: a fresh one each time.
      f.setNow(NOW + (i + 1) * 1000);
      const other = f.open(DM);
      await f.service.end({ callId: other, transcript: TRANSCRIPT, reason });
    }
    assert.equal(f.sent.length, 1);
  });

  test('the line follows the chat\'s setting, and a failed post does not hold the hand-over', async (t) => {
    const f = fixture(t, { send: async () => { throw Object.assign(new Error('Forbidden'), { code: 403 }); } });
    f.config.chats[DM].voiceCallSilenceEndS = 300;
    const callId = f.open(DM);
    const out = await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'silence' });
    assert.equal(f.sent[0].params.text, 'Call ended after 5 minutes of silence.');
    assert.equal(out.jobSubmitted, true, 'the transcript still reached the session');
    assert.ok(f.db.getVoiceCall(callKeyOf(callId)).finalized_at);
  });

  test('a call whose capped time ran out is recorded as such and posts nothing', async (t) => {
    const f = fixture(t);
    const callId = f.open();
    assert.equal((await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'time-limit' })).jobSubmitted, true);
    assert.equal(f.db.getVoiceCall(callKeyOf(callId)).end_reason, 'time-limit');
    assert.deepEqual(f.sent, []);
  });

  test('once only: a repeat is a duplicate and submits nothing more', async (t) => {
    const f = fixture(t);
    const callId = f.open();
    assert.equal((await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' })).jobSubmitted, true);
    assert.deepEqual(await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'idle' }), { ended: true, duplicate: true });
    assert.equal(f.db.raw.prepare("SELECT COUNT(*) n FROM external_jobs WHERE request_id LIKE 'voice-call-end:%'").get().n, 1);
    assert.deepEqual(f.sent, []);
  });

  test('a session that cannot take the transcript now leaves the call open to a retry, so the transcript is not lost', async (t) => {
    // The end job is the only place the transcript goes: a failed submit
    // must not finalize the call, or the talk service's retry is a duplicate.
    const f = fixture(t);
    const callId = f.open();
    f.failSubmits(1);
    await assert.rejects(f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' }), (err) => err.code === 'VOICE_CALL_END_JOB_FAILED');
    assert.equal(f.db.getVoiceCall(callKeyOf(callId)).finalized_at, null);
    assert.equal(f.endJob(callId), undefined);
    const out = await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' });
    assert.deepEqual(out, { ended: true, jobSubmitted: true });
    assert.ok(f.db.getVoiceCall(callKeyOf(callId)).finalized_at);
    assert.equal(JSON.parse(f.endJob(callId).payload).voiceCall.transcript, TRANSCRIPT);
  });

  test('a refusal a retry cannot change ends the call with a final code: no retries, no spool for a day', async (t) => {
    // A full queue, an identity conflict, a job too large or invalid, a
    // route that no longer resolves: the same job would be refused again.
    for (const code of ['EXTERNAL_JOB_QUEUE_FULL', 'EXTERNAL_JOB_IDENTITY_CONFLICT', 'EXTERNAL_JOB_TOO_LARGE', 'EXTERNAL_JOB_INVALID', 'EXTERNAL_JOB_ROUTE_UNAVAILABLE']) {
      const f = fixture(t);
      const callId = f.open();
      f.failSubmits(1, code);
      await assert.rejects(f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' }), (err) => err.code === 'VOICE_CALL_END_JOB_REFUSED', code);
      assert.ok(f.db.getVoiceCall(callKeyOf(callId)).finalized_at, code);
      assert.deepEqual(await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' }), { ended: true, duplicate: true });
    }
  });

  test('a daemon whose job service is not there yet keeps the transcript for the retry', async (t) => {
    // getJobs() is null until the daemon has built its job service: no
    // reason to drop the only copy of the transcript.
    const f = fixture(t);
    const callId = f.open();
    f.setJobsAbsent(true);
    await assert.rejects(f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' }), (err) => err.code === 'VOICE_CALL_END_JOB_FAILED');
    assert.equal(f.db.getVoiceCall(callKeyOf(callId)).finalized_at, null);
    f.setJobsAbsent(false);
    assert.deepEqual(await f.service.end({ callId, transcript: TRANSCRIPT, reason: 'page-end' }), { ended: true, jobSubmitted: true });
  });

  test('the summary gives the call\'s own length, not the time of a later hand-over', async (t) => {
    const f = fixture(t);
    const first = f.open();
    f.setNow(NOW + 3 * 60_000);
    f.open();
    f.setNow(NOW + 30 * 60_000);
    await f.service.end({ callId: first, transcript: TRANSCRIPT, reason: 'superseded' });
    assert.match(f.endJob(first).task, /\(Voice call · 3 min · 0 tasks\)/);
  });

  test('a call a newer call already ended still hands its transcript to the session', async (t) => {
    const f = fixture(t);
    const first = f.open();
    f.setNow(NOW + 1000);
    f.open();
    assert.equal(f.db.getVoiceCall(callKeyOf(first)).end_reason, 'superseded');
    assert.equal((await f.service.end({ callId: first, transcript: TRANSCRIPT, reason: 'superseded' })).jobSubmitted, true);
    assert.equal(f.db.getVoiceCall(callKeyOf(first)).end_reason, 'superseded');
  });

  test('nothing said: no job; a call that never started gives its link back', async (t) => {
    const f = fixture(t);
    const callId = f.open();
    assert.deepEqual(await f.service.end({ callId, transcript: '', reason: 'page-end' }), { ended: true, jobSubmitted: false });
    assert.equal(f.sent.length, 0);
    assert.equal(f.endJob(callId), undefined);
    // The ElevenLabs session could not be set up: the same /talk link works
    // again. (A token is a pure function of chat, topic and expiry second.)
    f.setNow(NOW + 1000);
    const credentials = f.link();
    const notStarted = f.service.validate(credentials).callId;
    await f.service.end({ callId: notStarted, transcript: '', reason: 'not-started' });
    assert.equal(f.db.getVoiceCall(callKeyOf(notStarted)).start_token_hash, null);
    assert.ok(f.service.validate(credentials).callId);
  });

  test('a call that handed over tasks keeps its token used, whatever the reason', async (t) => {
    const f = fixture(t);
    const credentials = f.link();
    const callId = f.service.validate(credentials).callId;
    f.service.submit({ callId, taskId: 't1', task: 'x' });
    await f.service.end({ callId, transcript: '', reason: 'not-started' });
    assert.throws(() => f.service.validate(credentials), (err) => err.code === 'VOICE_CALL_TOKEN_USED');
  });

  test('secrets in the transcript are masked before it is handed to the session', async (t) => {
    const f = fixture(t);
    const callId = f.open();
    const secret = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
    await f.service.end({ callId, transcript: `Ivan: the token is ${secret}`, reason: 'page-end' });
    assert.ok(!f.endJob(callId).payload.includes(secret));
  });

  test('an unknown call or an oversized transcript is refused', async (t) => {
    const f = fixture(t);
    await assert.rejects(f.service.end({ callId: 'NoSuchCallNoSuchCallNo', transcript: 'x' }), (err) => err.code === 'VOICE_CALL_UNKNOWN');
    const callId = f.open();
    await assert.rejects(f.service.end({ callId, transcript: 'x'.repeat(200 * 1024 + 1) }), (err) => err.code === 'VOICE_CALL_BAD_TRANSCRIPT');
  });
});

describe('the end job within the 32 KB job limit', () => {
  test('a 200 KB Russian transcript: the job is accepted, carrying the newest lines', async (t) => {
    const f = fixture(t);
    const callId = f.open();
    const lines = Array.from({ length: 4000 }, (_, i) => `Ivan: реплика номер ${i} ${'слово '.repeat(4)}`);
    const transcript = lines.join('\n').slice(0, 200 * 1024);
    const out = await f.service.end({ callId, transcript, reason: 'max-duration' });
    assert.equal(out.jobSubmitted, true);
    const job = f.endJob(callId);
    const carried = JSON.parse(job.payload).voiceCall.transcript;
    assert.ok(transcript.trimEnd().endsWith(carried.split('\n').at(-1)));
    assert.ok(Buffer.byteLength(JSON.stringify(carried)) <= MAX_JOB_TRANSCRIPT_BYTES);
    assert.match(job.task, /cut to its last part to fit/);
  });

  test('tailWithin keeps whole lines from the end', () => {
    assert.deepEqual(tailWithin('a\nb\nc', 100), { text: 'a\nb\nc', cut: false });
    assert.deepEqual(tailWithin('aaaa\nbb\ncc', 9), { text: 'bb\ncc', cut: true });
    assert.deepEqual(tailWithin('x'.repeat(50), 10), { text: '', cut: true });
  });
});

test('the daemon gives the voice call service its Telegram sender, for the silence line', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');
  const at = src.indexOf('voiceCallService = createVoiceCallService({');
  const block = src.slice(at, src.indexOf('});', at));
  assert.match(block, /tg, bot, botName: BOT_NAME,/);
});
