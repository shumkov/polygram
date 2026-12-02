'use strict';

// Shumabit in Google Meet, the daemon's side. What must hold: only a starter
// brings the bot into a meeting, from a place with `meet` on; the talk
// service gets a meeting's callId once and the database never holds it; a
// calendar meeting organized by someone else is listen-only with no tasks;
// a meeting's tasks name the starter but keep a job's powers and are never
// voice-confirmed; a /talk call and a meeting do not end each other.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { freshDb, cleanupDb } = require('./helpers/db-fixture');
const { createIpcHandlers } = require('../lib/ipc/handlers');
const { resolvePromptBackend } = require('../lib/prompt');
const { getSessionKey } = require('../lib/session-key');
const { createVoiceCallService } = require('../lib/voice-call/service');
const { parseMeetCommand } = require('../lib/voice-call/meet');
const { callKeyOf, taskRequestId } = require('../lib/voice-call/request-ids');
const { renderJobVoice } = require('../lib/external-jobs/voice');

const IVAN = 68861949;
const DINA = 451328391;
const GUEST = 777;
const IVAN_DM = String(IVAN);
const DINA_DM = String(DINA);
const OPS = '-1004292131077';
const TALK_ONLY = '5';
const NOW = Date.UTC(2026, 11, 2, 9, 0, 0);
const LINK = 'https://meet.google.com/abc-defg-hij';

function config(overrides = {}) {
  return {
    bot: {
      token: '123:synthetic',
      externalJobs: { enabled: true },
      voiceCallApp: { appName: 'talk', tokenKeyFile: '/nonexistent' },
      voiceCallOpenAI: { voice: 'cinder', idleTimeoutS: 30 },
      meetBot: {
        starters: [{ telegramId: IVAN, email: 'Ivan@umi.store' }, { telegramId: DINA, email: 'dina@umi.store' }],
        calendarHome: { chatId: IVAN },
      },
      ...overrides,
    },
    chats: {
      [IVAN_DM]: { name: 'Ivan DM', pm: 'cli', meet: true, voiceCall: true },
      [DINA_DM]: { name: 'Dina DM', pm: 'cli', meet: true },
      [OPS]: { name: 'UMI management', pm: 'cli', isolateTopics: true, topics: { 732: { name: 'ops', meet: true } } },
      [TALK_ONLY]: { name: 'Talk only', pm: 'cli', voiceCall: true },
    },
  };
}

function fixture(t, { cfg = config(), getRole = () => null, createMeetSpace = null } = {}) {
  const { db, dbPath } = freshDb('voice-call-meet');
  const jobs = [];
  const lines = [];
  let clock = NOW;
  const service = createVoiceCallService({
    config: cfg, db, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config: cfg, chatId, threadId }),
    getBotUsername: () => 'shumabitbot',
    getJobs: () => ({ submit: (job) => { jobs.push(job); return { duplicate: false }; }, wake() {} }),
    tg: async (_bot, method, params) => { lines.push({ method, params }); return {}; },
    bot: {},
    getRole,
    ...(createMeetSpace ? { createMeetSpace } : {}),
    now: () => clock,
  });
  t.after(() => cleanupDb(dbPath, db));
  const meet = service.meet;
  const command = (text, { chatId = IVAN_DM, threadId = null, userId = IVAN } = {}) => meet.handleCommand({ text, chatId, threadId, userId, userName: 'Ivan' });
  const rows = () => db.raw.prepare("SELECT * FROM voice_calls WHERE kind = 'meet' ORDER BY started_at, rowid").all();
  return { db, service, meet, command, rows, jobs, lines, setNow: (ms) => { clock = ms; } };
}

const refusedWith = (fn, code) => assert.throws(fn, (err) => err.code === code, code);

describe('/meet parsing', () => {
  test('a link and an optional mode; stop; a mode alone; anything else is the usage', () => {
    assert.deepEqual(parseMeetCommand(`/meet ${LINK}`), { action: 'start', link: LINK, mode: 'chat' });
    assert.deepEqual(parseMeetCommand(`/meet ${LINK}?authuser=1 talk`), { action: 'start', link: LINK, mode: 'talk' });
    assert.deepEqual(parseMeetCommand('/meet stop'), { action: 'stop' });
    assert.deepEqual(parseMeetCommand('/meet listen'), { action: 'mode', mode: 'listen' });
    assert.deepEqual(parseMeetCommand('/meet'), { action: 'create', mode: 'chat' }, 'no link: create a meeting');
    assert.deepEqual(parseMeetCommand('/meet https://evil.example/abc-defg-hij'), { action: 'usage' });
    assert.deepEqual(parseMeetCommand(`/meet@shumabitbot ${LINK}`, 'shumabitbot').action, 'start');
    assert.equal(parseMeetCommand(`/meet@otherbot ${LINK}`, 'shumabitbot'), null);
    assert.equal(parseMeetCommand('/meeting now'), null);
  });
});

describe('starting a meeting', () => {
  test('a starter in a place with meet on gets a requested row; the reply says how to admit it', (t) => {
    const f = fixture(t);
    const reply = f.command(`/meet ${LINK}`);
    assert.match(reply, /joining abc-defg-hij/);
    assert.match(reply, /admit it/);
    const [row] = f.rows();
    assert.equal(row.status, 'requested');
    assert.equal(row.user_id, IVAN_DM);
    assert.equal(row.chat_id, IVAN_DM);
    assert.equal(row.mode, 'chat');
    assert.equal(row.tasks_allowed, 1);
    assert.equal(row.meet_url, LINK);
    assert.ok(row.call_id.startsWith('req:'));
  });

  test('anyone who is not a starter is refused, and nothing is written', (t) => {
    const f = fixture(t);
    refusedWith(() => f.command(`/meet ${LINK}`, { chatId: OPS, threadId: '732', userId: GUEST }), 'MEET_NOT_STARTER');
    assert.equal(f.rows().length, 0);
  });

  test('meet must be on in the place itself: voiceCall does not turn it on', (t) => {
    const f = fixture(t);
    refusedWith(() => f.command(`/meet ${LINK}`, { chatId: TALK_ONLY }), 'VOICE_CALL_NOT_ENABLED');
    refusedWith(() => f.command(`/meet ${LINK}`, { chatId: OPS, threadId: null }), 'VOICE_CALL_NOT_ENABLED');
    assert.match(f.command(`/meet ${LINK}`, { chatId: OPS, threadId: '732' }), /joining/);
  });

  test('a starter\'s new meeting ends their earlier request and asks a running bot to leave', (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    f.command('/meet https://meet.google.com/xyz-abcd-efg');
    let [first, second] = f.rows();
    assert.equal(first.status, 'ended');
    assert.equal(first.end_reason, 'superseded');
    assert.equal(second.status, 'requested');
    f.meet.claim({ requestId: second.request_id });
    f.command(`/meet ${LINK} talk`);
    [, second] = f.rows();
    assert.equal(second.status, 'stopping');
    assert.deepEqual(f.meet.poll().stops.map((s) => s.requestId), [second.request_id]);
  });
});

describe('handing a meeting to the talk service', () => {
  test('poll lists the request; the first claim gets the callId, which the database never holds', (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { requests } = f.meet.poll();
    assert.deepEqual(requests.map((r) => r.link), [LINK]);
    const claimed = f.meet.claim({ requestId: requests[0].requestId });
    assert.match(claimed.callId, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(claimed.engine, 'openai');
    assert.deepEqual(claimed.openai, { voice: 'cinder', idleTimeoutS: 30 });
    assert.equal(claimed.mode, 'chat');
    assert.equal(claimed.tasksAllowed, true);
    assert.ok(claimed.maxDurationS <= 3600);
    const row = f.db.getVoiceCall(callKeyOf(claimed.callId));
    assert.equal(row.status, 'active');
    assert.ok(!JSON.stringify(f.db.raw.prepare('SELECT * FROM voice_calls').all()).includes(claimed.callId));
    refusedWith(() => f.meet.claim({ requestId: requests[0].requestId }), 'MEET_CLAIMED');
    assert.deepEqual(f.meet.poll().requests, []);
  });

  test('the talker starts knowing its home place: recent text with the starter marked, and the role, as a /talk call', (t) => {
    const roles = { [`${OPS}:732`]: { name: 'ops', about: 'Operations' } };
    const f = fixture(t, { getRole: (sessionKey) => roles[sessionKey] ?? null });
    const insert = (thread, msgId, text, userId) => f.db.insertMessage({
      chat_id: OPS, thread_id: thread, msg_id: msgId, direction: 'in', ts: NOW - 60_000 + msgId, user: userId === IVAN ? 'Ivan Shumkov' : 'Dina Shumkova',
      user_id: String(userId), text, reply_to_id: null, bot_name: 'shumabit', source: 'telegram', session_id: null, model: null, effort: null,
    });
    insert('732', 1, 'December plan: winter collection launch', DINA);
    insert('732', 2, 'and the stock count on the 20th', IVAN);
    insert('148', 3, 'Another topic entirely', IVAN);
    f.command(`/meet ${LINK}`, { chatId: OPS, threadId: '732' });
    const claimed = f.meet.claim({ requestId: f.meet.poll().requests[0].requestId });
    const lines = claimed.context.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /\] Dina Shumkova: December plan: winter collection launch$/);
    assert.match(lines[1], /\] Ivan Shumkov \(caller\): and the stock count on the 20th$/, 'the starter is the caller');
    assert.ok(!claimed.context.includes('Another topic'), 'only the home topic\'s own text');
    assert.deepEqual(claimed.place.role, { name: 'ops', about: 'Operations' });
  });

  test('/meet <mode> and /meet stop from the home place reach the talk service through poll', (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { requestId } = f.meet.poll().requests[0];
    f.meet.claim({ requestId });
    assert.equal(f.command('/meet talk', { userId: GUEST }), 'Mode: talk.');
    assert.deepEqual(f.meet.poll().active, [{ requestId, mode: 'talk' }]);
    assert.match(f.command('/meet stop', { userId: GUEST }), /leaving/);
    assert.deepEqual(f.meet.poll().stops.map((s) => s.requestId), [requestId]);
  });

  test('the Recall bot is recorded once, and only a real bot id', (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { callId } = f.meet.claim({ requestId: f.meet.poll().requests[0].requestId });
    const botId = '3f6c1c4e-8a52-4f53-9a1e-2b7d3c9e0a11';
    assert.deepEqual(f.meet.update({ callId, botId }), { recorded: true });
    assert.deepEqual(f.meet.update({ callId, botId }), { recorded: false });
    refusedWith(() => f.meet.update({ callId, botId: '../x' }), 'MEET_BAD_REQUEST');
  });
});

describe('calendar invitations', () => {
  test('a starter\'s event is theirs: their DM, chat mode, tasks on', (t) => {
    const f = fixture(t);
    const out = f.meet.requestFromCalendar({ eventKey: 'evt1@2026-12-03T09:00', link: LINK, organizerEmail: 'ivan@UMI.store', verified: true });
    assert.equal(out.starter, true);
    const [row] = f.rows();
    assert.equal(row.chat_id, IVAN_DM);
    assert.equal(row.user_id, IVAN_DM);
    assert.equal(row.mode, 'chat');
    assert.equal(row.tasks_allowed, 1);
    assert.equal(row.mode_locked, 0);
  });

  test('a starter named as organizer of an unverified invitation gets no starter rights', (t) => {
    const f = fixture(t);
    const out = f.meet.requestFromCalendar({ eventKey: 'evt-spoof', link: LINK, organizerEmail: 'ivan@umi.store' });
    assert.equal(out.starter, false);
    const [row] = f.rows();
    assert.equal(row.tasks_allowed, 0);
    assert.equal(row.mode, 'listen');
  });

  test('a calendar join is announced in its home place', async (t) => {
    const f = fixture(t);
    f.meet.requestFromCalendar({ eventKey: 'evt-line', link: LINK, organizerEmail: 'partner@example.com' });
    await new Promise((r) => setImmediate(r));
    assert.match(f.lines.at(-1).params.text, /joining abc-defg-hij from its calendar.*listen-only.*\/meet stop/);
  });

  test('anyone else\'s event goes to the calendar home, listen-only, no tasks, mode locked', (t) => {
    const f = fixture(t);
    f.db.insertMessage({ chat_id: IVAN_DM, thread_id: null, msg_id: 1, direction: 'in', ts: NOW - 60_000, user: 'Ivan Shumkov',
      user_id: String(IVAN), text: 'my private plans', reply_to_id: null, bot_name: 'shumabit', source: 'telegram', session_id: null, model: null, effort: null });
    f.meet.requestFromCalendar({ eventKey: 'evt2', link: LINK, organizerEmail: 'partner@example.com' });
    const [row] = f.rows();
    assert.equal(row.chat_id, IVAN_DM);
    assert.equal(row.mode, 'listen');
    assert.equal(row.tasks_allowed, 0);
    assert.equal(row.mode_locked, 1);
    const { callId, context } = f.meet.claim({ requestId: row.request_id });
    assert.equal(context, '', 'a meeting the home did not start never gets its chat text');
    refusedWith(() => f.service.submit({ callId, taskId: 't1', task: 'send the price list' }), 'MEET_NO_TASKS');
    assert.equal(f.command('/meet talk'), 'This meeting is listen-only: its organizer did not bring Shumabit.');
  });

  test('one event is joined once; a bad link or a missing home is refused', (t) => {
    const f = fixture(t);
    f.meet.requestFromCalendar({ eventKey: 'evt3', link: LINK, organizerEmail: 'dina@umi.store', verified: true });
    assert.deepEqual(f.meet.requestFromCalendar({ eventKey: 'evt3', link: LINK, organizerEmail: 'dina@umi.store', verified: true }), { requestId: null, duplicate: true, starter: true });
    assert.equal(f.rows().length, 1);
    refusedWith(() => f.meet.requestFromCalendar({ eventKey: 'evt4', link: 'https://zoom.us/j/1' }), 'MEET_BAD_REQUEST');
    const g = fixture(t, { cfg: config({ meetBot: { starters: [{ telegramId: IVAN, email: 'ivan@umi.store' }] } }) });
    refusedWith(() => g.meet.requestFromCalendar({ eventKey: 'evt5', link: LINK, organizerEmail: 'x@y.z' }), 'MEET_NOT_CONFIGURED');
  });
});

describe('a meeting\'s tasks', () => {
  function claimed(f) {
    f.command(`/meet ${LINK}`);
    return f.meet.claim({ requestId: f.meet.poll().requests[0].requestId }).callId;
  }

  test('a read-back the starter confirmed in the meeting is kept, marked as a meeting\'s job', (t) => {
    const f = fixture(t);
    const callId = claimed(f);
    f.service.submit({ callId, taskId: 't1', task: 'Ivan Shumkov: send Nastya the price list', confirmedByVoice: true });
    const [job] = f.jobs;
    assert.equal(job.payload.voiceCall.meet, true);
    assert.equal(job.payload.voiceCall.confirmedByVoice, true);
    assert.match(job.task, /^\[Google Meet task 1\]/);
    assert.match(job.task, /not who asked/);
    assert.doesNotMatch(job.task, /the way a typed message is carried/);
  });

  test('the header names the starter with via="meet"; the send point gets a job\'s powers', async (t) => {
    const f = fixture(t);
    const callId = claimed(f);
    f.service.submit({ callId, taskId: 't1', task: 'Dina: check the stock' });
    const [submitted] = f.jobs;
    const seen = [];
    const dispatch = f.service.observeDispatch(async (job) => { seen.push(job); return { ok: true }; });
    await dispatch({ ...submitted, target: { chatId: IVAN_DM, threadId: null, sessionKey: submitted.routeId.slice('session:'.length) } }, {});
    const [job] = seen;
    assert.match(job.inputBlock, /via="meet"/);
    assert.match(job.inputBlock, new RegExp(`user_id="${IVAN}"`));
    assert.doesNotMatch(job.inputBlock, /confirmed_by_voice/, 'not confirmed: no attribute');
    assert.equal(job.voiceCallCaller.meet, true);
    assert.equal(submitted.requestId, taskRequestId(callKeyOf(callId), 1));
  });

  test('the meeting wording: everyone present hears the answer, and nothing in it is a go', () => {
    for (const backend of ['cli', 'codex']) {
      const task = renderJobVoice({ backend, voiceCall: 'task', meet: true });
      assert.match(task, /Google Meet/);
      assert.match(task, /every participant may hear/);
      assert.match(task, /confirmed_by_voice="true"/);
      assert.doesNotMatch(task, /never confirmed from a meeting/);
      const end = renderJobVoice({ backend, voiceCall: 'end', meet: true });
      assert.match(end, /notes/);
      assert.match(end, /which role/, 'the notes name the roles that were asked');
    }
    assert.doesNotMatch(renderJobVoice({ voiceCall: 'task' }), /Google Meet/, 'a call keeps its own wording');
  });
});

describe('the end of a meeting', () => {
  test('a line in the home place and an end job asking for notes', async (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { callId } = f.meet.claim({ requestId: f.meet.poll().requests[0].requestId });
    const out = await f.service.end({ callId, transcript: 'Ivan: Шумабит, сколько денег?\nShumabit: 1,2 млн.', reason: 'asked-to-leave' });
    assert.equal(out.jobSubmitted, true);
    const [job] = f.jobs;
    assert.match(job.task, /^\[Google Meet ended\]/);
    assert.equal(job.payload.voiceCall.meet, true);
    assert.equal(job.payload.voiceCall.endedBy, 'asked-to-leave');
    assert.deepEqual(f.lines.map((l) => l.params.text), ['Shumabit left the meeting (asked to leave).']);
    assert.equal(f.db.getVoiceCall(callKeyOf(callId)).status, 'ended');
  });

  test('a stopping meeting ends with its stop reason', async (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { callId } = f.meet.claim({ requestId: f.meet.poll().requests[0].requestId });
    f.command('/meet stop');
    await f.service.end({ callId, transcript: '', reason: 'service-stop' });
    const row = f.db.getVoiceCall(callKeyOf(callId));
    assert.equal(row.status, 'ended');
    assert.equal(row.end_reason, 'stopped');
  });
});

describe('a /talk call and a meeting', () => {
  test('neither ends the other', (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { callId } = f.meet.claim({ requestId: f.meet.poll().requests[0].requestId });
    f.db.startVoiceCall({ call_id: callKeyOf('A'.repeat(22)), chat_id: IVAN_DM, user_id: IVAN_DM, started_at: NOW + 1 });
    assert.equal(f.db.getVoiceCall(callKeyOf(callId)).status, 'active');
    f.command('/meet https://meet.google.com/xyz-abcd-efg');
    assert.equal(f.db.getVoiceCall(callKeyOf('A'.repeat(22))).status, 'active');
  });
});

describe('IPC', () => {
  test('meet_poll, meet_claim, meet_update, meet_mode and meet_request reach the service', async (t) => {
    const f = fixture(t);
    const handlers = createIpcHandlers({ voiceCalls: f.service, botName: 'shumabit', logger: { log() {}, error() {}, warn() {} } });
    await handlers.meet_request({ op: 'meet_request', eventKey: 'evt9', link: LINK, organizerEmail: 'ivan@umi.store', verified: true });
    const polled = await handlers.meet_poll({ op: 'meet_poll' });
    assert.equal(polled.requests.length, 1);
    const claimedNow = await handlers.meet_claim({ op: 'meet_claim', requestId: polled.requests[0].requestId });
    assert.match(claimedNow.callId, /^[A-Za-z0-9_-]{22}$/);
    assert.deepEqual(await handlers.meet_mode({ op: 'meet_mode', callId: claimedNow.callId, mode: 'talk' }), { stored: true });
    assert.deepEqual(await handlers.meet_update({ op: 'meet_update', callId: claimedNow.callId, botId: '3f6c1c4e-8a52-4f53-9a1e-2b7d3c9e0a11' }), { recorded: true });
  });
});

describe('requests that wait too long', () => {
  test('a request not claimed within ten minutes never starts, and says so', async (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    const { requestId } = f.meet.poll().requests[0];
    f.setNow(NOW + 11 * 60_000);
    refusedWith(() => f.meet.claim({ requestId }), 'MEET_EXPIRED');
    const [row] = f.rows();
    assert.equal(row.status, 'ended');
    assert.equal(row.end_reason, 'not-started');
    await new Promise((r) => setImmediate(r));
    assert.match(f.lines.at(-1).params.text, /waited too long/);
  });

  test('poll ends stale requests and meetings left open for hours; unclaimed time costs no minutes', (t) => {
    const f = fixture(t);
    f.command(`/meet ${LINK}`);
    f.setNow(NOW + 11 * 60_000);
    assert.deepEqual(f.meet.poll().requests, []);
    f.command('/meet https://meet.google.com/xyz-abcd-efg');
    const { requestId } = f.meet.poll().requests[0];
    f.meet.claim({ requestId });
    f.setNow(NOW + 3 * 60 * 60_000);
    assert.deepEqual(f.meet.poll().active, []);
    assert.equal(f.rows().at(-1).end_reason, 'expired');
  });
});

describe('the /meet command in a chat', () => {
  const { createSlashCommands } = require('../lib/handlers/slash-commands');
  function dispatcher(f) {
    const replies = [];
    const dispatch = createSlashCommands({ config: config(), voiceCalls: f.service, logger: { error() {}, log() {} } });
    const send = (text, extra = {}) => dispatch({
      text, chatId: extra.chatId || IVAN_DM, threadIdStr: null, cmdUser: 'Ivan', cmdUserId: IVAN, label: 't',
      sendReply: async (r) => replies.push(r), ...extra,
    });
    return { send, replies };
  }

  test('a replayed /meet joins nothing; a stale one asks to send it again; a fresh one joins', async (t) => {
    const f = fixture(t);
    const d = dispatcher(f);
    assert.equal(await d.send(`/meet ${LINK}`, { cmdIsReplay: true }), true);
    assert.equal(f.rows().length, 0);
    assert.equal(await d.send(`/meet ${LINK}`, { cmdSentAt: Math.floor(Date.now() / 1000) - 600 }), true);
    assert.match(d.replies.at(-1), /too old/);
    assert.equal(f.rows().length, 0);
    assert.equal(await d.send(`/meet ${LINK}`, { cmdSentAt: Math.floor(Date.now() / 1000) }), true);
    assert.equal(f.rows().length, 1);
  });

  test('where no chat or topic has meet, /meet is plain text for the agent', async (t) => {
    const f = fixture(t);
    const d = dispatcher(f);
    assert.equal(await d.send(`/meet ${LINK}`, { chatId: TALK_ONLY }), false);
  });
});

describe('after "leave"', () => {
  test('a meeting the bot was asked to leave is not joined again by itself', async (t) => {
    const f = fixture(t);
    f.meet.requestFromCalendar({ eventKey: 'evt-left', link: LINK, organizerEmail: 'ivan@umi.store', verified: true });
    const { callId } = f.meet.claim({ requestId: f.meet.poll().requests[0].requestId });
    await f.service.end({ callId, transcript: '', reason: 'asked-to-leave' });
    assert.deepEqual(f.meet.poll(), { requests: [], active: [], stops: [] });
    assert.equal(f.meet.requestFromCalendar({ eventKey: 'evt-left', link: LINK, organizerEmail: 'ivan@umi.store', verified: true }).duplicate, true);
    assert.deepEqual(f.meet.poll().requests, [], 'only a new /meet brings it back');
  });
});

describe('/meet with no link creates a meeting (Ivan, 2026-12-02)', () => {
  const CREATED = 'https://meet.google.com/abc-mnop-xyz';
  const spaces = () => {
    const made = [];
    return { made, create: async () => { made.push(1); return { link: CREATED, code: 'abc-mnop-xyz' }; } };
  };

  test('a starter\'s /meet creates one meeting, posts its link and sends the bot as for a given link', async (t) => {
    const s = spaces();
    const f = fixture(t, { createMeetSpace: (opts) => s.create(opts) });
    const reply = await f.command('/meet');
    assert.equal(s.made.length, 1);
    assert.match(reply, new RegExp(`Meeting: ${CREATED.replace(/[.]/g, '\\.')}`));
    assert.match(reply, /admit it/);
    assert.match(reply, /a role asked in the meeting answers in its own topic/);
    const [row] = f.rows();
    assert.equal(row.meet_url, CREATED);
    assert.equal(row.mode, 'chat');
    assert.equal(row.chat_id, IVAN_DM);
    assert.deepEqual(f.meet.poll().requests.map((r) => r.link), [CREATED]);
  });

  test('nobody else makes a meeting; a place without meet takes none; refusals come before any meeting is made', async (t) => {
    const s = spaces();
    const f = fixture(t, { createMeetSpace: (opts) => s.create(opts) });
    await assert.rejects(Promise.resolve().then(() => f.command('/meet', { userId: GUEST })), (err) => err.code === 'MEET_NOT_STARTER');
    await assert.rejects(Promise.resolve().then(() => f.command('/meet', { chatId: TALK_ONLY })), (err) => err.code === 'VOICE_CALL_NOT_ENABLED');
    assert.equal(s.made.length, 0);
    assert.deepEqual(f.rows(), []);
  });

  test('without the setting it asks for a link; a failed create leaves no request', async (t) => {
    const f = fixture(t);
    await assert.rejects(Promise.resolve().then(() => f.command('/meet')), (err) => err.code === 'MEET_NOT_CONFIGURED' && /link/.test(err.message));
    const g = fixture(t, { createMeetSpace: async () => { throw Object.assign(new Error('Google refused: unauthorized_client'), { code: 'MEET_SPACE_REFUSED' }); } });
    await assert.rejects(Promise.resolve().then(() => g.command('/meet')), (err) => err.code === 'MEET_SPACE_REFUSED' && /Could not create a Google Meet/.test(err.message));
    assert.deepEqual(g.rows(), []);
  });

  test('the setting builds the creator from meetBot.createAs', async (t) => {
    const { meetSpacesFromConfig } = require('../lib/voice-call/meet-space');
    assert.equal(meetSpacesFromConfig({}), null);
    const made = meetSpacesFromConfig({ createAs: { keyFile: '/run/secrets/sa.json', user: 'shumabit@umi.store' } });
    assert.equal(typeof made.create, 'function');
    assert.throws(() => meetSpacesFromConfig({ createAs: { keyFile: '/run/secrets/sa.json', user: 'not an email' } }), (err) => err.code === 'MEET_NOT_CONFIGURED');
  });
});
