'use strict';

// OpenAI GPT-Live speaker separation: reflected input audio feeds the
// diarizer, new persistent voices queue a one-shot ask-who commentary at a
// quiet pause (without corrupting result turns, and purged if named before
// delivery), known switches send session.thinking.append, name_speaker waits
// for diarizer settlement and does not consume delegation task quota, and
// transcripts + task results attribute speakers accurately.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const live = require('../lib/talk/openai-live');
const { createLiveCall } = require('../lib/talk/openai-call');
const { createSpeakerTracker } = require('../lib/talk/speakers');
const { renderTranscript } = require('../lib/talk/finalize');

const PROMPTS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'voice-call', 'openai-live.json'), 'utf8'));

function fakeTimers(initialNow = 10_000) {
  let clock = initialNow;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    advance(ms) {
      clock += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= clock).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, t] = due[0];
        timers.delete(id);
        t.fn();
      }
    },
  };
}

describe('GPT-Live session config for speakers', () => {
  test('includes name_speaker alongside ask_agent and adds knownSpeakers to instructions', () => {
    const session = live.buildSessionConfig({
      prompts: PROMPTS,
      call: {
        callerName: 'Dina',
        chatLabel: 'UMI · instagram',
        knownSpeakers: ['Ivan', 'Dina'],
        place: { kind: 'topic', label: 'UMI · instagram', role: { name: 'instagram', about: 'Instagram organic' } },
      },
      settings: { voice: 'marin', idleTimeoutS: 60 },
      now: Date.UTC(2026, 11, 1, 12, 0, 0),
    });
    assert.deepEqual(session.delegation.responses.tools.map((t) => t.name), ['ask_agent', 'name_speaker']);
    assert.equal(session.delegation.responses.tools[1].strict, true);
    assert.equal(session.delegation.responses.tools[1].parameters.additionalProperties, false);
    assert.match(session.instructions, /People who may share this call: Ivan, Dina/);
    assert.match(session.instructions, /who is speaking|who's speaking/i);
    assert.doesNotMatch(JSON.stringify(session.delegation.responses.tools), /Ivan|Иван/);
  });
});

describe('GPT-Live call controller with speakers and diarizer', () => {
  test('feeds reflected input_audio to diarizer with talkerSpeaking echo tail', () => {
    const t = fakeTimers(10_000);
    const fed = [];
    const call = { callId: 'call1', callerName: 'Ivan', turns: [] };
    const sent = [];
    const controller = createLiveCall({
      call,
      sideband: { send: (e) => { sent.push(e); return true; }, isOpen: () => true },
      tasks: { submit: async () => ({ taskId: 't1' }), refresh: async () => ({ state: 'pending' }) },
      diarizer: { feed: (pcm, meta) => fed.push({ bytes: pcm.length, ...meta }), commit: () => {}, settle: async () => {}, close: () => {} },
      now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, logger: { log() {}, error() {} },
    });

    const pcm = Buffer.alloc(9600, 1);
    controller.handleEvent({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
    assert.equal(fed.length, 1);
    assert.equal(fed[0].bytes, 9600);
    assert.equal(fed[0].rate, 24_000);
    assert.equal(fed[0].talkerSpeaking, false);

    // Output transcript marks talker speaking for 600 ms echo tail.
    controller.handleEvent({ type: 'session.output_transcript.delta', delta: 'Привет' });
    t.advance(200);
    controller.handleEvent({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
    assert.equal(fed[1].talkerSpeaking, true);

    t.advance(500); // 700 ms since last output
    controller.handleEvent({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
    assert.equal(fed[2].talkerSpeaking, false);
  });

  test('new persistent voice queues ask-who commentary at quiet pause; ack does not add result turn; named before delivery purges prompt', () => {
    const t = fakeTimers(10_000);
    const sent = [];
    const call = { callId: 'call1', callerName: 'Ivan', turns: [] };
    let controller;
    const speakers = createSpeakerTracker({
      callerName: 'Ivan',
      now: t.now,
      onNewSpeaker: ({ speakerId }) => controller.notifyNewSpeaker(speakerId),
      onSpeakerSwitch: (info) => controller.notifySpeakerSwitch(info),
      onSpeakerNamed: (info) => controller.notifySpeakerNamed(info),
    });
    controller = createLiveCall({
      call,
      sideband: { send: (e) => { sent.push(e); return true; }, isOpen: () => true },
      tasks: { submit: async () => ({ taskId: 't1' }), refresh: async () => ({ state: 'pending' }) },
      speakers,
      now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, logger: { log() {}, error() {} },
    });

    speakers.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    // New voice crosses persistence -> queues ask-who commentary.
    speakers.observeUtterance([{ speakerId: 'speaker_1', text: 'Сколько заказов пришло сегодня в магазин за утро?', durationSec: 2.5 }]);
    t.advance(1000);
    const commentary = sent.find((e) => e.type === 'session.commentary.append');
    assert.ok(commentary, 'ask-who commentary sent at quiet pause');
    assert.equal(commentary.delegation_id, null);
    assert.match(commentary.content, /new unnamed voice|ask.*who/i);
    // Acknowledge it: must NOT push a { kind: 'result' } turn into call.turns.
    controller.handleEvent({ type: 'session.commentary.appended', client_event_id: commentary.event_id });
    assert.equal(call.turns.filter((turn) => turn.kind === 'result').length, 0);

    // Third speaker arrives while user is still speaking (not quiet yet), then gets named before quiet -> prompt purged!
    controller.handleEvent({ type: 'session.input_transcript.delta', delta: 'говорит' });
    speakers.observeUtterance([{ speakerId: 'speaker_2', text: 'А ещё проверь пожалуйста остатки на складе сейчас', durationSec: 2.5 }]);
    speakers.nameSpeaker('Саша', { targetId: 'speaker_2', source: 'fallback' });
    const thinking = sent.find((e) => e.type === 'session.thinking.append' && e.content.includes('Саша'));
    assert.ok(thinking, 'fallback naming sends silent session.thinking.append');
    const beforeCount = sent.filter((e) => e.type === 'session.commentary.append').length;
    t.advance(2000);
    assert.equal(sent.filter((e) => e.type === 'session.commentary.append').length, beforeCount, 'purged prompt is never sent');
  });

  test('name_speaker settles diarizer before naming, does not consume delegation task slot, and caps loops', async () => {
    const t = fakeTimers(10_000);
    const sent = [];
    const submitted = [];
    let settleResolve;
    let committed = 0;
    const call = { callId: 'call1', callerName: 'Ivan', turns: [] };
    const speakers = createSpeakerTracker({ callerName: 'Ivan', now: t.now });
    speakers.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);

    const diarizer = {
      feed: () => {},
      commit: () => { committed += 1; },
      settle: () => new Promise((resolve) => { settleResolve = resolve; }),
      close: () => {},
    };

    let taskResult = { state: 'pending' };
    const controller = createLiveCall({
      call,
      sideband: { send: (e) => { sent.push(e); return true; }, isOpen: () => true },
      tasks: {
        submit: async (task, opts) => {
          submitted.push({ task, opts, speaker: speakers.taskSpeaker() });
          return { taskId: 't1', speakerName: speakers.taskSpeaker().name || call.callerName };
        },
        refresh: async () => taskResult,
      },
      speakers,
      diarizer,
      now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, logger: { log() {}, error() {} },
    });

    // Backend calls name_speaker("Дина") while diarizer is STILL in flight for speaker_1!
    controller.handleEvent({
      type: 'response.event',
      delegation_id: 'del_1',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'fc_name_1', name: 'name_speaker', arguments: JSON.stringify({ name: 'Дина', previous_name: null }) },
      },
    });
    assert.equal(committed, 1);
    // Diarizer finishes and reports speaker_1 BEFORE name_speaker applies!
    speakers.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Дина, проверь заказы', durationSec: 2.0 }]);
    settleResolve();
    await new Promise((r) => setImmediate(r));

    // speaker_0 MUST still be Ivan (caller); speaker_1 is Дина!
    assert.equal(speakers.labelFor('speaker_0'), 'Ivan');
    assert.equal(speakers.labelFor('speaker_1'), 'Дина');
    assert.ok(sent.some((e) => e.type === 'response.item.create' && e.item.call_id === 'fc_name_1' && e.item.output.includes('"named"')));

    // Now ask_agent in the SAME delegation succeeds (name_speaker did not consume delegationTasks!).
    controller.handleEvent({
      type: 'response.event',
      delegation_id: 'del_1',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'fc_ask_1', name: 'ask_agent', arguments: JSON.stringify({ task: 'Проверь заказы', confirmed_by_voice: false }) },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].speaker, { kind: 'named', name: 'Дина' });

    // Task completes: commentary addresses Дина, not Ivan!
    taskResult = { state: 'done', result: 'Пять заказов.' };
    t.advance(3000);
    await new Promise((r) => setImmediate(r));
    t.advance(1000);
    const resultCommentary = sent.find((e) => e.type === 'session.commentary.append' && e.content.includes('Пять заказов'));
    assert.ok(resultCommentary);
    assert.match(resultCommentary.content, /Дина/);

    // Loop guard: 3rd name_speaker in same delegation is refused.
    for (const [id, name] of [['fc_name_2', 'Дина'], ['fc_name_3', 'Саша']]) {
      diarizer.settle = async () => {};
      controller.handleEvent({
        type: 'response.event',
        delegation_id: 'del_1',
        event: {
          type: 'response.output_item.done',
          item: { type: 'function_call', call_id: id, name: 'name_speaker', arguments: JSON.stringify({ name, previous_name: null }) },
        },
      });
      await new Promise((r) => setImmediate(r));
    }
    const refused = sent.find((e) => e.type === 'response.item.create' && e.item.call_id === 'fc_name_3');
    assert.ok(refused && refused.item.output.includes('limit'));
  });

  test('transcript splits caller turns on speaker change and renders per-speaker labels', () => {
    const t = fakeTimers(10_000);
    const call = { callId: 'call1', callerName: 'Ivan', turns: [] };
    const speakers = createSpeakerTracker({ callerName: 'Ivan', now: t.now });
    const controller = createLiveCall({
      call,
      sideband: { send: () => true, isOpen: () => true },
      tasks: { submit: async () => ({ taskId: 't1' }), refresh: async () => ({ state: 'pending' }) },
      speakers,
      now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer, logger: { log() {}, error() {} },
    });

    speakers.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    controller.handleEvent({ type: 'session.input_transcript.delta', delta: 'Привет', start_ms: 100, end_ms: 500 });
    speakers.observeUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.5 }]);
    // Even within TURN_GAP_MS (1500 ms), speaker change must start a new turn!
    controller.handleEvent({ type: 'session.input_transcript.delta', delta: 'Это Дина', start_ms: 900, end_ms: 1400 });
    controller.handleEvent({ type: 'session.output_transcript.delta', delta: 'Привет, Дина!', start_ms: 1500, end_ms: 2000 });

    const transcript = renderTranscript(call);
    assert.equal(transcript, 'Ivan: Привет\nДина: Это Дина\nShumabit: Привет, Дина!');
  });
});
