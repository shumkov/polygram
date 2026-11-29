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

test('a transcript longer than the daemon accepts keeps its newest whole lines', () => {
  const turns = Array.from({ length: 3000 }, (_, i) => ({ kind: 'caller', text: `${'x'.repeat(100)} ${i}` }));
  const text = renderTranscript({ callerName: 'I'.repeat(64), turns, lastReply: [{ kind: 'talker', text: 'the last word' }] });
  assert.ok(text.length <= 200 * 1024);
  assert.ok(text.endsWith('Shumabit: the last word'));
  assert.ok(text.startsWith(`${'I'.repeat(64)}: `), 'it starts on a whole line');
});
