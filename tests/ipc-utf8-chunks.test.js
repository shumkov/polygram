'use strict';

// A voice call's transcript (call_end) is hundreds of KB of Russian text in
// one IPC request, and a call's context comes back in one answer. A socket
// delivers that in chunks, and a two-byte character can be split between
// two of them. Decoding each chunk on its own turns both halves into U+FFFD,
// which would then be posted to the chat.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ipcServer = require('../lib/ipc/server');
const ipcClient = require('../lib/ipc/client');

test('a large non-ASCII request and answer cross the IPC socket intact', async (t) => {
  // Not under os.tmpdir(): the IPC directory refuses temporary locations.
  const root = path.join(__dirname, '..', `.u${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(root, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { cwd: root, env: {} };
  ipcServer.ensureRuntimeDirectory(options);
  const secret = ipcServer.writeSecret('utf8bot', options);
  const seen = [];
  const server = await ipcServer.start({
    path: ipcServer.socketPathFor('utf8bot', options),
    secret,
    handlers: { echo: async (req) => { seen.push(req.text); return { text: req.text }; } },
    logger: { log() {}, error() {} },
  });
  t.after(() => server.close());
  // An odd-length ASCII prefix shifts every two-byte character so that some
  // land across chunk boundaries.
  const text = `x${'Двенадцать заказов, два не оплачены. '.repeat(12_000)}`;
  const res = await ipcClient.call({ path: ipcServer.socketPathFor('utf8bot', options), op: 'echo', payload: { text }, secret, callTimeoutMs: 20_000 });
  assert.equal(seen[0].length, text.length);
  assert.ok(!seen[0].includes('�'), 'the request arrived intact');
  assert.equal(seen[0], text);
  assert.ok(res.ok);
  assert.ok(!res.text.includes('�'), 'the answer arrived intact');
  assert.equal(res.text, text);
});
