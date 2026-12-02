'use strict';

// The GPT-Live call controller in a meeting. What must hold: chatter is
// never turned into a task (ask_agent outside the addressed window starts
// nothing and leaves no "nothing was started" notice); a result waits for a
// 1.5 s pause because several people talk; outside the window a result goes
// to the Meet chat and the silent reference only, never spoken; the bot's
// replies that nobody heard stay out of the transcript; what the model hears
// reaches the meeting brain.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createLiveCall, MEET_QUIET_MS } = require('../lib/talk/openai-call');

function setup({ allow = true, speak = true, confirmable = false, mode = 'chat' } = {}) {
  let t = 1_000_000;
  const timers = [];
  const sent = [];
  const posted = [];
  const brainCalls = [];
  const submitted = [];
  const options = [];
  const states = new Map();
  let heard = false;
  const call = { callId: 'AbCdEfGhIjKlMnOpQrStUv', callerName: 'Ivan', turns: [] };
  const brain = {
    inputDelta: (text) => brainCalls.push(['input', text]),
    outputActivity: () => brainCalls.push(['output']),
    delegationStarted: () => brainCalls.push(['delegation']),
    allowDelegation: () => allow,
    speakResults: () => speak,
    mode: () => mode,
  };
  const live = createLiveCall({
    call,
    sideband: { isOpen: () => true, send: (e) => { sent.push(e); return true; } },
    tasks: {
      submit: async (task, opts) => { submitted.push(task); options.push(opts); states.set('t1', { state: 'pending' }); return { taskId: 't1' }; },
      refresh: async (id) => states.get(id),
    },
    meeting: { brain, onResult: (item) => posted.push(item), heard: () => heard, confirmable: () => confirmable },
    now: () => t,
    setTimer: (fn, ms) => { const x = { fn, at: t + ms, cleared: false, unref() {} }; timers.push(x); return x; },
    clearTimer: (x) => { if (x) x.cleared = true; },
    logger: { log() {}, error() {} },
  });
  let eid = 0;
  const emit = (event) => live.handleEvent({ event_id: `e${(eid += 1)}`, ...event });
  async function advance(ms) {
    const until = t + ms;
    for (;;) {
      const due = timers.filter((x) => !x.cleared && x.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cleared = true;
      t = Math.max(t, due.at);
      due.fn();
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    }
    t = until;
  }
  const askAgent = (task, delegationId = 'd1', extra = {}) => emit({
    type: 'response.event', delegation_id: delegationId,
    event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `c_${delegationId}`, name: 'ask_agent', arguments: JSON.stringify({ task, ...extra }) } },
  });
  const endDelegation = (delegationId = 'd1') => emit({ type: 'response.event', delegation_id: delegationId, event: { type: 'response.done' } });
  return { live, call, emit, sent, posted, brainCalls, submitted, options, states, askAgent, endDelegation, advance, setHeard: (v) => { heard = v; } };
}

const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
const outputs = (sent) => sent.filter((e) => e.type === 'response.item.create').map((e) => JSON.parse(e.item.output));

describe('a GPT-Live call in a meeting', () => {
  test('ask_agent outside the addressed window starts nothing and leaves no notice', async () => {
    const s = setup({ allow: false });
    s.emit({ type: 'session.delegation.created', delegation: { id: 'd1' } });
    s.askAgent('check the stock');
    await flush();
    s.endDelegation();
    await s.advance(5000);
    assert.deepEqual(s.submitted, []);
    assert.equal(outputs(s.sent)[0].reason, 'not-addressed');
    assert.ok(!s.sent.some((e) => e.type === 'session.commentary.append'), 'no "nothing was started" notice: nobody asked');
    assert.ok(s.brainCalls.some(([k]) => k === 'delegation'));
  });

  test('inside the window a task is handed over as in a call', async () => {
    const s = setup({ allow: true });
    s.askAgent('check the stock');
    await flush();
    assert.deepEqual(s.submitted, ['check the stock']);
    assert.equal(outputs(s.sent)[0].status, 'started');
  });

  test('a result waits for 1.5 s of quiet, then is spoken with its reference and posted to the chat', async () => {
    const s = setup({ allow: true, speak: true });
    s.askAgent('check the stock');
    await flush();
    s.states.set('t1', { state: 'done', result: 'Stock: 12 dresses left.' });
    s.emit({ type: 'session.input_transcript.delta', delta: 'and the shoot' });
    await s.advance(1000);
    assert.ok(!s.sent.some((e) => e.type === 'session.commentary.append'), 'a call\'s 600 ms is too short in a meeting');
    await s.advance(MEET_QUIET_MS + 2500);
    assert.ok(s.sent.some((e) => e.type === 'session.commentary.append'));
    assert.ok(s.sent.some((e) => e.type === 'session.thinking.append'));
    assert.equal(s.posted.length, 1);
    assert.equal(s.posted[0].result, 'Stock: 12 dresses left.');
  });

  test('outside the window a result goes to the chat and the silent reference only', async () => {
    const s = setup({ allow: true, speak: false });
    s.askAgent('check the stock');
    await flush();
    s.states.set('t1', { state: 'done', result: 'Stock: 12 dresses left.' });
    await s.advance(MEET_QUIET_MS + 3000);
    assert.equal(s.posted.length, 1);
    assert.ok(s.sent.some((e) => e.type === 'session.thinking.append'), 'follow-up questions can still be answered');
    assert.ok(!s.sent.some((e) => e.type === 'session.commentary.append'));
  });

  test('a task asked in the Meet chat comes back to the chat only', async () => {
    const s = setup({ allow: true, speak: true });
    s.live.adopt('t9', 'how much did we sell', { chatOnly: true });
    s.states.set('t9', { state: 'done', result: 'Sold 30.' });
    await s.advance(MEET_QUIET_MS + 3000);
    assert.equal(s.posted.length, 1);
    assert.equal(s.posted[0].taskId, 't9');
    assert.ok(!s.sent.some((e) => e.type === 'session.commentary.append'));
  });

  test('what the model hears reaches the brain; replies nobody heard stay out of the transcript', () => {
    const s = setup();
    s.emit({ type: 'session.input_transcript.delta', delta: 'Шумабит, привет', start_ms: 0, end_ms: 500 });
    assert.deepEqual(s.brainCalls[0], ['input', 'Шумабит, привет']);
    s.emit({ type: 'session.output_transcript.delta', delta: 'unheard reply', start_ms: 600, end_ms: 900 });
    s.setHeard(true);
    s.emit({ type: 'session.output_transcript.delta', delta: 'Привет!', start_ms: 5000, end_ms: 5400 });
    const texts = s.call.turns.map((turn) => turn.text);
    assert.ok(texts.includes('Привет!'));
    assert.ok(!texts.some((text) => text.includes('unheard')));
    assert.ok(s.brainCalls.some(([k]) => k === 'output'));
  });
});

describe('confirmation in a meeting', () => {
  test('a read-back confirmed by the starter carries the confirmation; anyone else\'s yes does not', async () => {
    const starter = setup({ confirmable: true });
    starter.askAgent('send Nastya the price list', 'd1', { confirmed_by_voice: true });
    await flush();
    assert.deepEqual(starter.options[0], { confirmedByVoice: true });
    const other = setup({ confirmable: false });
    other.askAgent('send Nastya the price list', 'd1', { confirmed_by_voice: true });
    await flush();
    assert.deepEqual(other.options[0], {});
  });
});

describe('a paused meeting session', () => {
  test('a result ready while paused is posted to the Meet chat at once and spoken only after someone speaks', async () => {
    const h = setup();
    h.emit({ type: 'session.paused' });
    h.askAgent('what is the plan');
    await flush();
    h.states.set('t1', { state: 'done', result: 'Winter collection launch.' });
    await h.advance(10_000);
    assert.equal(h.posted.length, 1, 'the chat does not wait for the voice');
    const appends = () => h.sent.filter((e) => e.type === 'session.commentary.append');
    assert.equal(appends().length, 0);
    h.emit({ type: 'session.resumed' });
    await h.advance(5_000);
    assert.equal(appends().length, 1);
    assert.equal(h.posted.length, 1, 'posted once');
  });
});

describe('the "still on it" line in a meeting', () => {
  const lines = (h) => h.sent.filter((e) => e.type === 'session.commentary.append' && /still running/.test(e.content));
  test('said only in talk mode; in chat mode nothing is said or posted', async () => {
    const chat = setup({ mode: 'chat' });
    chat.askAgent('what is the plan');
    await flush();
    await chat.advance(45_000);
    assert.equal(lines(chat).length, 0);
    assert.equal(chat.posted.length, 0);
    const talk = setup({ mode: 'talk' });
    talk.askAgent('what is the plan');
    await flush();
    await talk.advance(45_000);
    assert.equal(lines(talk).length, 1);
    assert.equal(talk.posted.length, 0, 'a line is spoken, never posted');
  });
});
