'use strict';

// The talk service is the public face of a voice call. These tests pin what
// it must never do (mint an ElevenLabs token for a call the daemon refused,
// serve a file outside its allowlist, let a third-party script run, log
// secrets or task text, lose a task the talker handed over, end a call
// without handing its transcript to the daemon) and the page contract.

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

async function harness(t, { validateCall, mint, stub = true, now, daemon = {}, maxCalls } = {}) {
  const calls = { validate: [], mint: 0, submit: [], status: [], end: [] };
  const timers = [];
  const setTimer = (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; };
  const logs = [];
  const logger = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
  const stubTasks = stub ? createStubTasks({
    delayMs: 4000,
    setTimer: (fn) => { const timer = { fn, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; },
  }) : null;
  const { server, registry } = createTalkServer({
    staticDir: staticDir(t),
    daemon: {
      validateCall: async (input) => {
        calls.validate.push(input);
        if (validateCall) return validateCall(input);
        return { callId: CALL_ID, chatLabel: 'Ivan DM', callerName: 'Ivan', context: '', superseded: [] };
      },
      submitTask: async (input) => { calls.submit.push(input); return daemon.submitTask ? daemon.submitTask(input) : { taskId: input.taskId }; },
      taskStatus: async (input) => { calls.status.push(input); return daemon.taskStatus ? daemon.taskStatus(input) : { state: 'pending' }; },
      endCall: async (input) => { calls.end.push(input); return daemon.endCall ? daemon.endCall(input) : { duplicate: false, jobSubmitted: true }; },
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
    setTimer,
    ...(now ? { now } : {}),
    ...(maxCalls ? { maxCalls } : {}),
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
  return { base, post, json, start, calls, timers, runTimers, logs, registry };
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
    assert.deepEqual(Object.keys(res.body).sort(), ['callId', 'callRef', 'chatLabel', 'conversationToken', 'engine']);
    assert.equal(res.body.engine, 'elevenlabs');
    assert.deepEqual([res.body.conversationToken, res.body.callId, res.body.chatLabel], [CONVERSATION_TOKEN, CALL_ID, 'Ivan DM']);
    // ElevenLabs gets the callRef; it is not the callId and opens no /api route.
    assert.match(res.body.callRef, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(res.body.callRef, CALL_ID);
    assert.equal((await h.post('/api/task/status', { callId: res.body.callRef, taskId: 't1' })).status, 404);
    assert.deepEqual(h.calls.validate, [{ initData: INIT_DATA, startToken: START_TOKEN }]);
    assert.equal(h.calls.mint, 1);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('set-cookie'), null);
  });

  // Ivan, 2026-12-02: the call screen's chat button opens the call's chat.
  test('the call\'s chat link reaches the page when the daemon gives one', async (t) => {
    const h = await harness(t, { validateCall: () => ({ callId: CALL_ID, chatLabel: 'Team · Ads', callerName: 'Ivan', context: '', superseded: [], chatLink: 'https://t.me/c/3369922517/24' }) });
    const res = await h.start();
    assert.equal(res.body.chatLink, 'https://t.me/c/3369922517/24');
  });

  test('a refused call mints no ElevenLabs token, and the page gets a coarse reason', async (t) => {
    const cases = [
      ['VOICE_CALL_TOKEN_EXPIRED', 403, 'expired'],
      ['VOICE_CALL_INIT_DATA_EXPIRED', 403, 'expired'],
      ['VOICE_CALL_INIT_DATA_INVALID', 403, 'invalid'],
      ['VOICE_CALL_START_PARAM_MISMATCH', 403, 'invalid'],
      ['VOICE_CALL_WRONG_USER', 403, 'wrong-user'],
      ['VOICE_CALL_NOT_MEMBER', 403, 'not-member'],
      ['VOICE_CALL_NOT_ENABLED', 403, 'unavailable'],
      ['VOICE_CALL_LIMIT_REACHED', 403, 'limit'],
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

  test('when ElevenLabs fails the page hears voice-unavailable, the call is not opened, and its token is given back', async (t) => {
    // The start token is single-use; a call that never started hands it
    // back through call_end, so the same /talk link can be tried again.
    const h = await harness(t, { mint: () => { throw Object.assign(new Error('x'), { code: 'ELEVENLABS_HTTP_401' }); } });
    const res = await h.start();
    assert.deepEqual([res.status, res.body], [502, { error: 'voice-unavailable' }]);
    const task = await h.post('/api/task', { callId: CALL_ID, task: 'x' }).then(h.json);
    assert.equal(task.status, 404);
    assert.deepEqual(h.calls.end, [{ callId: CALL_ID, transcript: '', reason: 'not-started' }]);
  });

  test('a call that supersedes an earlier one hands the earlier one\'s transcript over', async (t) => {
    const { callKeyOf } = require('../lib/voice-call/request-ids');
    const second = 'ZyXwVuTsRqPoNmLkJiHgFe';
    let n = 0;
    const h = await harness(t, {
      validateCall: () => (n++ === 0
        ? { callId: CALL_ID, chatLabel: 'Ivan DM', callerName: 'Ivan', context: '', superseded: [] }
        : { callId: second, chatLabel: 'Ivan DM', callerName: 'Ivan', context: '', superseded: [callKeyOf(CALL_ID)] }),
    });
    await h.start();
    await h.start();
    assert.deepEqual(h.calls.end.map((e) => [e.callId, e.reason]), [[CALL_ID, 'superseded']]);
    assert.equal(h.registry.size(), 1);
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

});

describe('real tasks through the daemon', () => {
  test('a task is numbered here, submitted over IPC, polled, and its result cached', async (t) => {
    let state = { state: 'pending' };
    const h = await harness(t, { stub: false, daemon: { taskStatus: () => state } });
    await h.start();
    const sub = await h.post('/api/task', { callId: CALL_ID, task: '  this week\'s orders  ' }).then(h.json);
    assert.deepEqual([sub.status, sub.body], [200, { taskId: 't1' }]);
    assert.deepEqual(h.calls.submit, [{ callId: CALL_ID, taskId: 't1', task: 'this week\'s orders' }]);
    assert.deepEqual((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body, { state: 'pending' });
    state = { state: 'done', result: 'Twelve orders, two unpaid.' };
    assert.deepEqual((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body, { state: 'done', result: 'Twelve orders, two unpaid.' });
    // A settled task is answered from the cache.
    await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' });
    assert.equal(h.calls.status.length, 2);
    assert.equal((await h.post('/api/task', { callId: CALL_ID, task: 'next' }).then(h.json)).body.taskId, 't2');
  });

  test('a task the daemon refused still gets a task id, and reads failed: ask_agent does not wait, so the talker must hear it', async (t) => {
    const h = await harness(t, { stub: false, daemon: { submitTask: () => { throw Object.assign(new Error('x'), { code: 'DAEMON_UNAVAILABLE' }); } } });
    await h.start();
    const sub = await h.post('/api/task', { callId: CALL_ID, task: 'orders' }).then(h.json);
    assert.deepEqual([sub.status, sub.body], [200, { taskId: 't1' }]);
    assert.deepEqual((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body, { state: 'failed' });
    assert.equal(h.calls.status.length, 0);
  });

  test('a daemon restart while polling keeps the task pending; lost is passed on as lost', async (t) => {
    let fail = true;
    const h = await harness(t, {
      stub: false,
      daemon: { taskStatus: () => { if (fail) throw Object.assign(new Error('x'), { code: 'DAEMON_UNAVAILABLE' }); return { state: 'lost' }; } },
    });
    await h.start();
    await h.post('/api/task', { callId: CALL_ID, task: 'orders' });
    assert.deepEqual((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body, { state: 'pending' });
    fail = false;
    assert.deepEqual((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body, { state: 'lost' });
  });

  test('a pending task\'s progress reaches the page, its seconds counted on between polls; api/call/tasks lists the pending ones', async (t) => {
    let clock = 1_000_000;
    let state = { state: 'pending', progress: { label: 'Reading files', elapsedS: 5 } };
    const h = await harness(t, { stub: false, now: () => clock, daemon: { taskStatus: () => state } });
    await h.start();
    await h.post('/api/task', { callId: CALL_ID, task: 'orders' });
    await h.post('/api/task', { callId: CALL_ID, task: 'refunds' });
    assert.deepEqual((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body,
      { state: 'pending', progress: { label: 'Reading files', elapsedS: 5 } });
    // GPT-Live's page polls the call's list; the service keeps the tasks fresh.
    clock += 3_000;
    assert.deepEqual((await h.post('/api/call/tasks', { callId: CALL_ID }).then(h.json)).body,
      { tasks: [{ taskId: 't1', progress: { label: 'Reading files', elapsedS: 8 } }, { taskId: 't2' }] });
    state = { state: 'done', result: 'Twelve.' };
    await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' });
    assert.deepEqual((await h.post('/api/call/tasks', { callId: CALL_ID }).then(h.json)).body.tasks, [{ taskId: 't2' }]);
    assert.equal((await h.post('/api/call/tasks', { callId: 'OtherCallIdOtherCallId' })).status, 404);
  });

  // Ivan's call on 0.71.0: queued tasks read as lost. The service keeps
  // each pending task's phase and place in the queue, for the talker's task
  // list and its "still on it" lines.
  test('a pending task\'s phase and queue position are kept and passed on', async (t) => {
    let state = { state: 'pending', phase: 'queued', position: 2, progress: { label: 'Waiting to start', elapsedS: 5 } };
    const h = await harness(t, { stub: false, daemon: { taskStatus: () => state } });
    await h.start();
    await h.post('/api/task', { callId: CALL_ID, task: 'orders' });
    const body = (await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body;
    assert.deepEqual([body.state, body.phase, body.position], ['pending', 'queued', 2]);
    state = { state: 'pending', phase: 'running' };
    const running = (await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' }).then(h.json)).body;
    assert.deepEqual([running.phase, running.position], ['running', undefined]);
  });

  // Ivan, 2026-12-02: an experiment on phones. A minimized Mini App keeps
  // its call while the page lives; the service logs each visibility change
  // and what kept working while hidden (heartbeats, relayed audio chunks;
  // counts only), to read after a real test.
  test('a hidden page is logged with what kept working while it was hidden, counts only', async (t) => {
    const h = await harness(t, { stub: false });
    await h.start();
    const vis = (body) => h.post('/api/call/visibility', { callId: CALL_ID, platform: 'ios', ...body });
    assert.equal((await vis({ hidden: true, source: 'telegram' })).status, 200);
    assert.equal((await vis({ hidden: true, source: 'page' })).status, 200);
    await h.post('/api/call/ping', { callId: CALL_ID });
    await h.post('/api/call/ping', { callId: CALL_ID });
    const pcm = Buffer.alloc(320).toString('base64');
    assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm, talkerSpeaking: false })).status, 200);
    assert.equal((await vis({ hidden: false, source: 'page' })).status, 200);
    assert.ok(!h.logs.some((l) => /call was hidden/.test(l)), 'still hidden by Telegram');
    assert.equal((await vis({ hidden: false, source: 'telegram' })).status, 200);
    assert.ok(h.logs.some((l) => /^\[talk\] call visibility ref=\S+ hidden=1 source=telegram platform=ios$/.test(l)), h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /^\[talk\] call was hidden ref=\S+ s=\d+ pings=2 audio=1 platform=ios$/.test(l)), h.logs.join('\n'));
    for (const bad of [{ hidden: 'x', source: 'page' }, { hidden: true, source: 'other' }, { hidden: true, source: 'page', platform: 'Bad Platform' }]) {
      assert.equal((await vis(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await h.post('/api/call/visibility', { callId: 'OtherCallIdOtherCallId', hidden: true, source: 'page', platform: 'ios' })).status, 404);
  });

  test('a pending task whose status nobody polls, or the daemon keeps refusing, does not hold a silent call open', async (t) => {
    // The call ends after its silence unless a task is pending. The page gives
    // a task up when its poll fails; the service's copy stays pending, so only
    // a task polled (and answered) within the last minute counts.
    for (const refuse of [false, true]) {
      let clock = 1_700_000_000_000;
      const h = await harness(t, {
        stub: false, now: () => clock,
        daemon: { taskStatus: () => { if (refuse && clock > 1_700_000_000_000 + 60_000) throw Object.assign(new Error('x'), { code: 'VOICE_CALL_UNKNOWN_TASK' }); return { state: 'pending' }; } },
      });
      await h.start();
      await h.post('/api/task', { callId: CALL_ID, task: 'orders' });
      await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' });
      let gone = null;
      for (let minute = 1; minute <= 12 && !gone; minute += 1) {
        clock += 60_000;
        // The page's heartbeat; with a refusing daemon it keeps polling too.
        if (refuse) await h.post('/api/task/status', { callId: CALL_ID, taskId: 't1' });
        const ping = await h.post('/api/call/ping', { callId: CALL_ID }).then(h.json);
        if (ping.status === 404) gone = { minute, body: ping.body };
      }
      assert.ok(gone, `refuse=${refuse}: the call should have ended for its silence`);
      assert.deepEqual(gone.body, { error: 'ended', reason: 'silence', minutes: 10 });
      assert.ok(gone.minute <= 11, `refuse=${refuse}: ended at minute ${gone.minute}`);
    }
  });

  // With calls open to every member of a group, a full service must not
  // drop someone else's live call for a new one: the new one is refused,
  // before the daemon sees its link, so the link still works later.
  test('a call beyond the service\'s capacity is refused before the daemon; no live call is dropped', async (t) => {
    let n = 0;
    const ids = ['AbCdEfGhIjKlMnOpQrStUv', 'BbCdEfGhIjKlMnOpQrStUv', 'CbCdEfGhIjKlMnOpQrStUv'];
    const h = await harness(t, { maxCalls: 2, validateCall: () => ({ callId: ids[n++], chatLabel: 'x', callerName: 'x', context: '', superseded: [] }) });
    assert.equal((await h.start()).status, 200);
    assert.equal((await h.start()).status, 200);
    const third = await h.start();
    assert.deepEqual([third.status, third.body], [503, { error: 'full' }]);
    assert.equal(h.calls.validate.length, 2, 'the daemon never saw the third link');
    assert.equal(h.calls.end.length, 0, 'no live call was ended for it');
  });

  // The talker's call block reads the call's place from the registry: a
  // place lost on the way would make a role's topic read as a private chat.
  test('the daemon\'s place reaches the call the talker speaks for', async (t) => {
    const place = { kind: 'topic', label: 'UMI markebot · Instagram', role: { name: 'instagram', about: 'Instagram organic' } };
    const h = await harness(t, { validateCall: () => ({ callId: CALL_ID, chatLabel: place.label, callerName: 'Dina', context: '', superseded: [], place }) });
    assert.equal((await h.start()).status, 200);
    assert.deepEqual(h.registry.get(CALL_ID).place, place);
    const { systemPrompt } = require('../lib/talk/llm-shim');
    assert.match(systemPrompt({ prompt: 'P', call: h.registry.get(CALL_ID), now: 0, timeZone: 'UTC' }), /You speak here for the instagram role/);
  });

  test('two starts at once cannot both take the last place: one is refused, no live call is dropped', async (t) => {
    let n = 0;
    const ids = ['AbCdEfGhIjKlMnOpQrStUv', 'BbCdEfGhIjKlMnOpQrStUv', 'CbCdEfGhIjKlMnOpQrStUv'];
    const h = await harness(t, {
      maxCalls: 2,
      validateCall: async () => {
        const callId = ids[n++];
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { callId, chatLabel: 'x', callerName: 'x', context: '', superseded: [] };
      },
    });
    assert.equal((await h.start('10.0.0.1')).status, 200);
    const both = await Promise.all([h.start('10.0.0.2'), h.start('10.0.0.3')]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 503]);
    assert.equal(h.calls.end.length, 0, 'the first call is still live');
  });

  test('a task the caller confirmed after a read-back reaches the daemon marked so; nothing else is', async (t) => {
    const h = await harness(t, { stub: false });
    await h.start();
    await h.post('/api/task', { callId: CALL_ID, task: 'Send Nastya the price list', confirmedByVoice: true });
    await h.post('/api/task', { callId: CALL_ID, task: 'Count the orders', confirmedByVoice: 'yes' });
    assert.equal(h.calls.submit[0].confirmedByVoice, true);
    assert.equal(h.calls.submit[1].confirmedByVoice, undefined);
    // The log shows whether read-backs reach the daemon, never the text.
    assert.deepEqual(h.logs.filter((l) => /\btask ref=.* submitted/.test(l)).map((l) => /confirmed=(\d)/.exec(l)?.[1]), ['1', '0']);
  });

  test('a call ends when the time the daemon gave it is up, and the page is told why', async (t) => {
    let clock = 1_700_000_000_000;
    const h = await harness(t, {
      now: () => clock,
      validateCall: () => ({ callId: CALL_ID, chatLabel: 'Ivan DM', callerName: 'Ivan', context: '', superseded: [], maxDurationS: 300 }),
    });
    await h.start();
    for (let minute = 1; minute <= 4; minute += 1) {
      clock += 60_000;
      assert.equal((await h.post('/api/call/ping', { callId: CALL_ID }).then(h.json)).status, 200, `minute ${minute}`);
    }
    clock += 60_000;
    const gone = await h.post('/api/call/ping', { callId: CALL_ID }).then(h.json);
    assert.deepEqual([gone.status, gone.body], [404, { error: 'ended', reason: 'time-limit' }]);
    assert.equal(h.calls.end.at(-1)?.reason, 'time-limit');
  });

  test('30 tasks per call; an unknown call or task is 404', async (t) => {
    const h = await harness(t, { stub: false });
    await h.start();
    for (let i = 0; i < 30; i += 1) assert.equal((await h.post('/api/task', { callId: CALL_ID, task: `t ${i}` })).status, 200);
    assert.equal((await h.post('/api/task', { callId: CALL_ID, task: 'one more' })).status, 429);
    assert.equal((await h.post('/api/task/status', { callId: CALL_ID, taskId: 't31' })).status, 404);
    assert.equal((await h.post('/api/task', { callId: 'OtherCallIdOtherCallId', task: 'x' })).status, 404);
  });
});

describe('call end and the transcript hand-over', () => {
  test('the page\'s end hands the call to the daemon once, with the reason', async (t) => {
    const h = await harness(t, { stub: false });
    await h.start();
    h.registry.get(CALL_ID).llm.total = 1;
    assert.deepEqual((await h.post('/api/call/end', { callId: CALL_ID }).then(h.json)).body, { ended: true });
    assert.deepEqual((await h.post('/api/call/end', { callId: CALL_ID }).then(h.json)).body, { ended: false });
    assert.deepEqual(h.calls.end, [{ callId: CALL_ID, transcript: '', reason: 'page-end' }]);
  });

  test('the log says what ended a call on the page: End, a closing WebView, a lost session', async (t) => {
    // Ivan's call on 0.62.1 ended at 51 s with "reason=page-end" and nothing
    // more: End, a hidden window and a dropped session looked the same.
    const h = await harness(t, { stub: false });
    await h.start();
    h.registry.get(CALL_ID).llm.total = 1;
    await h.post('/api/call/end', { callId: CALL_ID, trigger: 'pagehide' });
    assert.ok(h.logs.some((l) => /call end ref=AbCdEf reason=page-end trigger=pagehide tasks=0/.test(l)), h.logs.join('\n'));
    assert.deepEqual(h.calls.end, [{ callId: CALL_ID, transcript: '', reason: 'page-end' }], 'the daemon\'s reason is unchanged');
    // A trigger that is not a short word is not logged.
    const g = await harness(t, { stub: false });
    await g.start();
    g.registry.get(CALL_ID).llm.total = 1;
    await g.post('/api/call/end', { callId: CALL_ID, trigger: 'x y\nreason=forged' });
    assert.ok(g.logs.some((l) => /call end ref=AbCdEf reason=page-end tasks=0/.test(l)));
    assert.ok(!g.logs.some((l) => /forged/.test(l)));
  });

  test('a call the page ended before it ever talked is not-started, so its link works for the tap that follows', async (t) => {
    // The automatic start stands down to the orb when the WebView refuses
    // the microphone or audio before a tap; the start token is single-use.
    const h = await harness(t, { stub: false });
    await h.start();
    await h.post('/api/call/end', { callId: CALL_ID });
    assert.deepEqual(h.calls.end, [{ callId: CALL_ID, transcript: '', reason: 'not-started' }]);
    // A call that handed over a task did start.
    const g = await harness(t, { stub: false });
    await g.start();
    await g.post('/api/task', { callId: CALL_ID, task: 'x' });
    await g.post('/api/call/end', { callId: CALL_ID });
    assert.equal(g.calls.end[0].reason, 'page-end');
  });

  test('two minutes without a request ends the call; the page\'s heartbeat keeps a quiet call alive', async (t) => {
    // ElevenLabs asks the custom LLM only on turns, so a quiet caller must
    // not lose the call; a phone that killed the page stops the heartbeat.
    let clock = 1_000_000;
    const h = await harness(t, { stub: false, now: () => clock });
    await h.start();
    for (let i = 0; i < 6; i += 1) {
      clock += 30_000;
      assert.deepEqual((await h.post('/api/call/ping', { callId: CALL_ID }).then(h.json)).body, { ok: true });
    }
    h.registry.sweep();
    assert.equal(h.calls.end.length, 0);
    clock += 120_000;
    h.registry.sweep();
    assert.deepEqual(h.calls.end.map((e) => e.reason), ['idle']);
    assert.equal((await h.post('/api/call/ping', { callId: CALL_ID })).status, 404);
  });

  test('a transcript the chat\'s session could not take yet is handed over again, not lost', async (t) => {
    const answers = ['VOICE_CALL_END_JOB_FAILED', null];
    const h = await harness(t, {
      stub: false,
      daemon: { endCall: () => { const code = answers.shift(); if (code) throw Object.assign(new Error('x'), { code }); return { duplicate: false, jobSubmitted: true }; } },
    });
    await h.start();
    await h.post('/api/call/end', { callId: CALL_ID });
    await new Promise((r) => setImmediate(r));
    h.runTimers();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.end.length, 2);
    assert.ok(h.logs.some((l) => /call handed over ref=AbCdEf/.test(l)));
  });

  test('a transcript the session refused for good is not retried', async (t) => {
    const h = await harness(t, {
      stub: false,
      daemon: { endCall: () => { throw Object.assign(new Error('x'), { code: 'VOICE_CALL_END_JOB_REFUSED' }); } },
    });
    await h.start();
    await h.post('/api/call/end', { callId: CALL_ID });
    await new Promise((r) => setImmediate(r));
    h.runTimers();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.end.length, 1);
    assert.ok(h.logs.some((l) => /call hand-over failed ref=AbCdEf code=VOICE_CALL_END_JOB_REFUSED/.test(l)));
  });

  test('a hand-over that found the daemon away is retried with backoff; a refusal is final', async (t) => {
    let answers = ['DAEMON_UNAVAILABLE', 'DAEMON_UNAVAILABLE', null];
    const h = await harness(t, {
      stub: false,
      daemon: { endCall: () => { const code = answers.shift(); if (code) throw Object.assign(new Error('x'), { code }); return { duplicate: false, jobSubmitted: true }; } },
    });
    await h.start();
    h.registry.get(CALL_ID).llm.total = 1;
    await h.post('/api/call/end', { callId: CALL_ID });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.timers.filter((x) => !x.cleared && x.ms).map((x) => x.ms), [2_000]);
    h.runTimers();
    await new Promise((r) => setImmediate(r));
    h.runTimers();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.end.length, 3);
    assert.ok(h.logs.some((l) => /call handed over ref=AbCdEf reason=page-end/.test(l)));
    answers = ['VOICE_CALL_UNKNOWN'];
    const g = await harness(t, { stub: false, daemon: { endCall: () => { const code = answers.shift(); throw Object.assign(new Error('x'), { code }); } } });
    await g.start();
    await g.post('/api/call/end', { callId: CALL_ID });
    await new Promise((r) => setImmediate(r));
    assert.equal(g.timers.filter((x) => x.ms === 2_000).length, 0);
    assert.ok(g.logs.some((l) => /hand-over failed ref=AbCdEf code=VOICE_CALL_UNKNOWN/.test(l)));
  });
});
