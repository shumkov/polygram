/**
 * The talk service's line to the polygram daemon: the same Unix-socket IPC
 * the daemon serves to cron and hooks, one request per connection.
 *
 * The secret is read from the daemon's secret file, never from
 * POLYGRAM_IPC_SECRET: the daemon writes a fresh secret on every boot, so a
 * value captured at service start goes stale on the first daemon restart.
 * After an `auth` refusal the file is read again and the request retried
 * once.
 */

'use strict';

const fs = require('fs');
const ipc = require('../ipc/client');

const CALL_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_LABEL_CHARS = 200;
const CONNECT_TIMEOUT_MS = 3_000;
const CALL_TIMEOUT_MS = 10_000;

// `cause` is the underlying error's code (ENOENT, ECONNREFUSED,
// IPC_DIR_WRONG_MODE, a timeout), for the service log.
function daemonError(code, cause = null) {
  return Object.assign(new Error(`polygram daemon: ${code}`), { code, ...(cause ? { cause } : {}) });
}

/**
 * @param {object} opts
 * @param {string} opts.botName
 * @param {object} [opts.ipcOptions]  { cwd, env } for the IPC directory, as the daemon resolves it
 * @param {Function} [opts.call]      lib/ipc/client.js call
 * @param {Function} [opts.readFile]
 */
function createDaemonClient({ botName, ipcOptions, call = ipc.call, readFile = fs.readFileSync }) {
  let secret = null;
  const readSecret = () => {
    try { return String(readFile(ipc.secretPathFor(botName, ipcOptions), 'utf8')).trim() || null; } catch { return null; }
  };

  async function request(op, payload) {
    const send = () => call({
      path: ipc.socketPathFor(botName, ipcOptions), op, payload, secret,
      connectTimeoutMs: CONNECT_TIMEOUT_MS, callTimeoutMs: CALL_TIMEOUT_MS,
    });
    let res;
    try {
      if (secret === null) secret = readSecret();
      res = await send();
      if (res?.ok === false && res.error === 'auth') {
        secret = readSecret();
        res = await send();
      }
    } catch (err) {
      const cause = typeof err?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(err.code) ? err.code
        : /timeout/i.test(String(err?.message)) ? 'TIMEOUT' : 'UNKNOWN';
      throw daemonError('DAEMON_UNAVAILABLE', cause);
    }
    if (res?.ok === false && res.error === 'auth') throw daemonError('DAEMON_AUTH');
    return res;
  }

  /**
   * @returns {Promise<{ callId: string, chatLabel: string }>}
   * @throws an error whose code is the daemon's refusal code (VOICE_CALL_*),
   *   DAEMON_UNAVAILABLE, DAEMON_AUTH or DAEMON_BAD_RESPONSE
   */
  async function validateCall({ initData, startToken }) {
    const res = await request('call_validate', { initData, startToken });
    if (res?.ok !== true) {
      throw daemonError(typeof res?.code === 'string' && /^VOICE_CALL_[A-Z_]+$/.test(res.code) ? res.code : 'DAEMON_ERROR');
    }
    if (typeof res.callId !== 'string' || !CALL_ID.test(res.callId)) throw daemonError('DAEMON_BAD_RESPONSE');
    const chatLabel = typeof res.chatLabel === 'string' ? res.chatLabel.slice(0, MAX_LABEL_CHARS) : '';
    return { callId: res.callId, chatLabel };
  }

  return { validateCall };
}

module.exports = { createDaemonClient };
