'use strict';

// Talk-service speaker state machine: caller binding, single-caller demotion
// invariant, persistence rule, ask-once guarantee, explicit and fallback
// naming, mixed-utterance attribution tie-breaking, and diarizer error reset.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createSpeakerTracker, extractIntroducedName } = require('../lib/talk/speakers');

describe('extractIntroducedName', () => {
  test('extracts explicit RU and EN standalone self-introductions', () => {
    assert.equal(extractIntroducedName('Привет, это Дина'), 'Дина');
    assert.equal(extractIntroducedName('Меня зовут Саша.'), 'Саша');
    assert.equal(extractIntroducedName('Я Настя'), 'Настя');
    assert.equal(extractIntroducedName("Hi, I'm Dina"), 'Dina');
    assert.equal(extractIntroducedName('My name is Alex Petrov.'), 'Alex Petrov');
    assert.equal(extractIntroducedName('This is Ivan'), 'Ivan');
  });

  test('rejects normal sentences, negated names, and takes last positive intro', () => {
    assert.equal(extractIntroducedName('Я готов проверить заказы'), null);
    assert.equal(extractIntroducedName('Это срочно нужно сделать'), null);
    assert.equal(extractIntroducedName('Это Дина просила проверить отчёт'), null);
    assert.equal(extractIntroducedName("This is Ivan's order"), null);
    assert.equal(extractIntroducedName("I'm checking the numbers"), null);
    assert.equal(extractIntroducedName('Нет, я не Дина, я Саша'), 'Саша');
    assert.equal(extractIntroducedName('No, not Dina, I am Sasha'), 'Sasha');
  });

  test('accepts bare 1–2 word name reply only when awaitingName is true', () => {
    assert.equal(extractIntroducedName('Дина', { awaitingName: false }), null);
    assert.equal(extractIntroducedName('Дина', { awaitingName: true }), 'Дина');
    assert.equal(extractIntroducedName('Да', { awaitingName: true }), null);
    assert.equal(extractIntroducedName('Привет', { awaitingName: true }), null);
    assert.equal(extractIntroducedName('Yes', { awaitingName: true }), null);
    assert.equal(extractIntroducedName('Ок', { awaitingName: true }), null);
  });
});

describe('createSpeakerTracker', () => {
  test('first speaker defaults to caller; single-speaker call never prompts ask-who', () => {
    let clock = 1000;
    const asked = [];
    const switched = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: (e) => asked.push(e),
      onSpeakerSwitch: (e) => switched.push(e),
    });
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Проверь заказы на сегодня пожалуйста', durationSec: 2.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    assert.equal(tracker.hasMultipleSpeakers(), false);
    assert.deepEqual(asked, []);
    assert.deepEqual(switched, []);
  });

  test('new unknown voice triggers ask-who once on persistence, and taskSpeaker is unknown immediately', () => {
    let clock = 1000;
    const asked = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: (e) => asked.push(e),
    });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    // Short 2-word unknown blip: NOT persistent yet, so no ask-who, but
    // taskSpeaker() is immediately unknown so they cannot confirm actions.
    clock = 3000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс', durationSec: 1.1 }]);
    assert.deepEqual(asked, []);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'unknown' });
    // Second segment within 20 s crosses persistence -> ask-who fires ONCE.
    clock = 6000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Да отправляй', durationSec: 1.0 }]);
    assert.deepEqual(asked, [{ speakerId: 'speaker_1' }]);
    // Third segment does NOT fire ask-who a second time.
    clock = 9000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'А ещё проверь остатки на складе', durationSec: 2.0 }]);
    assert.equal(asked.length, 1);
  });

  test('self-introduction in first utterance names unknown speaker automatically without ask-who', () => {
    let clock = 1000;
    const asked = [];
    const named = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: (e) => asked.push(e),
      onSpeakerNamed: (e) => named.push(e),
    });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    clock = 3000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Дина, проверь заказы за сегодня пожалуйста', durationSec: 3.0 }]);
    assert.deepEqual(asked, []);
    assert.equal(named.length, 1);
    assert.equal(named[0].name, 'Дина');
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'named', name: 'Дина' });
  });

  test('fallback intro never rebinds an already-bound caller on everyday speech', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Это Дина просила узнать, а вообще я Саша', durationSec: 2.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
  });

  test('second voice claiming caller name via intro fallback is marked claimedCaller and never demotes the real caller', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    // Real caller opens the call as speaker_0.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Сколько заказов сегодня?', durationSec: 2.0 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    // Second voice says "Привет, я Иван." -> marked claimedCaller, NEVER promoted to real caller.
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, я Иван.', durationSec: 1.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller', claimed: true });
    // Real caller (speaker_0) was NOT demoted and still has real caller attribution.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Ага, проверь ещё', durationSec: 1.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
  });

  test('nameSpeaker with caller name on an unknown voice marks it claimedCaller without demoting the real caller', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Проверь заказы', durationSec: 1.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'unknown' });
    const res = tracker.nameSpeaker('Ivan');
    assert.equal(res.named, true);
    assert.equal(res.kind, 'claimedCaller');
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller', claimed: true });
    // Real caller stays real caller.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Спасибо', durationSec: 1.0 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
  });

  test('previousName rebinds the named companion instead of active caller', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Саша', durationSec: 1.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'named', name: 'Саша' });
    // Ivan speaks and corrects the companion's name.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Нет, это не Саша, это Дина', durationSec: 2.0 }]);
    const res = tracker.nameSpeaker('Дина', { previousName: 'Саша' });
    assert.equal(res.named, true);
    // Ivan is still caller; speaker_1 is now Дина.
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    assert.equal(tracker.labelFor('speaker_1'), 'Дина');
  });

  test('nameSpeaker before first segment can only confirm the caller, never rebind speaker_0 to another person', () => {
    const tracker = createSpeakerTracker({ callerName: 'Bob' });
    const rejected = tracker.nameSpeaker('Ivan');
    assert.equal(rejected.named, false);
    const confirmed = tracker.nameSpeaker('Bob');
    assert.equal(confirmed.named, true);
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Проверь заказы', durationSec: 1.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    assert.equal(tracker.labelFor('speaker_0'), 'Bob');
  });

  test('caller impersonation blocked: nameSpeaker never rebinds the caller record to another person', () => {
    const tracker = createSpeakerTracker({ callerName: 'Bob', knownSpeakers: ['Bob', 'Ivan', 'Dina'] });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    // Single voice (caller Bob) claims to be Ivan -> rejected, stays caller!
    const res1 = tracker.nameSpeaker('Ivan');
    assert.equal(res1.named, false);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    assert.equal(tracker.labelFor('speaker_0'), 'Bob');

    // Companion joins and is named Dina; then Bob speaks again and claims to be Ivan -> still rejected!
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Саша', durationSec: 1.5 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'named', name: 'Саша' });
    // Correcting the active named companion (non-caller) still works.
    const corrected = tracker.nameSpeaker('Дина');
    assert.equal(corrected.named, true);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'named', name: 'Дина' });

    // Back to Bob (caller): active-speaker fallback must NOT rebind Bob to Ivan.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Теперь я Иван', durationSec: 1.5 }]);
    const res2 = tracker.nameSpeaker('Ivan');
    assert.equal(res2.named, false);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    assert.equal(tracker.labelFor('speaker_0'), 'Bob');
    // Companion record was not overwritten either.
    assert.equal(tracker.labelFor('speaker_1'), 'Дина');
  });

  test('mixed utterance picks dominant speaker by duration; noteDiarizerError reverts to caller', () => {
    const switches = [];
    const tracker = createSpeakerTracker({ callerName: 'Ivan', onSpeakerSwitch: (e) => switches.push(e) });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.5 }]);
    // Dina asks a 3 s question, Ivan interjects a 0.3 s "ага" -> Dina stays active.
    tracker.observeUtterance([
      { speakerId: 'speaker_1', text: 'Проверь продажи за вчера по всем позициям', durationSec: 3.0 },
      { speakerId: 'speaker_0', text: 'Ага', durationSec: 0.3 },
    ]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'named', name: 'Дина' });
    // Diarizer error resets active speaker to caller (degraded: no voice confirmation).
    tracker.noteDiarizerError();
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller', degraded: true });
    // Next clean caller segment clears degraded status.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Я здесь', durationSec: 1.0 }]);
    assert.deepEqual(tracker.taskSpeaker(), { kind: 'caller' });
    // Next clean companion segment switches back cleanly.
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Спасибо', durationSec: 1.0 }]);
    assert.equal(switches.at(-1).name, 'Дина');
  });

  test('extractIntroducedName rejects lowercase ordinary speech, questions, and avoids ReDoS', () => {
    for (const phrase of [
      'Это точно.',
      'Я понял.',
      'Это правда, проверь заказы',
      "It's done.",
      "I'm tired.",
      'This is awesome.',
      'Это Дина?',
      'Is this Dina?',
      'Нет, это не Дина.',
    ]) {
      assert.equal(extractIntroducedName(phrase, { knownSpeakers: ['Ivan', 'Dina'] }), null, phrase);
    }
    // Lowercase known speaker name still resolves cleanly.
    assert.equal(extractIntroducedName('это дина', { knownSpeakers: ['Ivan', 'Dina'] }), 'дина');
    // Repeated filler words without an intro tail must complete immediately (no ReDoS).
    const t0 = Date.now();
    assert.equal(extractIntroducedName(`${'yes '.repeat(28)}123`), null);
    assert.equal(extractIntroducedName(`${'нет '.repeat(28)}123`), null);
    assert.ok(Date.now() - t0 < 100, 'extractIntroducedName must run in linear time');
  });

  test('fallback intro naming does not emit duplicate onSpeakerSwitch in the same utterance', () => {
    const named = [];
    const switches = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      onSpeakerNamed: (e) => named.push(e),
      onSpeakerSwitch: (e) => switches.push(e),
    });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.5 }]);
    assert.equal(named.length, 1);
    assert.equal(switches.length, 0);
  });
});
