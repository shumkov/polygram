'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, cleanupDb } = require('./helpers/db-fixture');
const { createExternalJobService } = require('../lib/external-jobs/service');
const { createExternalJobDispatch } = require('../lib/external-jobs/dispatch');
const { createMailboxService } = require('../lib/mailbox/service');
const envelope = require('../lib/mailbox/envelope');

const routes = {
  orchestrator: { chatId: '-1001', threadId: '11' },
  marketing: { chatId: '-1001', threadId: '12' },
  ops: { chatId: '-1001', threadId: '13' },
};
const session = (role) => `${routes[role].chatId}:${routes[role].threadId}`;
const resolveTarget = (route) => ({ chatId: route.chatId, threadId: route.threadId, sessionKey: `${route.chatId}:${route.threadId}` });
const HOUR = 3600000;
const quiet = { error() {}, warn() {}, log() {} };

// Real external jobs and mailbox over one SQLite file; only the agent turn
// is simulated. `turn(job, f)` decides how each delivered prompt ends.
function fixture(t, { mailbox = {}, jobs: jobSettings = {}, turn, recoverInactive } = {}) {
  const { db, dbPath } = freshDb('mailbox-delivery');
  let clock = 10 * HOUR;
  const config = { bot: { externalJobs: { enabled: true, routes: structuredClone(routes), ...jobSettings }, mailbox: {
    enabled: true,
    roles: { orchestrator: { about: 'Owns strategy' }, marketing: { about: 'Campaigns' }, ops: { about: 'Operations' } },
    allow: { orchestrator: ['*'], marketing: ['orchestrator'] },
    ...mailbox,
  } } };
  const f = { db, config, turns: [], recoveries: [], logs: [], advance(ms) { clock += ms; }, now: () => clock };
  const record = { error: (line) => f.logs.push(line), warn: (line) => f.logs.push(line), log() {} };
  const runtime = { dispatch: async (job, hooks) => {
    hooks.onSend?.();
    f.turns.push(job);
    return (turn || (async () => ({ outcome: 'succeeded', text: '', inactive: true })))(job, f);
  } };
  f.jobs = createExternalJobService({ config, db, botName: 'test', resolveTarget, now: () => clock,
    dispatch: createExternalJobDispatch({ dispatchExternalEvent: (origin, run) => run(), runtime, getMailbox: () => f.mailbox, logger: quiet }),
    checkInactive: async () => false,
    recoverInactive: async (job, confirm) => { f.recoveries.push(job.requestId); return (recoverInactive || (async () => false))(job, confirm, f); },
    deliverPart: async () => ({ messageId: 1 }), logger: quiet });
  f.make = (overrides = {}) => createMailboxService({ config: { bot: { ...config.bot, mailbox: { ...config.bot.mailbox, ...overrides } } },
    db, botName: 'test', jobs: f.jobs, resolveTarget, now: () => clock, logger: record });
  f.mailbox = f.make();
  f.jobs.start(); f.mailbox.start();
  t.after(() => { f.mailbox.stop(); f.jobs.stop(); cleanupDb(dbPath, db); });
  f.human = (role) => { f.mailbox.noteHumanPrompt(session(role)); return f.mailbox.scope(session(role)); };
  f.job = (routeId, requestId) => db.raw.prepare('SELECT * FROM external_jobs WHERE route_id=? AND request_id=?').get(routeId, requestId);
  f.notices = () => db.raw.prepare("SELECT * FROM external_jobs WHERE request_id GLOB 'mailbox-notice:*' ORDER BY id").all();
  f.row = (id) => db.raw.prepare('SELECT * FROM mailbox_messages WHERE id=?').get(id);
  return f;
}
const ask = (to, body = 'What is the Q3 budget?') => ({ to, kind: 'ask', body });

test('a message is stored and queued as one external job on the frozen target route', (t) => {
  const f = fixture(t);
  const token = f.human('orchestrator');
  const sent = f.mailbox.send(token, ask('marketing'));
  const row = f.row(sent.id);
  const job = f.job('marketing', `mailbox:${sent.id}`);
  assert.equal(job.state, 'queued');
  assert.equal(job.task, envelope.renderTask(row));
  assert.deepEqual(JSON.parse(job.payload), envelope.renderPayload(row));
  assert.equal(JSON.parse(job.target).sessionKey, session('marketing'));
  for (const secret of [token, f.mailbox.scope(session('marketing'))]) assert.ok(!job.task.includes(secret) && !job.payload.includes(secret), 'no token is stored with the job');
});

test('a refused submit rolls back the message and the refusal reaches the caller', (t) => {
  const f = fixture(t, { jobs: { maxPending: 1 } });
  const token = f.human('orchestrator');
  f.mailbox.send(token, ask('marketing', 'first'));
  assert.throws(() => f.mailbox.send(token, ask('ops', 'second')), /queue full/);
  assert.equal(f.db.raw.prepare('SELECT count(*) n FROM mailbox_messages').get().n, 1);
});

test('the job submit joins an enclosing transaction instead of committing on its own', (t) => {
  const f = fixture(t);
  const input = { routeId: 'marketing', requestId: 'mailbox:m_nested', task: 'Envelope', payload: { body: 'x' } };
  assert.throws(() => f.db.raw.transaction(() => { f.jobs.submit(input); throw new Error('later failure'); }).immediate(), /later failure/);
  assert.equal(f.job('marketing', 'mailbox:m_nested'), undefined, 'the inner immediate transaction became a savepoint and rolled back');
  f.db.raw.transaction(() => f.jobs.submit(input)).immediate();
  assert.equal(f.job('marketing', 'mailbox:m_nested').state, 'queued');
});

test('ask, reply and the asker turn: the reply quotes the ask and nothing else returns', async (t) => {
  const f = fixture(t, { turn: async (job, fx) => {
    if (job.routeId === 'marketing') {
      assert.match(job.task, /^\[Inter-session message\] from=role:orchestrator to=role:marketing kind=ask/);
      assert.ok(job.task.includes(fx.mailbox.scope(session('marketing'))), 'the delivered prompt carries the target session token');
      fx.mailbox.reply(fx.mailbox.scope(session('marketing')), { inReplyTo: job.payload.message.id, body: 'Budget is 10k' });
    }
    return { outcome: 'succeeded', text: 'Answered.', inactive: true };
  } });
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick(); await f.jobs.tick();
  assert.deepEqual(f.turns.map((job) => job.routeId), ['marketing', 'orchestrator']);
  const back = f.turns[1];
  assert.match(back.task, /kind=reply/);
  assert.match(back.task, new RegExp(`This answers your ask ${question.id}`));
  assert.equal(back.payload.message.body, 'Budget is 10k');
  assert.deepEqual(back.payload.ask, { id: question.id, from: 'role:orchestrator', to: 'role:marketing', body: 'What is the Q3 budget?' });
  await f.mailbox.tick(); await f.jobs.tick();
  assert.deepEqual(f.notices(), [], 'an answered ask gets no notice');
  assert.equal(f.turns.length, 2);
});

test('asks to two roles run as concurrent turns', async (t) => {
  const open = [];
  const f = fixture(t, { turn: () => new Promise((resolve) => open.push(resolve)) });
  const token = f.human('orchestrator');
  f.mailbox.send(token, ask('marketing')); f.mailbox.send(token, ask('ops'));
  const ticking = f.jobs.tick();
  for (let n = 0; n < 20; n++) await new Promise(setImmediate);
  try { assert.deepEqual(f.turns.map((job) => job.routeId).sort(), ['marketing', 'ops']); }
  finally { for (const resolve of open) resolve({ outcome: 'succeeded', text: '', inactive: true }); }
  await ticking;
});

test('a turn that ends without a reply yields one notice; a late reply still arrives', async (t) => {
  const f = fixture(t);
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.mailbox.tick();
  assert.deepEqual(f.notices(), [], 'no notice while the delivery is still queued');
  await f.jobs.tick();
  await f.mailbox.tick(); await f.mailbox.tick();
  const notices = f.notices();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].request_id, `mailbox-notice:${question.id}`);
  assert.equal(notices[0].route_id, 'orchestrator');
  assert.match(notices[0].task, /^\[Inter-session notice\] from=system:polygram to=role:orchestrator/);
  assert.match(notices[0].task, /turn ended without a reply/);
  assert.equal(f.row(question.id).notice_sent, 1);

  await f.jobs.tick();
  assert.equal(f.turns.at(-1).requestId, `mailbox-notice:${question.id}`);
  assert.throws(() => f.mailbox.send(f.mailbox.scope(session('orchestrator')), ask('ops')), /depth/i, 'a notice turn can only reply');

  const late = f.mailbox.reply(f.mailbox.scope(session('marketing')), { inReplyTo: question.id, body: 'Sorry, 10k' });
  await f.jobs.tick(); await f.mailbox.tick();
  assert.equal(f.turns.at(-1).requestId, `mailbox:${late.id}`);
  assert.equal(f.notices().length, 1, 'notices never repeat');
});

test('failed and interrupted deliveries each produce a notice with their reason', async (t) => {
  for (const [result, reason] of [[{ outcome: 'failed', error: 'provider rejected', inactive: true }, /delivery failed/], [{ outcome: 'interrupted', inactive: true }, /interrupted/]]) {
    const f = fixture(t, { turn: async () => result });
    const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
    await f.jobs.tick(); await f.mailbox.tick();
    const [notice] = f.notices();
    assert.match(notice.task, reason);
    assert.equal(JSON.parse(notice.payload).ask.id, question.id);
  }
});

test('an uncertain delivery gets a recovery probe with backoff and a notice, and is never replayed', async (t) => {
  let idle = false;
  const f = fixture(t, {
    turn: async (job) => { if (job.routeId === 'marketing') throw new Error('Lost turn receipt'); return { outcome: 'succeeded', inactive: true }; },
    recoverInactive: async (job, confirm) => { if (!idle) return false; confirm(); return true; },
  });
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick();
  assert.equal(f.job('marketing', `mailbox:${question.id}`).state, 'unknown');
  await f.mailbox.tick();
  assert.deepEqual(f.recoveries, [`mailbox:${question.id}`]);
  assert.match(f.notices()[0].task, /uncertain/, 'the asker hears about it whether or not recovery worked');
  await f.mailbox.tick();
  assert.equal(f.recoveries.length, 1, 'a failed recovery waits for its backoff');
  idle = true;
  f.advance(61000); await f.mailbox.tick();
  assert.equal(f.recoveries.length, 2);
  assert.equal(f.job('marketing', `mailbox:${question.id}`).inactive, 1, 'recovery unblocks the session queue');
  f.advance(HOUR); await f.mailbox.tick();
  assert.equal(f.recoveries.length, 2, 'a recovered job is not probed again');
  const tell = f.mailbox.send(f.mailbox.scope(session('orchestrator')), { to: 'marketing', kind: 'tell', body: 'FYI' });
  await f.jobs.tick();
  assert.equal(f.turns.filter((job) => job.requestId === `mailbox:${question.id}`).length, 1, 'the uncertain message is never replayed');
  assert.ok(f.turns.some((job) => job.requestId === `mailbox:${tell.id}`), 'the recovered session takes new work');
});

// The photoroom role, 2026-12-02: the 90-minute ceiling resolved a delivery's
// turn while Claude was still working (a background shell ran too), so the
// job settled without an inactivity proof. A restart then closed the session,
// and checkInactive has no live process to probe. A later wake to that role
// sat queued ("Previous turn inactivity is not confirmed") until a human wrote
// in the topic. The queued wake must spawn the session, as its own dispatch
// would, and prove the old turn over.
test('a wake to a role whose session a restart closed after an unproven turn spawns it and is delivered', async (t) => {
  const f = fixture(t, {
    turn: async (job, fx) => ({ outcome: 'succeeded', text: '', inactive: fx.turns.length > 1 }),
    recoverInactive: async (job, confirm) => { confirm(); return true; },
  });
  const token = f.human('orchestrator');
  const first = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Review the new drop' });
  await f.jobs.tick();
  assert.equal(f.job('marketing', `mailbox:${first.id}`).inactive, 0, 'the turn ended without proof that Claude stopped working');
  await f.jobs.tick(); await f.mailbox.tick();
  assert.deepEqual(f.recoveries, [], 'nothing spawns a closed session while no work waits for it');

  const wake = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'The drop is ready for review' });
  await f.jobs.tick(); await f.jobs.tick(); await f.jobs.tick();
  assert.deepEqual(f.recoveries, [`mailbox:${first.id}`], 'the waiting wake recovers the job that blocks it');
  assert.equal(f.job('marketing', `mailbox:${first.id}`).inactive, 1);
  assert.deepEqual(f.turns.map((job) => job.requestId), [`mailbox:${first.id}`, `mailbox:${wake.id}`], 'the wake starts a turn');
});

// A wake that cannot prove the session idle (a spawn failed, Claude still
// works) waits a minute: a pass also runs on every submit and settled turn.
test('an unconfirmed wake waits a minute before it tries again', async (t) => {
  let idle = false;
  const f = fixture(t, {
    turn: async (job, fx) => ({ outcome: 'succeeded', text: '', inactive: fx.turns.length > 1 }),
    recoverInactive: async (job, confirm) => { if (!idle) return false; confirm(); return true; },
  });
  const token = f.human('orchestrator');
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'First' });
  await f.jobs.tick();
  const wake = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Second' });
  await f.jobs.tick(); await f.jobs.tick();
  f.mailbox.send(token, { to: 'ops', kind: 'tell', body: 'Elsewhere' });
  await f.jobs.tick();
  assert.equal(f.recoveries.length, 1, 'other passes do not retry the wake');
  f.advance(59000); await f.jobs.tick();
  assert.equal(f.recoveries.length, 1, 'not before a minute');
  idle = true;
  f.advance(2000); await f.jobs.tick(); await f.jobs.tick(); await f.jobs.tick();
  assert.equal(f.recoveries.length, 2);
  assert.ok(f.turns.some((job) => job.requestId === `mailbox:${wake.id}`));
});

// A wake holds a dispatch slot; when it ends unconfirmed, the freed slot
// serves another session at once rather than at the minute tick.
test('a slot freed by an unconfirmed wake serves another session at once', async (t) => {
  const f = fixture(t, {
    jobs: { maxConcurrent: 1 },
    turn: async (job, fx) => ({ outcome: 'succeeded', text: '', inactive: fx.turns.length > 1 }),
  });
  const token = f.human('orchestrator');
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'First' });
  await f.jobs.tick();
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Second' });
  const other = f.mailbox.send(token, { to: 'ops', kind: 'tell', body: 'Elsewhere' });
  // Only the passes the service schedules itself: no tick from the test.
  for (let n = 0; n < 30; n++) await new Promise(setImmediate);
  assert.equal(f.recoveries.length, 1);
  assert.ok(f.turns.some((job) => job.requestId === `mailbox:${other.id}`), 'the other session ran without waiting for the timer');
});

// An unknown outcome keeps its owner's recovery (here the mailbox's), so a
// queued job never wakes the session over it.
test('a queued wake does not recover an unknown delivery in place of its owner', async (t) => {
  const f = fixture(t, { turn: async (job, fx) => { if (fx.turns.length === 1) throw new Error('Lost turn receipt'); return { outcome: 'succeeded', inactive: true }; } });
  const token = f.human('orchestrator');
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'First' });
  await f.jobs.tick();
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Second' });
  await f.jobs.tick(); await f.jobs.tick();
  assert.deepEqual(f.recoveries, [], 'the drain leaves an unknown job to the mailbox');
});

test('an uncertain notice turn is recovered too', async (t) => {
  const f = fixture(t, {
    turn: async (job) => { if (job.requestId.startsWith('mailbox-notice:')) throw new Error('Lost turn receipt'); return { outcome: 'succeeded', inactive: true }; },
    recoverInactive: async (job, confirm) => { confirm(); return true; },
  });
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick(); await f.mailbox.tick(); await f.jobs.tick(); await f.mailbox.tick();
  assert.deepEqual(f.recoveries, [`mailbox-notice:${question.id}`]);
  assert.equal(f.notices().length, 1, 'notices never produce notices');
});

test('kill switch: a disabled mailbox withdraws its queued jobs without sending or blocking the session', async (t) => {
  const f = fixture(t);
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  f.mailbox.stop();
  f.mailbox = f.make({ enabled: false });
  f.jobs.submit({ routeId: 'marketing', requestId: 'notifications:after', task: 'Read notifications', payload: {} });
  await f.jobs.tick(); await f.jobs.tick();
  const withdrawn = f.job('marketing', `mailbox:${question.id}`);
  assert.equal(withdrawn.state, 'failed'); assert.equal(withdrawn.error, 'withdrawn'); assert.equal(withdrawn.inactive, 1);
  assert.deepEqual(f.turns.map((job) => job.requestId), ['notifications:after'], 'nothing was sent for the withdrawn job and the queue moved on');
});

test('a paused target holds delivery until resume', async (t) => {
  const f = fixture(t);
  f.jobs.pauseSession(session('marketing'), true);
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  assert.equal(question.state, 'paused');
  await f.jobs.tick(); await f.mailbox.tick();
  assert.equal(f.turns.length, 0); assert.deepEqual(f.notices(), []);
  f.jobs.pauseSession(session('marketing'), false);
  await f.jobs.tick();
  assert.equal(f.turns[0].requestId, `mailbox:${question.id}`);
});

test('the poller runs once at start', async (t) => {
  const f = fixture(t);
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick();
  f.mailbox.stop();
  f.mailbox = f.make();
  f.mailbox.start();
  for (let n = 0; n < 20 && !f.notices().length; n++) await new Promise(setImmediate);
  assert.equal(f.notices()[0]?.request_id, `mailbox-notice:${question.id}`);
});

test('a reply whose delivery fails leaves the ask open and gives the asker one notice', async (t) => {
  const f = fixture(t, { turn: async (job, fx) => {
    if (job.routeId === 'marketing') {
      fx.mailbox.reply(fx.mailbox.scope(session('marketing')), { inReplyTo: job.payload.message.id, body: 'Budget is 10k' });
      return { outcome: 'succeeded', inactive: true };
    }
    if (job.requestId.startsWith('mailbox:')) return { outcome: 'failed', error: 'provider rejected', inactive: true };
    return { outcome: 'succeeded', inactive: true };
  } });
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick(); await f.jobs.tick();
  const reply = f.db.raw.prepare("SELECT * FROM mailbox_messages WHERE kind='reply'").get();
  assert.equal(f.job('orchestrator', `mailbox:${reply.id}`).state, 'failed');
  await f.mailbox.tick(); await f.mailbox.tick();
  const notices = f.notices();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].request_id, `mailbox-notice:${reply.id}`, 'a notice about a reply is keyed on the reply');
  assert.match(notices[0].task, new RegExp(`about=${question.id}`));
  assert.match(notices[0].task, /role:marketing replied, but the reply was not delivered; ask again if you still need it/);
  assert.deepEqual(JSON.parse(notices[0].payload).reply, { id: reply.id, state: 'failed', error: 'provider rejected' });
  await f.jobs.tick(); await f.mailbox.tick();
  assert.equal(f.notices().length, 1, 'still exactly one notice');
});

test('a retried message reports the real state of its first delivery', async (t) => {
  const f = fixture(t, { turn: async (job) => (job.routeId === 'marketing'
    ? { outcome: 'failed', error: 'provider rejected', inactive: true }
    : (() => { throw new Error('Lost turn receipt'); })()) });
  const token = f.human('orchestrator');
  const first = f.mailbox.send(token, ask('marketing'));
  assert.equal(first.state, 'queued');
  await f.jobs.tick();
  assert.deepEqual(f.mailbox.send(token, ask('marketing')), { id: first.id, state: 'failed', duplicate: true }, 'a failed delivery is not reported as queued');

  const uncertain = f.mailbox.send(token, ask('ops', 'Status?'));
  await f.jobs.tick();
  assert.equal(f.mailbox.send(token, ask('ops', 'Status?')).state, 'unknown');

  const later = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Held message' });
  f.mailbox.stop();
  f.mailbox = f.make({ enabled: false });
  await f.jobs.tick();
  f.mailbox = f.make();
  f.mailbox.noteHumanPrompt(session('orchestrator'));
  assert.equal(f.mailbox.send(f.mailbox.scope(session('orchestrator')), { to: 'marketing', kind: 'tell', body: 'Held message' }).state, 'failed', 'a withdrawn delivery is not reported as queued');
  assert.notEqual(later.id, uncertain.id);
});

test('a missing delivery job is logged with its ids and retried with backoff, not every poll', async (t) => {
  const f = fixture(t);
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  f.db.raw.prepare('DELETE FROM external_jobs WHERE request_id=?').run(`mailbox:${question.id}`);
  await f.mailbox.tick(); await f.mailbox.tick();
  assert.equal(f.logs.length, 1, f.logs.join('\n'));
  assert.match(f.logs[0], new RegExp(`ask ${question.id}.*MAILBOX_DELIVERY_MISSING`));
  f.advance(61000); await f.mailbox.tick();
  assert.equal(f.logs.length, 2, 'retried once its backoff expired');
});

test('only a missing notice job is treated as not yet submitted; other lookup errors hold the notice', async (t) => {
  const f = fixture(t);
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick();
  const realGet = f.jobs.get;
  f.jobs.get = (input) => {
    if (input.requestId.startsWith('mailbox-notice:')) throw Object.assign(new Error('database is locked: /private/detail'), { code: 'SQLITE_BUSY' });
    return realGet(input);
  };
  await f.mailbox.tick();
  assert.deepEqual(f.notices(), [], 'an unreadable notice state must not be guessed as unsent');
  assert.equal(f.row(question.id).notice_sent, 0);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0], new RegExp(`ask ${question.id}.*SQLITE_BUSY`));
  assert.doesNotMatch(f.logs[0], /private/, 'mailbox logs ids and codes, not message text');
  f.jobs.get = realGet;
  f.advance(61000); await f.mailbox.tick();
  assert.equal(f.notices().length, 1);
});

test('retry state is dropped once an ask is answered, so a later notice is not delayed', async (t) => {
  const f = fixture(t, { turn: async (job) => (job.routeId === 'orchestrator' && job.requestId.startsWith('mailbox:')
    ? { outcome: 'failed', inactive: true } : { outcome: 'succeeded', inactive: true }) });
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick();
  const realSubmit = f.jobs.submit;
  f.jobs.submit = (input) => {
    if (input.requestId.startsWith('mailbox-notice:')) throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
    return realSubmit(input);
  };
  await f.mailbox.tick();
  assert.deepEqual(f.notices(), []);
  assert.equal(f.logs.length, 1, 'the failed notice is in backoff');
  f.jobs.submit = realSubmit;
  f.mailbox.reply(f.mailbox.scope(session('marketing')), { inReplyTo: question.id, body: 'Late answer' });
  await f.mailbox.tick();
  await f.jobs.tick();
  await f.mailbox.tick();
  assert.equal(f.notices().length, 1, 'the failed reply delivery is reported without waiting out a stale backoff');
  assert.match(f.notices()[0].task, /replied, but the reply was not delivered/);
});

test('after a notice about an ask, the same ask sent again is a new message, not a duplicate', async (t) => {
  const f = fixture(t, { turn: async (job, fx) => {
    if (job.routeId === 'marketing') {
      fx.mailbox.reply(fx.mailbox.scope(session('marketing')), { inReplyTo: job.payload.message.id, body: 'Budget is 10k' });
      return { outcome: 'succeeded', inactive: true };
    }
    if (job.requestId.startsWith('mailbox:')) return { outcome: 'failed', error: 'provider rejected', inactive: true };
    return { outcome: 'succeeded', inactive: true };
  } });
  const token = f.human('orchestrator');
  const first = f.mailbox.send(token, ask('marketing'));
  await f.jobs.tick(); await f.jobs.tick(); await f.mailbox.tick();
  assert.equal(f.notices().length, 1, 'the asker was told the reply did not arrive');
  f.advance(3 * 60000);
  // The notice turn replaced the asker's grant; a re-ask comes from a later prompt with its own command.
  const again = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  assert.notEqual(again.id, first.id, 'a deliberate re-ask must not collapse into the answered ask');
  assert.equal(again.duplicate, undefined);
  assert.equal(f.job('marketing', `mailbox:${again.id}`).state, 'queued');
});

test('a late reply that fails after a no-reply notice is still reported, exactly once', async (t) => {
  const f = fixture(t, { turn: async (job) => (job.routeId === 'orchestrator' && job.requestId.startsWith('mailbox:')
    ? { outcome: 'failed', error: 'provider rejected', inactive: true } : { outcome: 'succeeded', inactive: true }) });
  const question = f.mailbox.send(f.human('orchestrator'), ask('marketing'));
  await f.jobs.tick(); await f.mailbox.tick();
  assert.match(f.notices()[0].task, /turn ended without a reply/, 'the asker was promised that a late reply still arrives');
  await f.jobs.tick();
  const late = f.mailbox.reply(f.mailbox.scope(session('marketing')), { inReplyTo: question.id, body: 'Sorry, 10k' });
  await f.jobs.tick();
  assert.equal(f.job('orchestrator', `mailbox:${late.id}`).state, 'failed');
  await f.mailbox.tick(); await f.mailbox.tick();
  const replyNotices = f.notices().filter((job) => job.request_id === `mailbox-notice:${late.id}`);
  assert.equal(replyNotices.length, 1, 'the failed late reply gets its own notice');
  assert.match(replyNotices[0].task, /role:marketing replied/);
  assert.equal(replyNotices[0].route_id, 'orchestrator');
  assert.equal(f.notices().length, 2);
  await f.jobs.tick(); await f.mailbox.tick();
  assert.equal(f.notices().length, 2, 'no further notices');
});

test('the reply notice says "may not have been delivered" only when the reply delivery is uncertain', async (t) => {
  for (const [result, wording] of [
    [{ outcome: 'failed', inactive: true }, /the reply was not delivered/],
    [{ outcome: 'interrupted', inactive: true }, /the reply was not delivered/],
    [null, /the reply may not have been delivered/],
  ]) {
    const f = fixture(t, { turn: async (job, fx) => {
      if (job.routeId === 'marketing') {
        fx.mailbox.reply(fx.mailbox.scope(session('marketing')), { inReplyTo: job.payload.message.id, body: 'Budget is 10k' });
        return { outcome: 'succeeded', inactive: true };
      }
      if (job.requestId.startsWith('mailbox:')) { if (!result) throw new Error('Lost turn receipt'); return result; }
      return { outcome: 'succeeded', inactive: true };
    } });
    f.mailbox.send(f.human('orchestrator'), ask('marketing'));
    await f.jobs.tick(); await f.jobs.tick(); await f.mailbox.tick();
    const [notice] = f.notices();
    assert.match(notice.task, wording, result?.outcome ?? 'unknown');
  }
});

test('a held notice names a stable reason for queue and route refusals, never message text', async (t) => {
  const full = fixture(t, { jobs: { maxPending: 2 } });
  const first = full.mailbox.send(full.human('orchestrator'), ask('marketing'));
  await full.jobs.tick();
  full.jobs.pauseSession(session('ops'), true);
  const token = full.mailbox.scope(session('orchestrator'));
  full.mailbox.send(token, { to: 'ops', kind: 'tell', body: 'one' });
  full.mailbox.send(token, { to: 'ops', kind: 'tell', body: 'two' });
  await full.mailbox.tick();
  assert.equal(full.logs.length, 1, full.logs.join('\n'));
  assert.match(full.logs[0], new RegExp(`ask ${first.id} held: EXTERNAL_JOB_QUEUE_FULL$`));

  const gone = fixture(t);
  const question = gone.mailbox.send(gone.human('orchestrator'), ask('marketing'));
  await gone.jobs.tick();
  delete gone.config.bot.externalJobs.routes.orchestrator;
  await gone.mailbox.tick();
  assert.equal(gone.logs.length, 1, gone.logs.join('\n'));
  assert.match(gone.logs[0], new RegExp(`ask ${question.id} held: EXTERNAL_JOB_ROUTE_UNAVAILABLE$`));
});

test('a failed poll is logged by code, never by message text', async (t) => {
  const f = fixture(t);
  await new Promise(setImmediate); // let the poll started by start() settle
  f.db.raw.exec('ALTER TABLE mailbox_messages RENAME TO mailbox_messages_moved');
  await f.mailbox.tick();
  assert.equal(f.logs.length, 1, f.logs.join('\n'));
  assert.match(f.logs[0], /^\[mailbox\] polling failed: SQLITE_ERROR$/);
  f.db.raw.exec('ALTER TABLE mailbox_messages_moved RENAME TO mailbox_messages');
});
