/**
 * Tests for lib/queue-utils.js
 * Run: node --test tests/queue-utils.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { drainQueuesForChat, countInFlight, buildBusySnapshot, listWorkingSessions } = require('../lib/queue-utils');

describe('drainQueuesForChat', () => {
  test('drops items under the top-level chat key', () => {
    const q = { '-100': [{ m: 1 }, { m: 2 }], '-200': [{ m: 3 }] };
    const dropped = drainQueuesForChat(q, '-100');
    assert.equal(dropped, 2);
    assert.deepEqual(q['-100'], []);
    assert.deepEqual(q['-200'], [{ m: 3 }]); // other chat untouched
  });

  test('drops items under thread-scoped keys (chatId:threadId)', () => {
    const q = {
      '-100': [{ m: 1 }],
      '-100:5': [{ m: 2 }],
      '-100:9': [{ m: 3 }, { m: 4 }],
      '-200:5': [{ m: 5 }],
    };
    const dropped = drainQueuesForChat(q, '-100');
    assert.equal(dropped, 4);
    assert.deepEqual(q['-100'], []);
    assert.deepEqual(q['-100:5'], []);
    assert.deepEqual(q['-100:9'], []);
    assert.deepEqual(q['-200:5'], [{ m: 5 }]);
  });

  test('does NOT match a prefix-only chatId (security: -10 must not match -100)', () => {
    const q = { '-10': [{ m: 1 }], '-100': [{ m: 2 }], '-100:5': [{ m: 3 }] };
    const dropped = drainQueuesForChat(q, '-10');
    assert.equal(dropped, 1);
    assert.deepEqual(q['-10'], []);
    assert.deepEqual(q['-100'], [{ m: 2 }]); // must not be cleared
    assert.deepEqual(q['-100:5'], [{ m: 3 }]);
  });

  test('returns 0 and mutates nothing when chat has no queued items', () => {
    const q = { '-200': [{ m: 1 }] };
    const dropped = drainQueuesForChat(q, '-100');
    assert.equal(dropped, 0);
    assert.deepEqual(q['-200'], [{ m: 1 }]);
  });

  test('empty array keys contribute 0 but still get reset cleanly', () => {
    const q = { '-100': [], '-100:5': [] };
    const dropped = drainQueuesForChat(q, '-100');
    assert.equal(dropped, 0);
    assert.deepEqual(q['-100'], []);
    assert.deepEqual(q['-100:5'], []);
  });

  test('accepts numeric chatId by coercing to string', () => {
    const q = { '-100': [{ m: 1 }], '-100:5': [{ m: 2 }] };
    const dropped = drainQueuesForChat(q, -100);
    assert.equal(dropped, 2);
    assert.deepEqual(q['-100'], []);
  });
});

describe('countInFlight', () => {
  test('sums handler counts across sessions', () => {
    const m = new Map([['-100', 2], ['-100:5', 1], ['451328391', 3]]);
    assert.equal(countInFlight(m), 6);
  });

  test('an idle daemon counts zero, not NaN', () => {
    assert.equal(countInFlight(new Map()), 0);
  });

  // The shutdown path samples this before the dispatcher is wired (early SIGTERM)
  // and after it is torn down. Neither may throw — a crash here would skip the
  // whole replay-marking step and silently drop the very turns it measures.
  test('tolerates an unwired dispatcher', () => {
    assert.equal(countInFlight(null), 0);
    assert.equal(countInFlight(undefined), 0);
  });
});

describe('buildBusySnapshot', () => {
  test('reports total and per-session in-flight work', () => {
    const snap = buildBusySnapshot({
      inFlightHandlers: new Map([['-100:5', 2], ['451328391', 1]]),
      botName: 'shumabit',
    });
    assert.equal(snap.bot, 'shumabit');
    assert.equal(snap.in_flight, 3);
    assert.deepEqual(
      [...snap.sessions].sort((a, b) => a.session_key.localeCompare(b.session_key)),
      [{ session_key: '-100:5', in_flight: 2 }, { session_key: '451328391', in_flight: 1 }],
    );
  });

  // A deploy pre-flight reads this to decide whether restarting is safe. Sessions
  // that have gone idle must not linger as phantom "busy" entries, or every
  // deploy looks unsafe and the operator learns to ignore the check.
  test('omits sessions whose work has finished', () => {
    const snap = buildBusySnapshot({
      inFlightHandlers: new Map([['-100', 0], ['-200', 1]]),
      botName: 'umi-assistant',
    });
    assert.equal(snap.in_flight, 1);
    assert.deepEqual(snap.sessions, [{ session_key: '-200', in_flight: 1 }]);
  });

  // Background work outlives its turn: no handler counts it, yet a restart
  // kills it. A session with both counts once, by its handlers.
  test('counts each session whose background work runs, once', () => {
    const snap = buildBusySnapshot({
      inFlightHandlers: new Map([['-100:5', 2]]),
      backgroundSessions: ['-100:5', '-100:7'],
      botName: 'shumabit',
    });
    assert.equal(snap.in_flight, 3);
    assert.deepEqual(
      [...snap.sessions].sort((a, b) => a.session_key.localeCompare(b.session_key)),
      [{ session_key: '-100:5', in_flight: 2, background: true }, { session_key: '-100:7', in_flight: 1, background: true }],
    );
  });

  // A restart cuts off work no handler accounts for. Orchestra's pin sees a
  // background shell only on its 5-second tick after the turn ends, so the
  // pane is probed too; a session with a handler is already counted and is
  // never probed.
  describe('listWorkingSessions', () => {
    const idle = { captured: true, busy: false, backgroundShell: false };
    const cli = (state, extra = {}) => ({ probeBusyState: async () => state, hasActiveBackgroundWork: () => false, ...extra });
    const pmOf = (procs) => ({ keys: () => [...procs.keys()], get: (key) => procs.get(key) });

    test('the turn just ended and its background shell is not pinned yet', async () => {
      const procs = new Map([['-1004462674958:576', cli({ ...idle, backgroundShell: true, shellCount: 1 })]]);
      assert.deepEqual(await listWorkingSessions(pmOf(procs)), ['-1004462674958:576']);
    });

    test('counts pinned work, Claude still streaming, and probes that cannot answer', async () => {
      const procs = new Map([
        ['pinned', { hasActiveBackgroundWork: () => true }],
        ['codex-turn', { inFlight: true }],
        ['streaming', cli({ ...idle, busy: true })],
        ['no-pane', cli({ captured: false, busy: false, backgroundShell: false })],
        ['throws', cli(null, { probeBusyState: async () => { throw new Error('tmux gone'); } })],
        ['hangs', cli(null, { probeBusyState: () => new Promise(() => {}) })],
        ['idle', cli(idle)],
        ['closed', cli({ ...idle, busy: true }, { closed: true })],
        ['sdk', {}],
      ]);
      const warnings = [];
      assert.deepEqual(await listWorkingSessions(pmOf(procs), { probeMs: 20, logger: { warn: (line) => warnings.push(line) } }),
        ['pinned', 'codex-turn', 'streaming', 'no-pane', 'throws', 'hangs']);
      assert.deepEqual(warnings, [
        '[busy] no-pane counts as working: its pane probe captured no pane',
        '[busy] throws counts as working: its pane probe failed (Error)',
        '[busy] hangs counts as working: its pane probe timed out',
      ], 'a probe that could not answer says so');
    });

    test('a session with a handler in flight is not probed', async () => {
      let probes = 0;
      const procs = new Map([['-100:5', cli(idle, { probeBusyState: async () => { probes++; return idle; } })]]);
      assert.deepEqual(await listWorkingSessions(pmOf(procs), { inFlightHandlers: new Map([['-100:5', 1]]) }), []);
      assert.equal(probes, 0);
      assert.deepEqual(await listWorkingSessions(null), []);
    });
  });

  test('an idle bot reports zero and an empty session list', () => {
    const snap = buildBusySnapshot({ inFlightHandlers: new Map(), botName: 'shumabit' });
    assert.equal(snap.in_flight, 0);
    assert.deepEqual(snap.sessions, []);
  });
});
