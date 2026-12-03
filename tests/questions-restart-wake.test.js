'use strict';

// A restart killed the process an open ask belonged to. The next boot must
// wake that session exactly once with the ask's result, and must never wake a
// session that has no saved Claude conversation to resume.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createQuestionStore } = require('../lib/questions/store');
const { createQuestionHandlers } = require('../lib/handlers/questions');
const { scheduleRestartWakes } = require('../lib/questions/restart-wake');

const Q2 = [
  { header: '#1', question: 'Frame 1?', options: [{ label: 'ok' }, { label: 'wall' }] },
  { header: '#2', question: 'Frame 2?', options: [{ label: 'ok' }, { label: 'wall' }] },
];

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrw-'));
  const db = new Database(path.join(dir, 't.db'));
  const migDir = path.join(__dirname, '..', 'migrations');
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) db.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
  const events = [];
  let msgId = 10;
  const make = () => createQuestionHandlers({
    questions: createQuestionStore(db), bot: {}, botName: 'b',
    logEvent: (kind, detail) => events.push({ kind, detail }),
    logger: { error: () => {} },
    answerQuestion: () => true,
    tg: async () => ({ message_id: ++msgId }),
  });
  return { dir, db, events, make };
}

// The daemon before the restart: an ask with one tap, then a deploy restart.
async function askTapRestart(S) {
  const before = S.make();
  await before.renderAsk({ sessionKey: 'g:576', chatId: '-100', threadId: '576', toolCallId: 'tcW', questions: Q2 });
  const row = createQuestionStore(S.db).getOpenForSession('g:576');
  await before.handleQuestionCallback({
    callbackQuery: { data: `q:${row.id}:${row.callback_token}:0:opt:1` },
    from: { id: 438846100, first_name: 'Nastya' },
    answerCallbackQuery: async () => {},
  });
  await before.beginShutdownDisposition(createQuestionStore(S.db).getById(row.id), { message: 'Bot is restarting' });
}

function fakeSpawner() {
  const spawned = [];
  const fired = [];
  return {
    spawned, fired,
    spawn: async (sessionKey) => {
      spawned.push(sessionKey);
      return { fireUserMessage: (text) => { fired.push({ sessionKey, text }); return true; } };
    },
  };
}

describe('boot — the restart wake', () => {
  let S;
  beforeEach(() => { S = setup(); });
  afterEach(() => { try { S.db.close(); fs.rmSync(S.dir, { recursive: true, force: true }); } catch {} });

  test('a row owed a wake sends {cancelled, reason: "restart", answers} into the resumed session, once', async () => {
    await askTapRestart(S);
    const after = S.make();
    const sp = fakeSpawner();
    const opts = { handlers: after, spawn: sp.spawn, hasSavedSession: () => true };
    await Promise.all(scheduleRestartWakes(opts));
    await Promise.all(scheduleRestartWakes(opts));   // a second boot pass owes nothing
    assert.equal(sp.fired.length, 1);
    assert.equal(sp.fired[0].sessionKey, 'g:576');
    assert.deepEqual(JSON.parse(sp.fired[0].text.match(/\{.*\}/s)[0]), {
      cancelled: true, reason: 'restart',
      answers: [{ header: '#1', selected: ['wall'], respondent: { id: 438846100, first_name: 'Nastya' } }],
    });
  });

  test('a session without a saved Claude conversation is never spawned; its wake is cleared and logged', async () => {
    await askTapRestart(S);
    const after = S.make();
    const sp = fakeSpawner();
    await Promise.all(scheduleRestartWakes({ handlers: after, spawn: sp.spawn, hasSavedSession: () => false }));
    assert.deepEqual(sp.spawned, []);
    assert.equal(after.listRestartWakes().length, 0, 'the wake is not left owed');
    assert.ok(S.events.some((e) => e.kind === 'question-restart-wake-skipped' && e.detail.reason === 'no-saved-session'));
  });

  test('a session with a clean-resume claim is woken only after that claim settles', async () => {
    await askTapRestart(S);
    const after = S.make();
    const sp = fakeSpawner();
    let release;
    const claim = new Promise((r) => { release = r; });
    const pending = scheduleRestartWakes({
      handlers: after, spawn: sp.spawn, hasSavedSession: () => true,
      recoveryTasksFor: (sessionKey) => (sessionKey === 'g:576' ? [claim] : null),
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sp.spawned, [], 'not spawned while the claim runs');
    release({ status: 'replay-skipped' });
    await Promise.all(pending);
    assert.equal(sp.fired.length, 1);
  });
});

describe('boot — polygram.js uses the restart wake', () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');
  test('boot schedules the wakes with the saved-session check, before polling', () => {
    const at = SRC.indexOf('scheduleRestartWakes({');
    assert.notEqual(at, -1, 'boot never schedules the restart wakes');
    assert.match(SRC.slice(at, at + 800), /hasSavedSession: \(sessionKey\) => Boolean\(getClaudeSessionId\(db, sessionKey\)\)/);
    assert.ok(at < SRC.indexOf('pollBot(bot)'));
  });
});
