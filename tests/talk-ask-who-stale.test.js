'use strict';

// Ivan on 0.73.1 (/talk): the voice sometimes asked «О, а кто это?» when
// nobody new had spoken, typically while a task was running. Two days of
// logs: 5 "speaker prompt sent", one with waited_ms=144976 (held ~2.5 min
// and said out of context), one OPENAI_DIARIZE_TIMEOUT. The ask-who must be
// fresh (within a few seconds of the new voice), never triggered by the
// bot's own voice coming back through the microphone, and only for a voice
// that really kept talking.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createSpeakerTracker, ASK_WHO_MAX_AGE_MS } = require('../lib/talk/speakers');
const { createLiveCall } = require('../lib/talk/openai-call');
const { createOpenAIDiarizer } = require('../lib/talk/diarize-openai');

function tracker(opts = {}) {
  let clock = 100_000;
  const asked = [];
  const t = createSpeakerTracker({ callerName: 'Ivan', now: () => clock, onNewSpeaker: (e) => asked.push(e), ...opts });
  t.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет, слушай', durationSec: 1.5 }]);
  return { t, asked, advance: (ms) => { clock += ms; }, now: () => clock };
}

describe('a new voice is asked about only when it really kept talking', () => {
  test('one long utterance never triggers the ask-who, however many words it has', () => {
    const f = tracker();
    f.advance(2_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Сколько заказов пришло сегодня в магазин за утро и сколько вчера?', durationSec: 6.0 }]);
    assert.deepEqual(f.asked, []);
  });

  test('two utterances with real words but under 5 s of speech in total: no ask-who; the third that makes 5 s: one', () => {
    const f = tracker();
    f.advance(2_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс', durationSec: 1.5 }]);
    f.advance(3_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Да, отправляй сейчас', durationSec: 2.0 }]);
    assert.deepEqual(f.asked, [], '3.5 s of speech is not enough');
    f.advance(3_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'И остатки тоже проверь', durationSec: 2.0 }]);
    assert.equal(f.asked.length, 1);
    assert.equal(f.asked[0].speakerId, 'speaker_1');
    f.advance(3_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Ещё одно важное дело', durationSec: 3.0 }]);
    assert.equal(f.asked.length, 1, 'once per voice');
  });

  test('fillers and one-word noise are not real words: they never add up to an ask-who', () => {
    const f = tracker();
    for (const text of ['Ага.', 'Угу', 'Да.', 'Mm.', '...']) {
      f.advance(2_000);
      f.t.observeUtterance([{ speakerId: 'speaker_1', text, durationSec: 3.0 }]);
    }
    assert.deepEqual(f.asked, []);
  });

  test('speech spread over more than a minute does not add up', () => {
    const f = tracker();
    f.advance(2_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс клиенту сегодня', durationSec: 3.0 }]);
    f.advance(61_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'И остатки тоже проверь', durationSec: 3.0 }]);
    assert.deepEqual(f.asked, []);
  });

  test('utterances that overlap the bot\'s own playback are likely echo: they never count toward a new voice', () => {
    const f = tracker();
    for (let i = 0; i < 4; i += 1) {
      f.advance(3_000);
      f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Я нашёл пять заказов за сегодня', durationSec: 3.0 }], { echo: true });
    }
    assert.deepEqual(f.asked, []);
    assert.equal(f.t.stats().echoSuppressed, 4);
    // Known voices are not gated: the caller right after the bot is the caller.
    f.t.observeUtterance([{ speakerId: 'speaker_0', text: 'Да, верно', durationSec: 1.0 }], { echo: true });
    assert.equal(f.t.activeSpeakerId(), 'speaker_0');
  });

  test('the ask-who carries when the new voice was heard', () => {
    const f = tracker();
    f.advance(2_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс клиенту', durationSec: 3.0 }], { at: 101_500 });
    f.advance(3_000);
    f.t.observeUtterance([{ speakerId: 'speaker_1', text: 'И остатки тоже проверь', durationSec: 3.0 }], { at: 104_400 });
    assert.deepEqual(f.asked, [{ speakerId: 'speaker_1', at: 104_400 }]);
  });
});

describe('the ask-who goes out fresh or not at all', () => {
  function liveCall() {
    let clock = 10_000;
    const timers = new Map();
    let seq = 0;
    const sent = [];
    const logs = [];
    let controller;
    const speakers = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: ({ speakerId, at }) => controller.notifyNewSpeaker(speakerId, { at }),
    });
    controller = createLiveCall({
      call: { callId: 'c1', callerName: 'Ivan', turns: [] },
      sideband: { send: (e) => { sent.push(e); return true; }, isOpen: () => true },
      tasks: { submit: async () => ({ taskId: 't1' }), refresh: async () => ({ state: 'pending' }) },
      speakers,
      now: () => clock,
      setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: clock + ms }); return id; },
      clearTimer: (id) => timers.delete(id),
      logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    const advance = (ms) => {
      const end = clock + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock = Math.max(clock, due[1].at);
        due[1].fn();
      }
      clock = end;
    };
    const asks = () => sent.filter((e) => e.type === 'session.commentary.append');
    return { controller, speakers, sent, logs, advance, asks, now: () => clock };
  }

  test('prod trace waited_ms=144976: a prompt held while the session was paused is dropped, never said 2.5 min later', () => {
    const f = liveCall();
    f.controller.handleEvent({ type: 'session.paused' });
    f.controller.notifyNewSpeaker('speaker_1', { at: f.now() });
    f.advance(144_976);
    f.controller.handleEvent({ type: 'session.resumed' });
    f.advance(2_000);
    assert.deepEqual(f.asks(), []);
    assert.ok(f.logs.some((m) => /speaker prompt dropped .*stale/.test(m)), f.logs.join('\n'));
    assert.equal(f.speakers.stats().promptsStale, 1);
  });

  test('a prompt that finds no pause within the window (a result or a "still on it" line playing) is dropped', () => {
    const f = liveCall();
    f.controller.notifyNewSpeaker('speaker_1', { at: f.now() });
    // The talker keeps speaking for 8 s: no pause.
    for (let i = 0; i < 32; i += 1) {
      f.controller.handleEvent({ type: 'session.output_transcript.delta', delta: 'слово ' });
      f.advance(250);
    }
    f.advance(2_000);
    assert.deepEqual(f.asks(), []);
  });

  test('the window counts from when the voice was heard, not from when the diarizer answered', () => {
    const f = liveCall();
    f.controller.notifyNewSpeaker('speaker_1', { at: f.now() - ASK_WHO_MAX_AGE_MS - 1 });
    f.advance(1_000);
    assert.deepEqual(f.asks(), []);
  });

  test('a fresh prompt at a pause is sent and counted', () => {
    const f = liveCall();
    f.speakers.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет, слушай', durationSec: 1.5 }], { at: f.now() });
    f.speakers.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс клиенту', durationSec: 3.0 }], { at: f.now() });
    f.advance(2_000);
    f.speakers.observeUtterance([{ speakerId: 'speaker_1', text: 'И остатки тоже проверь', durationSec: 3.0 }], { at: f.now() });
    f.advance(1_000);
    assert.equal(f.asks().length, 1);
    assert.equal(f.speakers.stats().promptsSent, 1);
  });

  test('ElevenLabs: an ask-who note not delivered within the window is never delivered later', () => {
    let clock = 100_000;
    const t = createSpeakerTracker({ callerName: 'Ivan', now: () => clock });
    t.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет, слушай', durationSec: 1.5 }]);
    t.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс клиенту', durationSec: 3.0 }]);
    clock += 2_000;
    t.observeUtterance([{ speakerId: 'speaker_1', text: 'И остатки тоже проверь', durationSec: 3.0 }]);
    assert.equal(t.pendingAskWho(), 'speaker_1');
    clock += ASK_WHO_MAX_AGE_MS + 1;
    assert.equal(t.pendingAskWho(), null);
    assert.equal(t.stats().promptsStale, 1);
  });
});

describe('the diarizer marks utterances that start right after the bot spoke as likely echo', () => {
  function voiced(ms, rate = 24_000) {
    const buf = Buffer.alloc(Math.floor((rate * ms) / 1000) * 2);
    for (let i = 0; i < buf.length / 2; i += 1) buf.writeInt16LE(Math.round(Math.sin(i * 0.15) * 4000), i * 2);
    return buf;
  }
  const silent = (ms, rate = 24_000) => Buffer.alloc(Math.floor((rate * ms) / 1000) * 2);

  test('within the echo tail after the talker: echo; well after it: not echo; both carry when they were heard', async () => {
    let clock = 50_000;
    const seen = [];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs, meta) => seen.push(meta),
      fetchImpl: async () => new Response(JSON.stringify({ segments: [{ speaker: 'A', text: 'Пять заказов за сегодня', start: 0, end: 2 }] }), { status: 200 }),
      logger: { log() {}, error() {} },
    });
    // The bot's reply on the speakers: frames marked talkerSpeaking.
    diarizer.feed(voiced(500), { rate: 24_000, talkerSpeaking: true, at: clock });
    clock += 500;
    // Its tail comes back through the microphone right after.
    diarizer.feed(voiced(2_000), { rate: 24_000, at: clock });
    clock += 2_000;
    diarizer.feed(silent(700), { rate: 24_000, at: clock });
    clock += 700;
    await diarizer.settle(3_000);
    // Much later, someone speaks.
    clock += 10_000;
    const startAt = clock;
    diarizer.feed(voiced(2_000), { rate: 24_000, at: clock });
    clock += 2_000;
    diarizer.feed(silent(700), { rate: 24_000, at: clock });
    clock += 700;
    await diarizer.settle(3_000);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].echo, true);
    assert.equal(seen[1].echo, false);
    assert.equal(seen[1].startAt, startAt);
    assert.ok(seen[1].endAt >= startAt + 2_000, JSON.stringify(seen[1]));
  });
});
