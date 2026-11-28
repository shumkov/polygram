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

async function startDaemon(t, options, validate) {
  const secret = ipcServer.writeSecret(BOT, options);
  const server = await ipcServer.start({
    path: ipcServer.socketPathFor(BOT, options),
    secret,
    handlers: createIpcHandlers({ botName: BOT, voiceCalls: { validate } }),
    logger: silent,
  });
  t.after(() => server.close());
  return server;
}

describe('talk daemon client', () => {
  test('call_validate reaches the daemon\'s op set and returns callId and chatLabel', async (t) => {
    const options = fixture(t);
    const seen = [];
    await startDaemon(t, options, (input) => { seen.push(input); return { callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'Ivan DM' }; });
    const client = createDaemonClient({ botName: BOT, ipcOptions: options });
    assert.deepEqual(await client.validateCall({ initData: 'i', startToken: 's' }), { callId: 'AbCdEfGhIjKlMnOpQrStUv', chatLabel: 'Ivan DM' });
    assert.deepEqual(seen, [{ initData: 'i', startToken: 's' }]);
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
