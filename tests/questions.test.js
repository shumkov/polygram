'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../lib/questions/questions');

const BASE = 'q:7:tok';

function single() {
  return [{ header: 'Setup', question: 'Which engine?', options: [
    { label: 'Cloud API', description: 'bot/automation' },
    { label: 'Business app' },
  ] }];
}
function multi() {
  return [{ header: 'Features', question: 'Pick any', multiSelect: true, options: [
    { label: 'A' }, { label: 'B' }, { label: 'C' },
  ] }];
}

describe('questions — single-select', () => {
  test('renders body + one button per option + Type-my-own', () => {
    const st = Q.initState(single());
    const r = Q.renderCurrent(st, BASE);
    assert.match(r.text, /Which engine\?/);
    assert.match(r.text, /Cloud API — bot\/automation/);     // description in body
    const kb = r.reply_markup.inline_keyboard;
    assert.equal(kb[0][0].callback_data, 'q:7:tok:0:opt:0');
    assert.equal(kb[1][0].text, 'Business app');
    assert.equal(kb[kb.length - 1][0].callback_data, 'q:7:tok:0:other');
    assert.ok(!r.text.includes('Question 1 of'), 'no progress line for a single question');
  });

  test('tapping an option records it + advances + reports done', () => {
    const st = Q.initState(single());
    const res = Q.applyTap(st, Q.parseAction('opt:0'));
    assert.equal(res.kind, 'advanced');
    assert.equal(res.receipt, 'Cloud API');
    assert.equal(res.done, true);
    assert.deepEqual(Q.assemble(res.state), { answers: [{ header: 'Setup', selected: ['Cloud API'] }] });
  });

  test('single-select has NO submit button', () => {
    const kb = Q.renderCurrent(Q.initState(single()), BASE).reply_markup.inline_keyboard;
    assert.ok(!kb.some(row => row.some(b => /submit/i.test(b.callback_data))));
  });
});

describe('questions — multi-select (checkboxes)', () => {
  test('toggle flips state and re-render shows ☑️ + Submit gating', () => {
    let st = Q.initState(multi());
    // Submit before any pick is gated
    let kb = Q.renderCurrent(st, BASE).reply_markup.inline_keyboard;
    const submitRow = kb.find(row => /submit/i.test(row[0].callback_data));
    assert.match(submitRow[0].text, /pick at least one/i);

    const t = Q.applyTap(st, Q.parseAction('opt:1'));
    assert.equal(t.kind, 'toggled');
    st = t.state;
    kb = Q.renderCurrent(st, BASE).reply_markup.inline_keyboard;
    assert.match(kb[1][0].text, /☑️ B/);                       // B now checked
    assert.equal(kb.find(r => /submit/i.test(r[0].callback_data))[0].text, '✅ Submit');
  });

  test('UNCHECKED options show an empty checkbox ☐ so multi-select reads as toggles', () => {
    // Prod (hire topic, 2026-06-09): an unchecked multi-select button had NO prefix, so it
    // looked identical to a single-select button — the operator couldn't tell it was a
    // tap-to-toggle-then-submit checklist and didn't interact. Unchecked must show ☐.
    const st = Q.initState(multi());
    const view = Q.renderCurrent(st, BASE);
    const kb = view.reply_markup.inline_keyboard;
    assert.match(kb[0][0].text, /^☐ /, 'unchecked option button shows ☐');
    assert.match(kb[1][0].text, /^☐ /);
    assert.match(kb[2][0].text, /^☐ /);
    assert.match(view.text, /☐ A/, 'body list shows ☐ for unchecked too');

    // toggling flips just that one to ☑️; siblings stay ☐
    const st2 = Q.applyTap(st, Q.parseAction('opt:1')).state;
    const kb2 = Q.renderCurrent(st2, BASE).reply_markup.inline_keyboard;
    assert.match(kb2[1][0].text, /^☑️ /, 'checked → ☑️');
    assert.match(kb2[0][0].text, /^☐ /, 'unchecked siblings stay ☐');
  });

  test('submit with zero selected is REJECTED (no ambiguous empty submit)', () => {
    const st = Q.initState(multi());
    const res = Q.applyTap(st, Q.parseAction('submit'));
    assert.equal(res.kind, 'reject');
    assert.match(res.message, /at least one/i);
  });

  test('toggle two, submit → records both labels sorted, advances, done', () => {
    let st = Q.initState(multi());
    st = Q.applyTap(st, Q.parseAction('opt:2')).state;   // C
    st = Q.applyTap(st, Q.parseAction('opt:0')).state;   // A
    const res = Q.applyTap(st, Q.parseAction('submit'));
    assert.equal(res.kind, 'advanced');
    assert.equal(res.done, true);
    assert.deepEqual(Q.assemble(res.state).answers, [{ header: 'Features', selected: ['A', 'C'] }]);
  });

  test('toggle then untoggle clears it', () => {
    let st = Q.initState(multi());
    st = Q.applyTap(st, Q.parseAction('opt:1')).state;
    st = Q.applyTap(st, Q.parseAction('opt:1')).state;   // untoggle
    const res = Q.applyTap(st, Q.parseAction('submit'));
    assert.equal(res.kind, 'reject', 'untoggled back to zero → reject');
  });
});

describe('questions — free-text Other', () => {
  test('tapping Other enters awaiting-other; a typed reply records + advances', () => {
    let st = Q.initState(single());
    const tap = Q.applyTap(st, Q.parseAction('other'));
    assert.equal(tap.kind, 'awaiting-other');
    assert.equal(tap.state.awaitingOther, true);
    const res = Q.applyFreeText(tap.state, 'my own custom answer');
    assert.equal(res.kind, 'advanced');
    assert.equal(res.done, true);
    assert.deepEqual(Q.assemble(res.state).answers, [{ header: 'Setup', selected: [], other: 'my own custom answer' }]);
  });

  test('free text NOT in awaiting-other mode is rejected (no silent swallow)', () => {
    const res = Q.applyFreeText(Q.initState(single()), 'random message');
    assert.equal(res.kind, 'reject');
  });

  test('free text is capped to MAX_OTHER', () => {
    let st = Q.applyTap(Q.initState(single()), Q.parseAction('other')).state;
    const res = Q.applyFreeText(st, 'x'.repeat(5000));
    assert.equal(res.state.answers[0].other.length, Q.MAX_OTHER);
  });

  test('allowOther:false hides the button and rejects the Other tap', () => {
    const st = Q.initState([{ header: 'H', question: 'q', allowOther: false, options: [{ label: 'X' }, { label: 'Y' }] }]);
    const kb = Q.renderCurrent(st, BASE).reply_markup.inline_keyboard;
    assert.ok(!kb.some(r => /other/i.test(r[0].callback_data)));
    assert.equal(Q.applyTap(st, Q.parseAction('other')).kind, 'reject');
  });
});

describe('questions — sequencing (multiple questions)', () => {
  test('two questions answered in order; progress line shown; done only after both', () => {
    const st = Q.initState([
      { header: 'Q1', question: 'pick', options: [{ label: 'a' }, { label: 'b' }] },
      { header: 'Q2', question: 'pick', options: [{ label: 'c' }, { label: 'd' }] },
    ]);
    assert.match(Q.renderCurrent(st, BASE).text, /Question 1 of 2/);
    const r1 = Q.applyTap(st, Q.parseAction('opt:1'));   // b
    assert.equal(r1.done, false, 'not done after Q1');
    assert.match(Q.renderCurrent(r1.state, BASE).text, /Question 2 of 2/);
    const r2 = Q.applyTap(r1.state, Q.parseAction('opt:0'));   // c
    assert.equal(r2.done, true);
    assert.deepEqual(Q.assemble(r2.state).answers, [
      { header: 'Q1', selected: ['b'] },
      { header: 'Q2', selected: ['c'] },
    ]);
  });
});

describe('questions — robustness', () => {
  test('long label is truncated in body + button', () => {
    const st = Q.initState([{ header: 'H', question: 'q', options: [{ label: 'L'.repeat(80) }, { label: 'ok' }] }]);
    const r = Q.renderCurrent(st, BASE);
    assert.ok(r.reply_markup.inline_keyboard[0][0].text.length <= Q.MAX_LABEL);
  });
  test('out-of-range option index rejected', () => {
    assert.equal(Q.applyTap(Q.initState(single()), Q.parseAction('opt:9')).kind, 'reject');
  });
  test('body renders plain text — no markdown emphasis wrapping agent content', () => {
    const st = Q.initState([{ header: 'H*x', question: 'is _this_ ok?', options: [{ label: 'a' }] }]);
    const r = Q.renderCurrent(st, BASE);
    assert.match(r.text, /is _this_ ok\?/, 'agent text passes through verbatim (caller sends with NO parse_mode)');
  });
});

// A review question can offer a frame's earlier versions as «1» … «N» plus
// «🔄 перегенерировать» — up to 8 options. Short labels share rows so the
// keyboard stays a compact block under the photo instead of a tall column.
describe('questions — up to 8 options, short ones packed into rows', () => {
  const versions = (n) => [{ header: '#5', question: 'Which version?', photo: '/tmp/x.jpg', options: [
    ...Array.from({ length: n }, (_, i) => ({ label: String(i + 1) })),
    { label: '🔄 перегенерировать' },
  ] }];
  const rowsOf = (kb) => kb.map((row) => row.map((b) => b.text));

  test('seven versions + regenerate: two rows of numbers, then regenerate, then Type my own', () => {
    const kb = Q.renderCurrent(Q.initState(versions(7)), BASE).reply_markup.inline_keyboard;
    assert.deepEqual(rowsOf(kb), [
      ['1', '2', '3', '4'], ['5', '6', '7'], ['🔄 перегенерировать'], ['✏️ Type my own'],
    ]);
    assert.deepEqual(kb.flat().slice(0, 8).map((b) => b.callback_data),
      Array.from({ length: 8 }, (_, i) => `q:7:tok:0:opt:${i}`), 'every option keeps its own index');
  });

  test('four short options fit one row; long labels keep a row each', () => {
    const kb = Q.renderCurrent(Q.initState(versions(4)), BASE).reply_markup.inline_keyboard;
    assert.deepEqual(rowsOf(kb).slice(0, 2), [['1', '2', '3', '4'], ['🔄 перегенерировать']]);
    const long = Q.renderCurrent(Q.initState(single()), BASE).reply_markup.inline_keyboard;
    assert.deepEqual(rowsOf(long).slice(0, 2), [['Cloud API'], ['Business app']]);
  });

  test('the eighth option is answerable', () => {
    const res = Q.applyTap(Q.initState(versions(7)), Q.parseAction('opt:7'));
    assert.equal(res.kind, 'advanced');
    assert.deepEqual(res.state.answers[0].selected, ['🔄 перегенерировать']);
  });
});

describe('questions — respondent', () => {
  test('a tap records who answered; without one the answer is unchanged', () => {
    const who = { id: 42, first_name: 'Nastya' };
    assert.deepEqual(Q.applyTap(Q.initState(single()), Q.parseAction('opt:0'), who).state.answers,
      [{ header: 'Setup', selected: ['Cloud API'], respondent: who }]);
    assert.deepEqual(Q.applyTap(Q.initState(single()), Q.parseAction('opt:0')).state.answers,
      [{ header: 'Setup', selected: ['Cloud API'] }]);
  });
});

describe('questions — early results', () => {
  test('an early result says why and carries the answers so far', () => {
    const answers = [{ header: '#1', selected: ['ok'] }];
    assert.deepEqual(Q.earlyResult('restart', answers), { cancelled: true, reason: 'restart', answers });
    assert.deepEqual(Q.earlyResult('timeout', answers), { timedout: true, reason: 'timeout', answers });
    assert.deepEqual(Q.earlyResult('cancelled', [], { error: 'x' }), { cancelled: true, reason: 'cancelled', answers: [], error: 'x' });
  });
});

// A card's buttons say which question they belong to. Without that, a tap on
// a card that was just answered (two people tapping at once) lands on the
// next question, which the tapper never saw.
describe('questions — a button names its question', () => {
  test('the callback data carries the question number, well under 64 bytes', () => {
    const qs = [single()[0], { ...multi()[0] }];
    const st = { ...Q.initState(qs), qIndex: 1, answers: [{ header: 'Setup', selected: ['Cloud API'] }] };
    const kb = Q.renderCurrent(st, 'q:123456:AAAAAAAAAAAAAAAAAAAAAA').reply_markup.inline_keyboard;
    const data = kb.flat().map((b) => b.callback_data);
    assert.ok(data.includes('q:123456:AAAAAAAAAAAAAAAAAAAAAA:1:opt:2'));
    assert.ok(data.includes('q:123456:AAAAAAAAAAAAAAAAAAAAAA:1:submit'));
    assert.ok(data.includes('q:123456:AAAAAAAAAAAAAAAAAAAAAA:1:other'));
    assert.ok(data.every((d) => Buffer.byteLength(d) <= 64), data.join(' '));
  });

  test('parseAction reads the question number, and old data without one still parses', () => {
    assert.deepEqual(Q.parseAction('3:opt:1'), { type: 'opt', i: 1, q: 3 });
    assert.deepEqual(Q.parseAction('0:submit'), { type: 'submit', q: 0 });
    assert.deepEqual(Q.parseAction('2:other'), { type: 'other', q: 2 });
    assert.deepEqual(Q.parseAction('opt:1'), { type: 'opt', i: 1 });
    assert.deepEqual(Q.parseAction('submit'), { type: 'submit' });
    assert.deepEqual(Q.parseAction('x:opt:1'), { type: 'unknown' });
  });
});
