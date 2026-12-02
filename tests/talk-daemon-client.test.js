'use strict';

// The talk service outlives daemon restarts, and the daemon writes a fresh
// IPC secret on every boot. These tests run the real IPC server and the
// daemon's real op set to show the client follows the secret file and maps
// refusals to their codes.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ipcServer = require('../lib/ipc/server');
const { createIpcHandlers } = require('../lib/ipc/handlers');
const { createDaemonClient } = require('../lib/talk/daemon-client');

const BOT = 'talkbot';
const silent = { log: () => {}, error: () => {} };

function fixture(t) {
  // Not under os.tmpdir(): the IPC directory refuses temporary locations.
  const root = path.join(__dirname, '..', `.t${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(root, { mode: 0o700 });
  const options = { cwd: root, env: {} };
  ipcServer.ensureRuntimeDirectory(options);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return options;
}

async function startDaemon(t, options, validate, ops = {}) {
  const secret = ipcServer.writeSecret(BOT, options);
  const server = await ipcServer.start({
    path: ipcServer.socketPathFor(BOT, options),
    secret,
    handlers: createIpcHandlers({ botName: BOT, voiceCalls: { validate, ...ops } }),
    logger: silent,
  });
  t.after(() => server.close());
  return server;
}

describe('talk daemon client', () => {
  test('call_validate reaches the daemon\'s op set and returns the call, its context and superseded keys', async (t) => {
    const options = fixture(t);
    const seen = [];
    await startDaemon(t, options, (input) => {
      seen.push(input);
      return { callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'Ivan DM', callerName: 'Ivan', context: '[x] Ivan: hi', superseded: ['OldKeyOldKeyOldKeyOldK', 'bad key', 7] };
    });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    assert.deepEqual(await client.validateCall({ initData: 'i', startToken: 's' }), {
      callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'Ivan DM', callerName: 'Ivan', context: '[x] Ivan: hi', superseded: ['OldKeyOldKeyOldKeyOldK'], silenceEndS: 600, maxDurationS: 3600,
      place: { kind: 'private', label: 'Ivan DM', role: null },
      roles: [],
      engine: 'elevenlabs',
    });
    assert.deepEqual(seen, [{ initData: 'i', startToken: 's' }]);
  });

  // Ivan, 2026-12-02: the call screen's chat button. Only a t.me link to a
  // bot chat or a supergroup topic passes; anything else is dropped.
  test('the call\'s chat link passes only as a t.me link to a bot chat or a supergroup topic', async (t) => {
    const options = fixture(t);
    let link = null;
    await startDaemon(t, options, () => ({ callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'L', callerName: 'I', context: '', superseded: [], chatLink: link }));
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    // A topic, a message in a chat (a forum's General), a message in a topic.
    for (const good of ['https://t.me/shumobot', 'https://t.me/c/3369922517/24', 'https://t.me/c/4462674958/812', 'https://t.me/c/3369922517/24/9001']) {
      link = good;
      assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).chatLink, good);
    }
    for (const bad of ['https://evil.example/c/1/2', 'http://t.me/shumobot', 'https://t.me/c/1/2?x=y', 'https://t.me/c/1/2/3/4', 'https://t.me/c/1', 'https://t.me/+invite', 'javascript:alert(1)', 7, null]) {
      link = bad;
      assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).chatLink, undefined, String(bad));
    }
  });

  // The talker speaks for the place; a daemon from before places sends
  // none, and its calls were all in private chats.
  // The daemon has recorded the call (and used its link) by the time the
  // place arrives: an odd place only changes the talker's wording, to the
  // more careful one, never refuses the call.
  test('the roles a call may ask come through: valid names only, about and label capped, 24 at most', async (t) => {
    const options = fixture(t);
    let answer = null;
    await startDaemon(t, options, () => ({ callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'Ivan DM', callerName: 'Ivan', context: '', superseded: [], ...answer }));
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    answer = { roles: [
      { name: 'ops', about: 'Operations', label: 'UMI management · ops', extra: 'dropped' },
      { name: 'Bad Name', about: 'x', label: 'y' },
      { name: 'finance', about: 'a'.repeat(400), label: 'b'.repeat(400) },
      'junk',
      ...Array.from({ length: 30 }, (_, i) => ({ name: `r${i}`, about: '', label: '' })),
    ] };
    const { roles } = await client.validateCall({ initData: 'i', startToken: 's' });
    assert.deepEqual(roles[0], { name: 'ops', about: 'Operations', label: 'UMI management · ops' });
    assert.equal(roles[1].name, 'finance');
    assert.ok(roles[1].about.length <= 160 && roles[1].label.length <= 200);
    assert.equal(roles.length, 24);
    answer = {};
    assert.deepEqual((await client.validateCall({ initData: 'i', startToken: 's' })).roles, [], 'a daemon from before roles sends none');
  });

  test('the place comes through: its kind, label and role; a malformed one falls back instead of refusing', async (t) => {
    const options = fixture(t);
    let answer = null;
    await startDaemon(t, options, () => ({ callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'UMI markebot · Instagram', callerName: 'Dina', context: '', superseded: [], ...answer }));
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    answer = { place: { kind: 'topic', label: 'UMI markebot · Instagram', role: { name: 'instagram', about: 'Instagram organic', extra: 'dropped' } } };
    assert.deepEqual((await client.validateCall({ initData: 'i', startToken: 's' })).place,
      { kind: 'topic', label: 'UMI markebot · Instagram', role: { name: 'instagram', about: 'Instagram organic' } });
    answer = {};
    assert.deepEqual((await client.validateCall({ initData: 'i', startToken: 's' })).place, { kind: 'private', label: 'UMI markebot · Instagram', role: null });
    answer = { place: { kind: 'topic', label: 'x', role: { name: `r${'x'.repeat(100)}`, about: 'Long' } } };
    assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).place.role.name.length, 101, 'a mailbox role name has no length limit');
    for (const [place, expected] of [
      [{ kind: 'channel', label: 'x', role: null }, { kind: 'group', label: 'x', role: null }],
      [{ kind: 'topic', label: 'x', role: { name: 'Bad Name', about: '' } }, { kind: 'topic', label: 'x', role: null }],
      ['topic', { kind: 'group', label: 'UMI markebot · Instagram', role: null }],
    ]) {
      answer = { place };
      assert.deepEqual((await client.validateCall({ initData: 'i', startToken: 's' })).place, expected, JSON.stringify(place));
    }
  });

  test('the voice engine and its settings come through; a malformed engine answer is DAEMON_BAD_RESPONSE', async (t) => {
    const options = fixture(t);
    let answer = null;
    await startDaemon(t, options, () => ({ callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'Ivan DM', callerName: 'Ivan', context: '', superseded: [], ...answer }));
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    answer = { engine: 'openai', openai: { voice: 'marin', idleTimeoutS: 60, extra: 'dropped' } };
    const out = await client.validateCall({ initData: 'i', startToken: 's' });
    assert.equal(out.engine, 'openai');
    assert.deepEqual(out.openai, { voice: 'marin', idleTimeoutS: 60 });
    // null: wake on speech and never pause (the default).
    answer = { engine: 'openai', openai: { voice: 'marin', idleTimeoutS: null } };
    assert.deepEqual((await client.validateCall({ initData: 'i', startToken: 's' })).openai, { voice: 'marin', idleTimeoutS: null });
    // The silence end: the daemon's value, 600 when it sends none, 0 off.
    assert.equal(out.silenceEndS, 600);
    for (const silenceEndS of [0, 60, 900, 3600]) {
      answer = { silenceEndS };
      assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).silenceEndS, silenceEndS);
    }
    // How long the call may last: the daemon's value (a minute cap can make
    // it shorter than an hour), an hour when it sends none.
    answer = {};
    assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).maxDurationS, 3600);
    for (const maxDurationS of [120, 600, 3600]) {
      answer = { maxDurationS };
      assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).maxDurationS, maxDurationS);
    }
    for (const maxDurationS of [119, 3601, 0, '600', 1.5, null]) {
      answer = { maxDurationS };
      await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'DAEMON_BAD_RESPONSE', String(maxDurationS));
    }
    for (const silenceEndS of [59, 3601, -1, '600', 1.5, null]) {
      answer = { silenceEndS };
      await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'DAEMON_BAD_RESPONSE', String(silenceEndS));
    }
    for (const bad of [
      { engine: 'gpt' },
      { engine: 'openai' },
      { engine: 'openai', openai: { voice: 'Marin!', idleTimeoutS: 60 } },
      { engine: 'openai', openai: { voice: 'marin', idleTimeoutS: 61 } },
    ]) {
      answer = bad;
      await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'DAEMON_BAD_RESPONSE', JSON.stringify(bad));
    }
  });

  test('call_submit, call_status and call_end pass only their own fields and map the answers', async (t) => {
    const options = fixture(t);
    const seen = [];
    await startDaemon(t, options, () => ({}), {
      submit: (input) => { seen.push(['submit', input]); return { taskId: input.taskId, duplicate: false }; },
      status: (input) => { seen.push(['status', input]); return input.taskId === 't1' ? { state: 'done', result: 'Twelve orders.' } : { state: 'lost' }; },
      end: (input) => { seen.push(['end', input]); return { ended: true, jobSubmitted: true }; },
    });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    const callId = 'AbCdEfGhIjKlMnOpQrStUv';
    assert.deepEqual(await client.submitTask({ callId, taskId: 't1', task: 'orders' }), { taskId: 't1' });
    assert.deepEqual(await client.taskStatus({ callId, taskId: 't1' }), { state: 'done', result: 'Twelve orders.' });
    assert.deepEqual(await client.taskStatus({ callId, taskId: 't2' }), { state: 'lost' });
    assert.deepEqual(await client.endCall({ callId, transcript: 'Ivan: hi', reason: 'page-end' }), { duplicate: false, jobSubmitted: true });
    assert.deepEqual(await client.submitTask({ callId, taskId: 't2', task: 'Send it', confirmedByVoice: true }), { taskId: 't2' });
    assert.deepEqual(await client.submitTask({ callId, taskId: 't3', task: 'Plan?', role: 'ops' }), { taskId: 't3' });
    assert.deepEqual(seen, [
      ['submit', { callId, taskId: 't1', task: 'orders' }],
      ['status', { callId, taskId: 't1' }],
      ['status', { callId, taskId: 't2' }],
      ['end', { callId, transcript: 'Ivan: hi', reason: 'page-end' }],
      ['submit', { callId, taskId: 't2', task: 'Send it', confirmedByVoice: true }],
      ['submit', { callId, taskId: 't3', task: 'Plan?', role: 'ops' }],
    ]);
  });

  test('a pending task\'s progress passes only as a short plain label and whole seconds', async (t) => {
    // The page is public: whatever the daemon says beyond its fixed labels
    // (a path, a command, a long text) is dropped here, not shown.
    const options = fixture(t);
    let progress = null;
    await startDaemon(t, options, () => ({}), {
      submit: () => ({ taskId: 't1' }),
      status: () => ({ state: 'pending', progress }),
      end: () => ({}),
    });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    const callId = 'AbCdEfGhIjKlMnOpQrStUv';
    progress = { label: 'Reading files', elapsedS: 12, extra: 'dropped' };
    assert.deepEqual(await client.taskStatus({ callId, taskId: 't1' }), { state: 'pending', progress: { label: 'Reading files', elapsedS: 12 } });
    progress = { label: 'Thinking…', elapsedS: 0 };
    assert.deepEqual((await client.taskStatus({ callId, taskId: 't1' })).progress, { label: 'Thinking…', elapsedS: 0 });
    for (const bad of [
      { label: 'Reading /home/shumabit/.ssh', elapsedS: 1 }, { label: 'rm -rf /', elapsedS: 1 }, { label: 'x'.repeat(41), elapsedS: 1 },
      { label: 'Reading files', elapsedS: -1 }, { label: 'Reading files', elapsedS: 1.5 }, { label: 'Reading files', elapsedS: 90_000 },
      { label: 42, elapsedS: 1 }, 'Reading files', null,
      // Plain words, but not one of the daemon's labels: the text of a turn
      // shaped like a label must not reach the page either.
      { label: 'Checking Ivan\'s bank account', elapsedS: 1 }, { label: 'Reading files…', elapsedS: 1 },
    ]) {
      progress = bad;
      assert.deepEqual(await client.taskStatus({ callId, taskId: 't1' }), { state: 'pending' }, JSON.stringify(bad));
    }
  });

  // Ivan's call on 0.71.0: queued tasks read as lost. A pending task says
  // whether it runs or waits, and where in its session's queue.
  test('a pending task\'s phase and queue position pass only in their known shapes', async (t) => {
    const options = fixture(t);
    let reply = null;
    await startDaemon(t, options, () => ({}), {
      submit: () => ({ taskId: 't1' }),
      status: () => reply,
      end: () => ({}),
    });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    const callId = 'AbCdEfGhIjKlMnOpQrStUv';
    const waiting = { label: 'Waiting to start', elapsedS: 3 };
    reply = { state: 'pending', phase: 'queued', position: 3, progress: waiting };
    assert.deepEqual(await client.taskStatus({ callId, taskId: 't1' }), { state: 'pending', phase: 'queued', position: 3, progress: waiting });
    reply = { state: 'pending', phase: 'running', position: 2 };
    assert.deepEqual(await client.taskStatus({ callId, taskId: 't1' }), { state: 'pending', phase: 'running' }, 'a running task has no place in the queue');
    for (const [phase, position] of [['queued', 0], ['queued', 1.5], ['queued', 1001], ['queued', '2'], ['later', 2]]) {
      reply = { state: 'pending', phase, position };
      const got = await client.taskStatus({ callId, taskId: 't1' });
      assert.equal(got.position, undefined, JSON.stringify(reply));
      if (phase !== 'queued') assert.equal(got.phase, undefined);
    }
  });

  test('an unknown task state or a malformed task id is DAEMON_BAD_RESPONSE; a refusal keeps its code', async (t) => {
    const options = fixture(t);
    await startDaemon(t, options, () => ({}), {
      submit: () => ({ taskId: 'task-1' }),
      status: () => ({ state: 'maybe' }),
      end: () => { throw Object.assign(new Error('The transcript must be a string of at most 200 KB'), { code: 'VOICE_CALL_BAD_TRANSCRIPT' }); },
    });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    const callId = 'AbCdEfGhIjKlMnOpQrStUv';
    await assert.rejects(client.submitTask({ callId, taskId: 't1', task: 'x' }), (err) => err.code === 'DAEMON_BAD_RESPONSE');
    await assert.rejects(client.taskStatus({ callId, taskId: 't1' }), (err) => err.code === 'DAEMON_BAD_RESPONSE');
    await assert.rejects(client.endCall({ callId, transcript: '', reason: 'idle' }), (err) => err.code === 'VOICE_CALL_BAD_TRANSCRIPT');
  });

  test('after a daemon restart with a new secret the client re-reads the file and succeeds', async (t) => {
    const options = fixture(t);
    const ok = () => ({ callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'L' });
    const first = await startDaemon(t, options, ok);
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    await client.validateCall({ initData: 'i', startToken: 's' });
    await first.close();
    await startDaemon(t, options, ok);
    assert.equal((await client.validateCall({ initData: 'i', startToken: 's' })).callId, 'AbCdEfGhIjKlMnOpQrStUv');
  });

  test('a daemon refusal surfaces as its VOICE_CALL_* code', async (t) => {
    const options = fixture(t);
    await startDaemon(t, options, () => { throw Object.assign(new Error('Start token has expired'), { code: 'VOICE_CALL_TOKEN_EXPIRED' }); });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'VOICE_CALL_TOKEN_EXPIRED');
  });

  test('no daemon listening is DAEMON_UNAVAILABLE; a malformed answer is DAEMON_BAD_RESPONSE', async (t) => {
    const options = fixture(t);
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'DAEMON_UNAVAILABLE' && err.cause === 'ENOENT');
    await startDaemon(t, options, () => ({ callId: 'short', chatLabel: 'L' }));
    await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'DAEMON_BAD_RESPONSE');
  });

  test('a secret that still does not match after re-reading is DAEMON_AUTH, after one retry', async (t) => {
    const calls = [];
    const client = createDaemonClient({
      botName: BOT,
      ipcOptions: fixture(t),
      call: async (req) => { calls.push(req.secret); return { ok: false, error: 'auth' }; },
      readFile: () => 'stale',
    });
    await assert.rejects(client.validateCall({ initData: 'i', startToken: 's' }), (err) => err.code === 'DAEMON_AUTH');
    assert.deepEqual(calls, ['stale', 'stale']);
  });
});
