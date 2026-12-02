'use strict';

// A service stop (a deploy) must not drop the transcripts of open calls:
// the stop waits for their hand-over, retries included, within its budget.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createFinalizer, renderTranscript } = require('../lib/talk/finalize');

const quiet = { log() {}, error() {} };

test('drain waits for a hand-over that is between retries, and gives up at its budget', async () => {
  let answers = ['DAEMON_UNAVAILABLE', null];
  const calls = [];
  const finalizer = createFinalizer({
    daemon: { endCall: async (input) => { calls.push(input); const code = answers.shift(); if (code) throw Object.assign(new Error('x'), { code }); return {}; } },
    setTimer: (fn) => setTimeout(fn, 20),
    logger: quiet,
  });
  void finalizer.finalize({ callId: 'AbCdEfGhIjKlMnOpQrStUv', turns: [{ kind: 'caller', text: 'hi' }] }, 'service-stop');
  await finalizer.drain(2_000);
  assert.equal(calls.length, 2, 'the retry ran before drain resolved');

  answers = Array(10).fill('DAEMON_UNAVAILABLE');
  const slow = createFinalizer({
    daemon: { endCall: async () => { throw Object.assign(new Error('x'), { code: answers.shift() }); } },
    setTimer: (fn) => setTimeout(fn, 60_000),
    logger: quiet,
  });
  void slow.finalize({ callId: 'AbCdEfGhIjKlMnOpQrStUv', turns: [] }, 'service-stop');
  const t0 = Date.now();
  await slow.drain(100);
  assert.ok(Date.now() - t0 < 1_000, 'the budget bounds the wait');
});

test('a hand-over the page could not make shows in the transcript', () => {
  const text = renderTranscript({ callerName: 'Ivan', turns: [{ kind: 'task', text: 'Count orders' }, { kind: 'refused' }] });
  assert.equal(text, 'Shumabit → agent: Count orders\n(the task could not be handed over)');
});

test('a transcript longer than the daemon accepts keeps its newest whole lines', () => {
  const turns = Array.from({ length: 3000 }, (_, i) => ({ kind: 'caller', text: `${'x'.repeat(100)} ${i}` }));
  const text = renderTranscript({ callerName: 'I'.repeat(64), turns, lastReply: [{ kind: 'talker', text: 'the last word' }] });
  assert.ok(text.length <= 200 * 1024);
  assert.ok(text.endsWith('Shumabit: the last word'));
  assert.ok(text.startsWith(`${'I'.repeat(64)}: `), 'it starts on a whole line');
});

test('a hand-over still pending when the service stops is retried at its next start, from the state directory', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The daemon is away (a deploy): every attempt fails, then the service stops.
  const away = createFinalizer({
    daemon: { endCall: async () => { throw Object.assign(new Error('x'), { code: 'DAEMON_UNAVAILABLE' }); } },
    setTimer: (fn) => setTimeout(fn, 60_000), stateDir: dir, logger: quiet,
  });
  void away.finalize({ callId: 'AbCdEfGhIjKlMnOpQrStUv', callerName: 'Ivan', turns: [{ kind: 'caller', text: 'Сколько заказов?' }] }, 'page-end');
  await away.drain(50);
  // The next start finds it and hands it over.
  const calls = [];
  const next = createFinalizer({ daemon: { endCall: async (input) => { calls.push(input); return {}; } }, stateDir: dir, logger: quiet });
  await next.resume();
  assert.deepEqual(calls, [{ callId: 'AbCdEfGhIjKlMnOpQrStUv', transcript: 'Ivan: Сколько заказов?', reason: 'page-end' }]);
  const again = createFinalizer({ daemon: { endCall: async (input) => { calls.push(input); return {}; } }, stateDir: dir, logger: quiet });
  await again.resume();
  assert.equal(calls.length, 1, 'a delivered hand-over is gone from the state directory');
});

test('the talk server hands over what its last run left pending when it starts', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createTalkServer } = require('../lib/talk/server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const left = createFinalizer({ daemon: { endCall: async () => { throw Object.assign(new Error('x'), { code: 'DAEMON_UNAVAILABLE' }); } }, setTimer: (fn) => setTimeout(fn, 60_000), stateDir: dir, logger: quiet });
  void left.finalize({ callId: 'AbCdEfGhIjKlMnOpQrStUv', turns: [{ kind: 'caller', text: 'hi' }] }, 'idle');
  await left.drain(50);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 1);
  for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, 'owner-only: it holds the callId and the transcript');
  const calls = [];
  const { server, resumed } = createTalkServer({
    staticDir: path.join(__dirname, '..', 'voice-call', 'web'),
    daemon: { endCall: async (input) => { calls.push(input); return {}; } },
    minter: { mint: async () => 'x' }, stateDir: dir, logger: quiet,
  });
  t.after(() => server.close());
  await resumed;
  assert.deepEqual(calls.map((c) => [c.callId, c.reason, c.transcript]), [['AbCdEfGhIjKlMnOpQrStUv', 'idle', 'Caller: hi']]);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 0);
});

test('a role\'s task and result name the role in the transcript', () => {
  const text = renderTranscript({ callerName: 'Ivan', turns: [
    { kind: 'task', text: 'Plan this week?', role: 'ops' },
    { kind: 'task', text: 'Count orders' },
    { kind: 'result', taskId: 't1', role: 'ops' },
  ] });
  assert.equal(text, 'Shumabit → ops: Plan this week?\nShumabit → agent: Count orders\n(result of task t1 from ops arrived)');
});
