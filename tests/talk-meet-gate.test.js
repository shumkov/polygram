'use strict';

// The bot page's voice gate. GPT-Live talks whenever it likes; the meeting
// hears it only through this gate. `arm` opens it at the next onset of the
// model's speech, so a reply is heard from its first word, never from the
// middle; arming while the model is already talking (unheard) reports busy
// so the service can ask for the answer from the start. `close` and a lost
// connection to the service shut it at once.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createMeetGate, SPEECH_LEVEL } = require('../voice-call/web/meet-gate');

function gate() {
  let t = 0;
  const opens = [];
  const reports = [];
  const g = createMeetGate({ now: () => t, setOpen: (on) => opens.push(on), report: (e) => reports.push(e) });
  const loud = SPEECH_LEVEL * 3;
  // Feeds output levels every 50 ms for `ms`.
  const feed = (level, ms) => { for (let i = 0; i < ms; i += 50) { t += 50; g.level(level); } };
  return { g, opens, reports, feed, loud };
}

describe('meet gate', () => {
  test('closed by default: the model talking is never heard', () => {
    const { g, opens, feed, loud } = gate();
    feed(loud, 2000);
    assert.deepEqual(opens, []);
    assert.equal(g.state(), 'closed');
  });

  test('armed in silence, it opens on the first word and reports audible speech', () => {
    const { g, opens, reports, feed, loud } = gate();
    feed(0, 500);
    g.command('arm');
    assert.equal(g.state(), 'armed');
    assert.deepEqual(opens, []);
    feed(0, 200);
    feed(loud, 100);
    assert.deepEqual(opens, [true]);
    assert.deepEqual(reports.map((r) => r.type), ['open', 'audible']);
    assert.equal(reports[1].on, true);
    feed(0, 500);
    assert.deepEqual(reports.at(-1), { type: 'audible', on: false });
    assert.equal(g.state(), 'open', 'stays open within the window; the service closes it');
  });

  test('armed while the model is mid-reply: busy, and it opens only on the next onset after a gap', () => {
    const { g, opens, reports, feed, loud } = gate();
    feed(loud, 400);
    g.command('arm');
    assert.deepEqual(reports, [{ type: 'busy' }]);
    feed(loud, 1000);
    assert.deepEqual(opens, [], 'the middle of an unheard reply stays unheard');
    feed(0, 400);
    feed(loud, 100);
    assert.deepEqual(opens, [true]);
  });

  test('a pause shorter than the onset gap is not a new reply', () => {
    const { g, opens, feed, loud } = gate();
    feed(loud, 400);
    g.command('arm');
    feed(0, 150);
    feed(loud, 100);
    assert.deepEqual(opens, []);
  });

  test('open opens at once; close and a failure shut it at once', () => {
    const { g, opens, reports, feed, loud } = gate();
    g.command('open');
    assert.deepEqual(opens, [true]);
    feed(loud, 100);
    g.command('close');
    assert.deepEqual(opens, [true, false]);
    assert.deepEqual(reports.at(-1), { type: 'audible', on: false });
    g.command('open');
    g.fail();
    assert.equal(g.state(), 'closed');
    assert.equal(opens.at(-1), false);
  });

  test('unknown commands are ignored', () => {
    const { g, opens } = gate();
    g.command('explode');
    g.command(undefined);
    assert.deepEqual(opens, []);
    assert.equal(g.state(), 'closed');
  });
});

describe('the bot tile', () => {
  const { statusText } = require('../voice-call/web/meet-stage');
  test('the status line: speaking first, then a task, then thinking, else listening', () => {
    assert.equal(statusText({ audible: true, working: true, thinking: true }), 'Speaking');
    assert.equal(statusText({ audible: false, working: true, thinking: true }), 'Working on a task');
    assert.equal(statusText({ audible: false, working: false, thinking: true }), 'Thinking…');
    assert.equal(statusText({ audible: false, working: false, thinking: false }), 'Listening');
  });

  test('the gate says when the meeting hears the bot', () => {
    const { g, feed, loud } = gate();
    assert.equal(g.audible(), false);
    g.command('open');
    feed(loud, 100);
    assert.equal(g.audible(), true);
    g.command('close');
    assert.equal(g.audible(), false);
  });
});
