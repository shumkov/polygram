'use strict';

// A forgotten call must not run for an hour: it ends by itself after its
// silence (voiceCallSilenceEndS, ten minutes by default) with no words from
// the caller, no speech from the talker and no task pending. Only what the
// server hears moves the clock (calls.js heard()); the page's heartbeat
// keeps a call open but does not make it heard, so a phone left in a room
// with noise and no words still ends.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createCallRegistry } = require('../lib/talk/calls');

const MIN = 60_000;
const CALL_ID = 'AbCdEfGhIjKlMnOpQrStUv';

function fixture({ silenceEndS = 600 } = {}) {
  let t = 1_000_000;
  const dropped = [];
  const registry = createCallRegistry({ now: () => t, onDrop: (call, reason) => dropped.push(reason) });
  const call = registry.open(CALL_ID, { silenceEndS });
  // The page's heartbeat every 30 s: the call stays open, but is not heard.
  // `each` runs at every step (a task's status poll, say).
  const advance = (ms, each = () => {}) => {
    const until = t + ms;
    while (t < until) {
      t = Math.min(until, t + 30_000);
      registry.touch(registry.get(CALL_ID));
      each(t);
      registry.sweep();
    }
  };
  return { registry, call, dropped, advance, now: () => t };
}

describe('silence end', () => {
  test('after ten minutes with nothing heard the call ends with reason silence, and the reason is remembered', () => {
    const f = fixture();
    f.advance(10 * MIN - 30_000);
    assert.deepEqual(f.dropped, [], 'still open just before');
    f.advance(30_000);
    assert.deepEqual(f.dropped, ['silence']);
    assert.deepEqual(f.registry.ended(CALL_ID), { reason: 'silence', silenceEndS: 600 });
    // Remembered for a while for the page, then forgotten.
    f.advance(16 * MIN);
    assert.equal(f.registry.ended(CALL_ID), null);
  });

  // Ivan, 2026-12-02: a muted call does not end; the call's maximum
  // duration still ends it.
  test('a muted call is not ended for its silence; unmuting restarts the ten minutes', () => {
    const f = fixture();
    f.registry.mute(f.call, true);
    f.advance(30 * MIN);
    assert.deepEqual(f.dropped, []);
    f.registry.mute(f.call, false);
    f.advance(10 * MIN - 30_000);
    assert.deepEqual(f.dropped, [], 'unmuting restarted the clock');
    f.advance(30_000);
    assert.deepEqual(f.dropped, ['silence']);
  });

  // Pause (2026-12-02) holds the silence end the same way.
  test('a paused call is not ended for its silence; resuming restarts the ten minutes', () => {
    const f = fixture();
    f.registry.hold(f.call, true);
    f.advance(30 * MIN);
    assert.deepEqual(f.dropped, []);
    f.registry.hold(f.call, false);
    f.advance(10 * MIN - 30_000);
    assert.deepEqual(f.dropped, [], 'resuming restarted the clock');
    f.advance(30_000);
    assert.deepEqual(f.dropped, ['silence']);
  });

  test('a word, the talker speaking or a result restarts the ten minutes', () => {
    const f = fixture();
    f.advance(9 * MIN);
    f.registry.heard(f.call);
    f.advance(9 * MIN);
    assert.deepEqual(f.dropped, []);
    f.advance(1 * MIN);
    assert.deepEqual(f.dropped, ['silence']);
  });

  test('a pending task holds the call open; once it settles the ten minutes start again', () => {
    const f = fixture();
    const task = { state: 'pending', submittedAt: f.now(), lastPolledAt: f.now() };
    f.call.tasks.set('t1', task);
    // Its status is polled all along (every 2 s on both engines).
    f.advance(25 * MIN, (t) => { task.lastPolledAt = t; });
    assert.deepEqual(f.dropped, [], 'the agent is still working');
    f.call.tasks.get('t1').state = 'done';
    f.registry.heard(f.call);
    f.advance(9 * MIN);
    assert.deepEqual(f.dropped, []);
    f.advance(1 * MIN);
    assert.deepEqual(f.dropped, ['silence']);
  });

  // A minute cap can leave a call less than an hour: it ends then, for its
  // own reason, so the page can say why.
  test('a call the daemon gave less than an hour ends then, with reason time-limit', () => {
    let t = 1_000_000;
    const dropped = [];
    const registry = createCallRegistry({ now: () => t, onDrop: (call, reason) => dropped.push(reason) });
    // The page's heartbeat every 30 s keeps it from ending as idle.
    const live = (id, ms) => { const until = t + ms; while (t < until) { t += 30_000; registry.touch(registry.peek(id)); registry.sweep(); } };
    registry.open(CALL_ID, { silenceEndS: 0, maxDurationS: 600 });
    live(CALL_ID, 9.5 * MIN);
    assert.deepEqual(dropped, []);
    live(CALL_ID, 0.5 * MIN);
    assert.deepEqual(dropped, ['time-limit']);
    assert.equal(registry.ended(CALL_ID).reason, 'time-limit');
    // An hour (or more) is the service's own cap.
    registry.open('ZzCdEfGhIjKlMnOpQrStUv', { silenceEndS: 0, maxDurationS: 7200 });
    live('ZzCdEfGhIjKlMnOpQrStUv', 60 * MIN);
    assert.deepEqual(dropped, ['time-limit', 'max-duration']);
  });

  test('a pending task does not lift the 60-minute cap', () => {
    const f = fixture();
    const task = { state: 'pending', submittedAt: f.now(), lastPolledAt: f.now() };
    f.call.tasks.set('t1', task);
    f.advance(60 * MIN, (t) => { task.lastPolledAt = t; });
    assert.deepEqual(f.dropped, ['max-duration']);
  });

  test('a pending task nobody has polled for a minute no longer holds the call', () => {
    // The page stopped polling (its poll failed and it gave the task up), or
    // the daemon keeps refusing the status: the service's copy would stay
    // pending forever and hold a forgotten call to the 60-minute cap.
    const f = fixture();
    f.call.tasks.set('t1', { state: 'pending', submittedAt: f.now(), lastPolledAt: f.now() });
    f.advance(10 * MIN);
    assert.deepEqual(f.dropped, ['silence']);
  });

  test('someone speaking at the limit holds the end for one grace window, never longer', () => {
    // Words reach the service only when a turn ends (ElevenLabs) or is
    // transcribed (GPT-Live): a sentence in progress at the ten-minute mark
    // must not be cut. Speech-level input in the last 45 s (the page's 30 s
    // heartbeat plus a 15 s sweep) holds the end, at most 45 s past the
    // limit, so noise at speech level cannot keep a call alive.
    const f = fixture();
    f.advance(10 * MIN, () => f.registry.voice(f.call));
    assert.deepEqual(f.dropped, [], 'held at the limit: someone is speaking');
    f.advance(30_000, () => f.registry.voice(f.call));
    assert.deepEqual(f.dropped, [], 'still within the grace window');
    f.advance(30_000, () => f.registry.voice(f.call));
    assert.deepEqual(f.dropped, ['silence'], 'one grace window, no more');
  });

  test('speech-level input older than the grace window does not hold the end', () => {
    const f = fixture();
    f.advance(9 * MIN);
    f.registry.voice(f.call);
    f.advance(MIN);
    assert.deepEqual(f.dropped, ['silence']);
  });

  test('0 turns it off; another value is the chat\'s own', () => {
    const off = fixture({ silenceEndS: 0 });
    off.advance(59 * MIN);
    assert.deepEqual(off.dropped, []);
    const five = fixture({ silenceEndS: 300 });
    five.advance(5 * MIN);
    assert.deepEqual(five.dropped, ['silence']);
    assert.deepEqual(five.registry.ended(CALL_ID), { reason: 'silence', silenceEndS: 300 });
  });

  test('another end is remembered with its own reason', () => {
    const f = fixture();
    f.registry.end(CALL_ID, 'page-end');
    assert.deepEqual(f.registry.ended(CALL_ID), { reason: 'page-end', silenceEndS: 600 });
  });
});
