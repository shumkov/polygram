'use strict';

// Talk-service speaker label tracker: caller default, persistence rule,
// ask-once guarantee, explicit and fallback naming, mixed-utterance dominant
// speaker selection, and graceful no-label fallback on diarizer errors.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createSpeakerTracker, extractIntroducedName, UNKNOWN_LABEL } = require('../lib/talk/speakers');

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

  test('rejects lowercase ordinary speech, questions, placeholders, and avoids ReDoS', () => {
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
      'Это Гость',
      'This is Unknown Speaker',
    ]) {
      assert.equal(extractIntroducedName(phrase), null, phrase);
    }
    const t0 = Date.now();
    assert.equal(extractIntroducedName(`${'yes '.repeat(28)}123`), null);
    assert.equal(extractIntroducedName(`${'нет '.repeat(28)}123`), null);
    assert.ok(Date.now() - t0 < 100, 'extractIntroducedName must run in linear time');
  });
});

describe('createSpeakerTracker', () => {
  test('first speaker defaults to caller; single-speaker call has no task label and never prompts ask-who', () => {
    let clock = 1000;
    const asked = [];
    const switched = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: (e) => asked.push(e),
      onSpeakerSwitch: (e) => switched.push(e),
    });
    assert.equal(tracker.taskSpeakerLabel(), null);
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Проверь заказы на сегодня пожалуйста', durationSec: 2.5 }]);
    assert.equal(tracker.taskSpeakerLabel(), null);
    assert.equal(tracker.hasMultipleSpeakers(), false);
    assert.deepEqual(asked, []);
    assert.deepEqual(switched, []);
  });

  test('new unknown voice labels tasks immediately and triggers ask-who once on persistence', () => {
    let clock = 1000;
    const asked = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: (e) => asked.push(e),
    });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    clock = 3000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Отправь прайс', durationSec: 2.5 }]);
    assert.deepEqual(asked, []);
    assert.equal(tracker.taskSpeakerLabel(), UNKNOWN_LABEL);
    // A second utterance with real words, 5 s of speech in all, within a
    // minute crosses persistence -> ask-who fires ONCE.
    clock = 6000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Да, отправляй клиенту', durationSec: 2.5 }]);
    assert.deepEqual(asked, [{ speakerId: 'speaker_1', at: 6000 }]);
    // Third segment does NOT fire ask-who a second time.
    clock = 9000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'А ещё проверь остатки на складе', durationSec: 2.0 }]);
    assert.equal(asked.length, 1);
  });

  test('self-introduction in first utterance names unknown speaker automatically without ask-who', () => {
    let clock = 1000;
    const asked = [];
    const named = [];
    const switches = [];
    const tracker = createSpeakerTracker({
      callerName: 'Ivan',
      now: () => clock,
      onNewSpeaker: (e) => asked.push(e),
      onSpeakerNamed: (e) => named.push(e),
      onSpeakerSwitch: (e) => switches.push(e),
    });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    clock = 3000;
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Дина, проверь заказы за сегодня пожалуйста', durationSec: 3.0 }]);
    assert.deepEqual(asked, []);
    assert.equal(named.length, 1);
    assert.equal(named[0].name, 'Дина');
    assert.equal(switches.length, 0, 'fallback naming does not emit duplicate onSpeakerSwitch');
    assert.equal(tracker.taskSpeakerLabel(), 'Дина');
  });

  test('fallback intro never rebinds an already-bound caller on everyday speech', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Это Дина просила узнать, а вообще я Саша', durationSec: 2.5 }]);
    assert.equal(tracker.taskSpeakerLabel(), null);
    assert.equal(tracker.labelFor('speaker_0'), 'Ivan');
  });

  test('second voice split from caller and named with caller name drops redundant task prefix', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Сколько заказов сегодня?', durationSec: 2.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, я Иван.', durationSec: 1.5 }]);
    assert.equal(tracker.labelFor('speaker_1'), 'Ivan');
    assert.equal(tracker.taskSpeakerLabel(), null);
  });

  test('previousName rebinds the named companion instead of active caller', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Саша', durationSec: 1.5 }]);
    assert.equal(tracker.taskSpeakerLabel(), 'Саша');
    // Caller speaks and corrects the companion's name.
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Нет, это не Саша, это Дина', durationSec: 2.0 }]);
    const res = tracker.nameSpeaker('Дина', { previousName: 'Саша' });
    assert.equal(res.named, true);
    assert.equal(tracker.taskSpeakerLabel(), null);
    assert.equal(tracker.labelFor('speaker_1'), 'Дина');
  });

  test('nameSpeaker keeps caller record intact and updates companion records cleanly', () => {
    const tracker = createSpeakerTracker({ callerName: 'Bob' });
    assert.equal(tracker.nameSpeaker('Ivan').named, false);
    assert.equal(tracker.nameSpeaker('Bob').named, true);
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    assert.equal(tracker.nameSpeaker('Ivan').named, false);
    assert.equal(tracker.labelFor('speaker_0'), 'Bob');

    // Companion joins as Саша, then gets corrected to Дина.
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Привет, это Саша', durationSec: 1.5 }]);
    assert.equal(tracker.taskSpeakerLabel(), 'Саша');
    assert.equal(tracker.nameSpeaker('Дина').named, true);
    assert.equal(tracker.taskSpeakerLabel(), 'Дина');
    assert.equal(tracker.labelFor('speaker_1'), 'Дина');
  });

  test('mixed utterance picks dominant speaker; noteDiarizerError falls back cleanly to no label', () => {
    const switches = [];
    const tracker = createSpeakerTracker({ callerName: 'Ivan', onSpeakerSwitch: (e) => switches.push(e) });
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.5 }]);
    // Dina asks a 3 s question, Ivan interjects a 0.3 s "ага" -> Dina stays active.
    tracker.observeUtterance([
      { speakerId: 'speaker_1', text: 'Проверь продажи за вчера по всем позициям', durationSec: 3.0 },
      { speakerId: 'speaker_0', text: 'Ага', durationSec: 0.3 },
    ]);
    assert.equal(tracker.taskSpeakerLabel(), 'Дина');
    // Diarizer error clears active label gracefully (no label, call unaffected).
    tracker.noteDiarizerError();
    assert.equal(tracker.taskSpeakerLabel(), null);
    assert.equal(tracker.activeSpeakerId(), null);
    // Next clean companion segment switches back cleanly.
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Спасибо', durationSec: 1.0 }]);
    assert.equal(tracker.taskSpeakerLabel(), 'Дина');
    assert.equal(switches.at(-1).name, 'Дина');
  });
});
