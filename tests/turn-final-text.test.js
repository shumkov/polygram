'use strict';

// What a finished turn said is read in two places: voice-note replies speak
// it, and a voice call's task reads it to the caller. Both must credit a
// reply to the turn that wrote it. Several turns of one session can be live
// at once (a person typing while a job turn runs), so a reply is matched by
// the turn id it names; only an index that holds every turn of its chats may
// give a reply without one to the session's only live turn.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createTurnIndex, jobFinalText } = require('../lib/turn-final-text');

describe('turn index', () => {
  test('a reply goes to the live turn its id names, in its own session only', () => {
    const index = createTurnIndex();
    const a = index.add({ sessionKey: 's1' });
    const b = index.add({ sessionKey: 's1' });
    index.bind(a, 'turn-a');
    index.bind(b, 'turn-b');
    assert.equal(index.find('s1', 'turn-a'), a);
    assert.equal(index.find('s1', 'turn-b'), b);
    assert.equal(index.find('s2', 'turn-a'), null);
    assert.equal(index.find('s1', 'turn-c'), null);
    index.remove(a);
    assert.equal(index.find('s1', 'turn-a'), null, 'a late reply after the turn ended goes nowhere');
    assert.deepEqual(index.entries('s1'), [b]);
  });

  test('without a turn id: the only live turn when allowed, never a guess otherwise', () => {
    const job = createTurnIndex();
    const only = job.add({ sessionKey: 's1' });
    assert.equal(job.find('s1', null), null, 'a job index holds job turns only; a person\'s turn may run beside it');
    const all = createTurnIndex({ soleTurnFallback: true });
    const one = all.add({ sessionKey: 's1' });
    assert.equal(all.find('s1', null), one);
    all.add({ sessionKey: 's1' });
    assert.equal(all.find('s1', null), null, 'two live turns: no guess');
    assert.ok(only);
  });

  test('rebinding moves the entry to its new id; a removed entry cannot be bound again', () => {
    const index = createTurnIndex();
    const e = index.add({ sessionKey: 's1' });
    index.bind(e, 'old');
    index.bind(e, 'new');
    assert.equal(index.find('s1', 'old'), null);
    assert.equal(index.find('s1', 'new'), e);
    index.remove(e);
    index.bind(e, 'again');
    assert.equal(index.find('s1', 'again'), null);
    assert.equal(index.count('s1'), 0);
  });
});

describe('a job turn\'s final text', () => {
  const text = (result, replies) => jobFinalText(result, replies).text;

  test('Codex: the report after the NO_REPLY rule', () => {
    assert.equal(text({ backend: 'codex', text: 'Twelve orders.' }), 'Twelve orders.');
    assert.equal(text({ backend: 'codex', text: 'NO_REPLY' }), '');
    assert.equal(text({ backend: 'codex', text: 'Twelve orders.\n\nNO_REPLY' }), 'Twelve orders.');
    assert.equal(text({ backend: 'codex', text: 'x', silent: 'no-reply' }), '');
  });

  test('Codex: [redact:…] tags are stripped and their secrets returned, as for any reply', () => {
    assert.deepEqual(jobFinalText({ backend: 'codex', text: 'Code [redact:4471-otter] set.' }), { text: 'Code  set.', redactions: ['4471-otter'] });
  });

  test('Claude CLI: only the final replies captured under the turn id; never the turn result\'s own text', () => {
    // The result text joins interim status replies and keeps raw markup.
    const result = { backend: 'cli', text: 'Checking… [redact:secret] recap', channelsAcknowledged: true };
    assert.equal(text(result, ['Twelve orders.', '  ', 'Two unpaid.']), 'Twelve orders.\n\nTwo unpaid.');
    assert.equal(text(result, []), '');
    assert.equal(text(null, ['x']), '');
  });
});
