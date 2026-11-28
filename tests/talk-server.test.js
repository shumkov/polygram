'use strict';

// The talk service is the public face of a voice call. These tests pin what
// it must never do (mint an ElevenLabs token for a call the daemon refused,
// serve a file outside its allowlist, let a third-party script run, log
// secrets or task text) and the Phase 0 page contract.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTalkServer } = require('../lib/talk/server');
const { createStubTasks } = require('../lib/talk/stub-tasks');

const CALL_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const INIT_DATA = 'auth_date=1&user=%7B%22id%22%3A42%7D&hash=secret-init-data-hash';
const START_TOKEN = 'start-token-secret-value';
const CONVERSATION_TOKEN = 'conversation-token-secret';

function staticDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-static-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Talk</title>');
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1)');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(dir, 'notes.md'), '# notes');
  fs.mkdirSync(path.join(dir, 'vendor', 'lib', '1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'vendor', 'lib', '1.0.0', 'lib.js'), 'var x');
  return dir;
}

async function harness(t, { validateCall, mint, stub = true, now } = {}) {
  const calls = { validate: [], mint: 0 };
  const timers = [];
  const logs = [];
  const logger = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
  const stubTasks = stub ? createStubTasks({
    delayMs: 4000,
    setTimer: (fn) => { const timer = { fn, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; },
  }) : null;
  const { server } = createTalkServer({
    staticDir: staticDir(t),
    daemon: {
      validateCall: async (input) => {
        calls.validate.push(input);
        if (validateCall) return validateCall(input);
        return { callId: CALL_ID, chatLabel: 'Ivan DM' };
      },
    },
    minter: {
      mint: async () => {
        calls.mint += 1;
        if (mint) return mint();
        return CONVERSATION_TOKEN;
      },
    },
    stubTasks,
    logger,
    ...(now ? { now } : {}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, headers = { 'content-type': 'application/json' }) => fetch(`${base}${p}`, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const json = async (res) => ({ status: res.status, body: await res.json(), headers: res.headers });
  // Caddy sets X-Forwarded-For to the client's address.
  const start = (ip) => post('/api/call/start', { initData: INIT_DATA, startToken: START_TOKEN }, {
    'content-type': 'application/json', ...(ip ? { 'x-forwarded-for': ip } : {}),
  }).then(json);
  const runTimers = () => { for (const timer of timers.splice(0)) if (!timer.cleared) timer.fn(); };
  return { base, post, json, start, calls, timers, runTimers, logs };
}

describe('talk page', () => {
  test('the page is served at / with a CSP that allows only same-origin scripts, and no cookie', async (t) => {
    const h = await harness(t);
    const res = await fetch(`${h.base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /(^|; )script-src 'self'(;|$)/);
    assert.match(csp, /object-src 'none'/);
    // The page shares an origin with Chatwoot: only Telegram Web may frame it.
    assert.match(csp, /(^|; )frame-ancestors https:\/\/web\.telegram\.org(;|$)/);
    assert.doesNotMatch(csp.match(/script-src[^;]*/)[0], /https?:|\*|blob:|data:|unsafe/);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(await res.text(), '<!doctype html><title>Talk</title>');
  });

  test('Telegram\'s launch query on / still serves the page', async (t) => {
    const h = await harness(t);
    const res = await fetch(`${h.base}/?tgWebAppStartParam=abc`);
    assert.equal(res.status, 200);
  });

  test('vendored files are immutable, page files revalidate', async (t) => {
    const h = await harness(t);
    assert.equal((await fetch(`${h.base}/vendor/lib/1.0.0/lib.js`)).headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(`${h.base}/app.js`)).headers.get('cache-control'), 'no-cache');
  });

  test('only allowlisted files are served: no dotfiles, unknown types or traversal', async (t) => {
    const h = await harness(t);
    for (const p of ['/.env', '/notes.md', '/../package.json', '/%2e%2e/package.json', '/vendor/', '/missing.js']) {
      assert.equal((await fetch(`${h.base}${p}`)).status, 404, p);
    }
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
  });
});

describe('POST /api/call/start', () => {
  test('a validated call gets an ElevenLabs conversation token and its callId', async (t) => {
    const h = await harness(t);
    const res = await h.start();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { conversationToken: CONVERSATION_TOKEN, callId: CALL_ID, chatLabel: 'Ivan DM' });
    assert.deepEqual(h.calls.validate, [{ initData: INIT_DATA, startToken: START_TOKEN }]);
    assert.equal(h.calls.mint, 1);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('set-cookie'), null);
  });

  test('a refused call mints no ElevenLabs token, and the page gets a coarse reason', async (t) => {
    const cases = [
      ['VOICE_CALL_TOKEN_EXPIRED', 403, 'expired'],
      ['VOICE_CALL_INIT_DATA_EXPIRED', 403, 'expired'],
      ['VOICE_CALL_INIT_DATA_INVALID', 403, 'invalid'],
      ['VOICE_CALL_START_PARAM_MISMATCH', 403, 'invalid'],
      ['VOICE_CALL_NOT_OPERATOR', 403, 'not-allowed'],
      ['VOICE_CALL_NOT_ENABLED', 403, 'unavailable'],
      ['DAEMON_UNAVAILABLE', 503, 'daemon-unavailable'],
      ['SOMETHING_ELSE', 503, 'daemon-unavailable'],
    ];
    for (const [code, status, error] of cases) {
      const h = await harness(t, { validateCall: () => { throw Object.assign(new Error('x'), { code }); } });
      const res = await h.start();
      assert.deepEqual([res.status, res.body], [status, { error }], code);
      assert.equal(h.calls.mint, 0, code);
      assert.ok(h.logs.some((l) => l.includes(`code=${code}`)), code);
    }
  });

  test('when ElevenLabs fails the page hears voice-unavailable and the call is not opened', async (t) => {
    const h = await harness(t, { mint: () => { throw Object.assign(new Error('x'), { code: 'ELEVENLABS_HTTP_401' }); } });
    const res = await h.start();
    assert.deepEqual([res.status, res.body], [502, { error: 'voice-unavailable' }]);
    const task = await h.post('/api/task', { callId: CALL_ID, task: 'x' }).then(h.json);
    assert.equal(task.status, 404);
  });

  test('requests that are not small JSON objects never reach the daemon', async (t) => {
    const h = await harness(t);
    const form = await h.post('/api/call/start', 'initData=x', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(form.status, 415);
    const plain = await h.post('/api/call/start', JSON.stringify({ initData: 'x', startToken: 'y' }), { 'content-type': 'text/plain' });
    assert.equal(plain.status, 415);
    assert.equal((await h.post('/api/call/start', '{nope')).status, 400);
    assert.equal((await h.post('/api/call/start', '[]')).status, 400);
    assert.equal((await h.post('/api/call/start', { initData: 'x' })).status, 400);
    assert.equal((await h.post('/api/call/start', { initData: 'x', startToken: 'y'.repeat(513) })).status, 400);
    assert.equal((await h.post('/api/call/start', { initData: 'x'.repeat(20 * 1024), startToken: 'y' })).status, 413);
    assert.equal((await fetch(`${h.base}/api/call/start`)).status, 405);
    assert.equal(h.calls.validate.length, 0);
  });

  test('junk starts from one client do not lock the operator out', async (t) => {
    // The endpoint is public: anyone can post garbage to it. Their garbage
    // must be limited per client, not spend a budget the operator shares.
    let clock = 1_000_000;
    const h = await harness(t, {
      validateCall: ({ initData }) => {
        if (initData !== INIT_DATA) throw Object.assign(new Error('x'), { code: 'VOICE_CALL_INIT_DATA_INVALID' });
        return { callId: CALL_ID, chatLabel: 'Ivan DM' };
      },
      now: () => clock,
    });
    const junk = () => h.post('/api/call/start', { initData: 'junk', startToken: 'junk' }, { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' }).then(h.json);
    for (let i = 0; i < 25; i += 1) await junk();
    assert.deepEqual(await junk().then((r) => [r.status, r.body]), [429, { error: 'busy' }]);
    assert.equal((await h.start('198.51.100.7')).status, 200);
    clock += 60_000;
    assert.equal((await junk()).status, 403);
  });

  test('the client is the address Caddy appended last, so a forged X-Forwarded-For does not dodge the limit', async (t) => {
    const h = await harness(t, { validateCall: () => { throw Object.assign(new Error('x'), { code: 'VOICE_CALL_TOKEN_INVALID' }); } });
    for (let i = 0; i < 10; i += 1) assert.equal((await h.start(`10.0.0.${i}, 203.0.113.9`)).status, 403);
    assert.equal((await h.start('10.0.0.99, 203.0.113.9')).status, 429);
    assert.equal((await h.start('203.0.113.10')).status, 403);
  });

  test('a per-client limit of 10 a minute and a global limit of 120 a minute', async (t) => {
    let clock = 1_000_000;
    const h = await harness(t, { validateCall: () => { throw Object.assign(new Error('x'), { code: 'VOICE_CALL_TOKEN_INVALID' }); }, now: () => clock });
    for (let i = 0; i < 10; i += 1) assert.equal((await h.start('192.0.2.1')).status, 403);
    assert.equal((await h.start('192.0.2.1')).status, 429);
    for (let i = 0; i < 110; i += 1) assert.equal((await h.start(`192.0.2.${100 + (i % 100)}, 198.18.${Math.floor(i / 10)}.${i % 10}`)).status, 403, `request ${i}`);
    assert.equal((await h.start('198.51.100.200')).status, 429);
    assert.equal(h.calls.validate.length, 120);
    clock += 60_000;
    assert.equal((await h.start('192.0.2.1')).status, 403);
  });

  test('logs carry codes and a short call reference, never initData, tokens or task text', async (t) => {
    const h = await harness(t);
    await h.start();
    const { body } = await h.post('/api/task', { callId: CALL_ID, task: 'check private orders' }).then(h.json);
    h.runTimers();
    await h.post('/api/task/status', { callId: CALL_ID, taskId: body.taskId });
    await h.post('/api/call/end', { callId: CALL_ID });
    const all = h.logs.join('\n');
    assert.ok(all.includes('ref=AbCdEf'));
    for (const secret of [INIT_DATA, 'secret-init-data-hash', START_TOKEN, CONVERSATION_TOKEN, CALL_ID, 'check private orders']) {
      assert.ok(!all.includes(secret), secret);
    }
  });
});

describe('Phase 0 stub tasks', () => {
  test('a task is pending, then done with a canned result naming it', async (t) => {
    const h = await harness(t);
    await h.start();
    const sub = await h.post('/api/task', { callId: CALL_ID, task: '  what are this week\'s orders?  ' }).then(h.json);
    assert.deepEqual([sub.status, sub.body], [200, { taskId: 't1' }]);
    const pending = await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json);
    assert.deepEqual(pending.body, { state: 'pending' });
    h.runTimers();
    const done = await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json);
    assert.equal(done.body.state, 'done');
    assert.match(done.body.result, /^This is a test result for the task "what are this week's orders\?"/);
  });

  test('tasks belong to a call: unknown callId or taskId is 404, a bad task 400, more than 30 is 429', async (t) => {
    const h = await harness(t);
    await h.start();
    assert.equal((await h.post('/api/task', { callId: 'OtherCallIdOtherCallId', task: 'x' })).status, 404);
    assert.equal((await h.post('/api/task', { task: 'x' })).status, 404);
    assert.equal((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't9' })).status, 404);
    assert.equal((await h.post('/api/task', { callId: CALL_ID, task: '   ' })).status, 400);
    assert.equal((await h.post('/api/task', { callId: CALL_ID, task: 'x'.repeat(2001) })).status, 400);
    for (let i = 0; i < 30; i += 1) assert.equal((await h.post('/api/task', { callId: CALL_ID, task: `t ${i}` })).status, 200);
    assert.equal((await h.post('/api/task', { callId: CALL_ID, task: 'one more' })).status, 429);
  });

  test('ending the call forgets it and stops its pending results', async (t) => {
    const h = await harness(t);
    await h.start();
    await h.post('/api/task', { callId: CALL_ID, task: 'x' });
    assert.deepEqual((await h.post('/api/call/end', { callId: CALL_ID }).then(h.json)).body, { ended: true });
    assert.ok(h.timers.every((timer) => timer.cleared));
    assert.equal((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' })).status, 404);
    assert.deepEqual((await h.post('/api/call/end', { callId: CALL_ID }).then(h.json)).body, { ended: false });
  });

  test('without the stub flag the task endpoints are unavailable', async (t) => {
    const h = await harness(t, { stub: false });
    await h.start();
    assert.deepEqual(await h.post('/api/task', { callId: CALL_ID, task: 'x' }).then(h.json).then((r) => [r.status, r.body]), [501, { error: 'tasks-unavailable' }]);
    assert.equal((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' })).status, 501);
  });
});
