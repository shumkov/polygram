'use strict';

// Phase 2: asking any role from one call or meeting (docs/voice-call-roles-spec.md,
// "Phase 2"). What must hold: the talker is offered only the roles the
// caller could call in their own topics (the topic takes calls, a private
// chat only for its person, a group only for a confirmed member), never the
// home's own; a role task goes to that role's session as the caller's request
// (the same header, the role's chat and topic), is checked again at submit
// time after the home's own checks, records its route so status and the
// header trust boundary follow it, and a task number is never reused for a
// second route.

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
const { signInitData } = require('../lib/voice-call/init-data');
const { createStartToken, loadOrCreateKey } = require('../lib/voice-call/start-token');
const { callKeyOf, taskRequestId } = require('../lib/voice-call/request-ids');

const BOT_TOKEN = '123456:synthetic-bot-token';
const IVAN = 68861949;
const DINA = 451328391;
const GUEST = 777;
const IVAN_DM = String(IVAN);
const DINA_DM = String(DINA);
const MGMT = '-1004292131077';
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const ROLE_LIST = [
  { name: 'ops', about: 'Operations: plans, stock, deliveries', target: { chatId: MGMT, threadId: '732', sessionKey: `${MGMT}:732` } },
  { name: 'finance', about: 'Money in and out', target: { chatId: MGMT, threadId: '1041', sessionKey: `${MGMT}:1041` } },
  { name: 'prices', about: 'Prices and margins', target: { chatId: MGMT, threadId: '142', sessionKey: `${MGMT}:142` } },
  { name: 'dina', about: 'Dina\'s assistant', target: { chatId: DINA_DM, threadId: null, sessionKey: DINA_DM } },
];

function config(keyFile) {
  return {
    bot: {
      token: BOT_TOKEN,
      externalJobs: { enabled: true },
      voiceCallApp: { appName: 'talk', tokenKeyFile: keyFile },
      voiceCallEngine: 'openai',
      meetBot: { starters: [{ telegramId: IVAN, email: 'ivan@umi.store' }] },
    },
    chats: {
      [IVAN_DM]: { name: 'Ivan DM', pm: 'cli', voiceCall: true, meet: true },
      [DINA_DM]: { name: 'Dina DM', pm: 'cli', voiceCall: true },
      // prices (142) does not take calls.
      [MGMT]: { name: 'UMI management', pm: 'cli', isolateTopics: true, voiceCall: true, topics: { 732: { name: 'ops', meet: true }, 1041: 'finance', 142: { name: 'prices', voiceCall: false } } },
    },
  };
}

function fixture(t, { members = { [MGMT]: [IVAN] } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-call-roles-'));
  const keyFile = path.join(dir, 'voice-call.key');
  const cfg = config(keyFile);
  const { db, dbPath } = freshDb('voice-call-roles');
  const jobs = [];
  const lookups = [];
  let clock = NOW;
  const service = createVoiceCallService({
    config: cfg, db, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config: cfg, chatId, threadId }),
    getBotUsername: () => 'shumabitbot',
    getChatMember: async (chatId, userId) => {
      lookups.push(String(chatId));
      return { status: (members[String(chatId)] || []).includes(Number(userId)) ? 'member' : 'left' };
    },
    getJobs: () => ({
      submit: (job) => {
        const same = jobs.find((j) => j.routeId === job.routeId && j.requestId === job.requestId);
        if (same) return { duplicate: true };
        jobs.push(job);
        return { duplicate: false };
      },
      get: ({ routeId, requestId }) => {
        const job = jobs.find((j) => j.routeId === routeId && j.requestId === requestId);
        return job ? { job: { state: 'queued', ...job } } : null;
      },
      wake() {},
    }),
    getRoles: () => ROLE_LIST,
    getRole: (sessionKey) => {
      const role = ROLE_LIST.find((r) => r.target.sessionKey === sessionKey);
      return role ? { name: role.name, about: role.about } : null;
    },
    tg: async () => ({}),
    bot: {},
    now: () => clock,
  });
  t.after(() => { cleanupDb(dbPath, db); fs.rmSync(dir, { recursive: true, force: true }); });
  const handlers = createIpcHandlers({ botName: 'shumabit', voiceCalls: service });
  const token = (chatId, threadId = null, userId = IVAN) => createStartToken({ key: loadOrCreateKey(keyFile), chatId, threadId, userId, now: clock }).token;
  const initData = (startParam, userId = IVAN, firstName = 'Ivan') => signInitData({
    auth_date: String(Math.floor((clock - 60_000) / 1000)),
    user: JSON.stringify({ id: userId, first_name: firstName }),
    start_param: startParam,
  }, BOT_TOKEN);
  // A call opened the way the talk service opens one: through the IPC
  // handler, which awaits prepare (membership) first.
  const openCall = async (chatId = IVAN_DM, threadId = null, userId = IVAN) => {
    const startToken = token(chatId, threadId, userId);
    return handlers.call_validate({ op: 'call_validate', initData: initData(startToken, userId), startToken });
  };
  const submit = (fields) => handlers.call_submit({ op: 'call_submit', ...fields });
  return { db, cfg, members, service, handlers, jobs, lookups, openCall, submit, setNow: (ms) => { clock = ms; } };
}

const dispatchOf = (f) => f.service.observeDispatch(async () => ({ outcome: 'succeeded', backend: 'cli', finalText: 'Done.' }));

describe('the roles a call offers', () => {
  test('only roles the caller could call: the topic takes calls, a private chat only its person, a group only a member', async (t) => {
    const f = fixture(t);
    const call = await f.openCall();
    assert.deepEqual(call.roles, [
      { name: 'ops', about: 'Operations: plans, stock, deliveries', label: 'UMI management · ops' },
      { name: 'finance', about: 'Money in and out', label: 'UMI management · finance' },
    ], 'prices takes no calls; Dina\'s DM is hers alone');
    assert.ok(f.lookups.includes(MGMT), 'membership in the role chat is asked before the list is made, though the home is a DM');
  });

  test('a caller who is not a member of the roles\' group is offered none of them', async (t) => {
    const f = fixture(t, { members: { [MGMT]: [] } });
    assert.deepEqual((await f.openCall()).roles, []);
  });

  test('a call in a role\'s own topic is not offered that role', async (t) => {
    const f = fixture(t);
    const call = await f.openCall(MGMT, '732');
    assert.deepEqual(call.roles.map((r) => r.name), ['finance']);
  });
});

describe('a task for a role', () => {
  test('goes to the role\'s session as the caller\'s request, with the role\'s chat and topic in the header', async (t) => {
    const f = fixture(t);
    const { callId } = await f.openCall();
    assert.deepEqual(await f.submit({ callId, taskId: 't1', task: 'What is the plan this week?', role: 'ops', confirmedByVoice: true }), { taskId: 't1', duplicate: false });
    const [job] = f.jobs;
    assert.equal(job.routeId, `session:${MGMT}:732`);
    assert.equal(job.requestId, taskRequestId(callKeyOf(callId), 1));
    assert.match(job.task, /for this topic's role/);
    let seen = null;
    const dispatch = f.service.observeDispatch(async (j) => { seen = j; return { outcome: 'succeeded', backend: 'cli' }; });
    await dispatch({ ...job, target: { chatId: MGMT, threadId: '732', sessionKey: `${MGMT}:732` } });
    assert.match(seen.inputBlock, new RegExp(`chat_id="${MGMT}"`));
    assert.match(seen.inputBlock, /thread_id="732"/);
    assert.match(seen.inputBlock, /topic="ops"/);
    assert.match(seen.inputBlock, new RegExp(`user_id="${IVAN}"`));
    assert.match(seen.inputBlock, /via="voice-call"/);
    assert.match(seen.inputBlock, /confirmed_by_voice="true"/);
    assert.deepEqual(seen.voiceCallCaller, { userId: String(IVAN) });
  });

  test('its status follows the role\'s route; the home\'s own role is the home', async (t) => {
    const f = fixture(t);
    const { callId } = await f.openCall(MGMT, '732');
    await f.submit({ callId, taskId: 't1', task: 'Margin?', role: 'finance' });
    assert.equal(f.service.status({ callId, taskId: 't1' }).state, 'pending', 'found on the role\'s route');
    await f.submit({ callId, taskId: 't2', task: 'Plan?', role: 'OPS' });
    assert.equal(f.jobs[1].routeId, `session:${MGMT}:732`, 'ops from the ops topic is the home');
    assert.doesNotMatch(f.jobs[1].task, /for this topic's role/);
  });

  test('a task number is never reused for another route', async (t) => {
    const f = fixture(t);
    const { callId } = await f.openCall();
    await f.submit({ callId, taskId: 't1', task: 'Plan?', role: 'ops' });
    await assert.rejects(f.submit({ callId, taskId: 't1', task: 'Plan?', role: 'finance' }), (err) => err.code === 'VOICE_CALL_TASK_CONFLICT');
    await assert.rejects(f.submit({ callId, taskId: 't1', task: 'Plan?' }), (err) => err.code === 'VOICE_CALL_TASK_CONFLICT');
    assert.deepEqual((await f.submit({ callId, taskId: 't1', task: 'Plan?', role: 'ops' })).duplicate, true);
    assert.equal(f.jobs.length, 1);
  });

  test('refused before any row: an unknown or unreachable role, a caller no longer a member, a home that no longer takes calls', async (t) => {
    const f = fixture(t);
    const { callId } = await f.openCall();
    await assert.rejects(f.submit({ callId, taskId: 't1', task: 'x', role: 'marketing' }), (err) => err.code === 'VOICE_CALL_UNKNOWN_ROLE');
    await assert.rejects(f.submit({ callId, taskId: 't2', task: 'x', role: 'prices' }), (err) => err.code === 'VOICE_CALL_UNKNOWN_ROLE', 'its topic takes no calls');
    await assert.rejects(f.submit({ callId, taskId: 't3', task: 'x', role: 'dina' }), (err) => err.code === 'VOICE_CALL_UNKNOWN_ROLE', 'another person\'s DM');
    // Telegram says Ivan left the group; the stored answer is over a minute old.
    f.members[MGMT] = [];
    f.setNow(NOW + 2 * 60_000);
    await assert.rejects(f.submit({ callId, taskId: 't4', task: 'x', role: 'ops' }), (err) => err.code === 'VOICE_CALL_NOT_MEMBER');
    // The home no longer takes calls: no role task either.
    f.members[MGMT] = [IVAN];
    f.cfg.chats[IVAN_DM].voiceCall = false;
    f.setNow(NOW + 4 * 60_000);
    await assert.rejects(f.submit({ callId, taskId: 't5', task: 'x', role: 'ops' }), (err) => err.code === 'VOICE_CALL_NOT_ENABLED');
    for (let n = 1; n <= 5; n += 1) assert.equal(f.db.getVoiceCallTask(callKeyOf(callId), n), null, `t${n} has no row`);
    assert.equal(f.jobs.length, 0);
  });

  test('a result is captured only for the job on the task\'s own route', async (t) => {
    const f = fixture(t);
    const { callId } = await f.openCall();
    await f.submit({ callId, taskId: 't1', task: 'Plan?', role: 'ops' });
    const job = f.jobs[0];
    // The same request id on the home's route is not the task's.
    await dispatchOf(f)({ ...job, routeId: `session:${IVAN_DM}`, target: { chatId: IVAN_DM, threadId: null, sessionKey: IVAN_DM } });
    assert.equal(f.db.getVoiceCallTask(callKeyOf(callId), 1).settled_at, null);
    await dispatchOf(f)({ ...job, target: { chatId: MGMT, threadId: '732', sessionKey: `${MGMT}:732` } });
    assert.notEqual(f.db.getVoiceCallTask(callKeyOf(callId), 1).settled_at, null);
  });
});

describe('a meeting\'s roles', () => {
  test('the claim lists the starter\'s roles after asking Telegram; a meeting that takes no tasks gets none', async (t) => {
    const f = fixture(t);
    f.service.meet.handleCommand({ text: '/meet https://meet.google.com/abc-defg-hij', chatId: IVAN_DM, userId: IVAN, userName: 'Ivan' });
    const [request] = f.service.meet.poll().requests;
    const claimed = await f.handlers.meet_claim({ op: 'meet_claim', requestId: request.requestId });
    assert.deepEqual(claimed.roles.map((r) => r.name), ['ops', 'finance']);
    assert.ok(f.lookups.includes(MGMT));
  });
});
