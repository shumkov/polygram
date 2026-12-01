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
const { PROGRESS_LABELS } = require('../voice-call/progress');
const { DEFAULT_SILENCE_END_S } = require('../voice-call/engine');
const { FIRST_NAME_TOKEN, MAX_KNOWN_SPEAKERS } = require('../voice-call/speakers');

const CALL_ID = /^[A-Za-z0-9_-]{22}$/;
const TASK_ID = /^t[1-9]\d{0,5}$/;
const MAX_DURATION_S = 3600;
const PLACE_KINDS = Object.freeze(['private', 'group', 'topic']);
// A mailbox role name (lib/mailbox/rules.js ROLE_ID; no length limit there)
// and its about line's limit.
const ROLE_NAME = /^[a-z][a-z0-9_-]*$/;
const MAX_ROLE_NAME_CHARS = 200;
const MAX_ABOUT_CHARS = 300;
const MAX_LABEL_CHARS = 200;
const MAX_NAME_CHARS = 64;
const MAX_CONTEXT_CHARS = 32 * 1024;
const MAX_RESULT_CHARS = 4000;
const MAX_SUPERSEDED = 16;
const VOICE = /^[a-z][a-z0-9_-]{0,63}$/;
const CONNECT_TIMEOUT_MS = 3_000;
const CALL_TIMEOUT_MS = 10_000;

// `cause` is the underlying error's code (ENOENT, ECONNREFUSED,
// IPC_DIR_WRONG_MODE, a timeout), for the service log.
function daemonError(code, cause = null) {
  return Object.assign(new Error(`polygram daemon: ${code}`), { code, ...(cause ? { cause } : {}) });
}

// What the page may show of a task's progress: one of the daemon's fixed
// labels and whole seconds up to a day.
const LABELS = new Set(Object.values(PROGRESS_LABELS));
function progressOf(p) {
  if (!p || typeof p !== 'object' || typeof p.label !== 'string' || !LABELS.has(p.label)) return null;
  if (!Number.isInteger(p.elapsedS) || p.elapsedS < 0 || p.elapsedS > 86_400) return null;
  return { label: p.label, elapsedS: p.elapsedS };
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

  async function request(op, payload, { callTimeoutMs = CALL_TIMEOUT_MS } = {}) {
    const send = () => call({
      path: ipc.socketPathFor(botName, ipcOptions), op, payload, secret,
      connectTimeoutMs: CONNECT_TIMEOUT_MS, callTimeoutMs,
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

  const refused = (res) => daemonError(typeof res?.code === 'string' && /^VOICE_CALL_[A-Z_]+$/.test(res.code) ? res.code : 'DAEMON_ERROR');
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

  // The voice engine the daemon chose; a daemon from before engines were
  // switchable sends none, which is ElevenLabs.
  function engineOf(res) {
    if (res.engine === undefined || res.engine === 'elevenlabs') return { engine: 'elevenlabs' };
    const settings = res.openai;
    if (res.engine !== 'openai' || !settings || typeof settings.voice !== 'string' || !VOICE.test(settings.voice)
      || !Number.isInteger(settings.idleTimeoutS) || settings.idleTimeoutS < 0 || settings.idleTimeoutS > 60) {
      throw daemonError('DAEMON_BAD_RESPONSE');
    }
    return { engine: 'openai', openai: { voice: settings.voice, idleTimeoutS: settings.idleTimeoutS } };
  }

  // How long the call may be silent before it ends (0: never); a daemon from
  // before the setting sends none, which is the default.
  function silenceEndOf(res) {
    if (res.silenceEndS === undefined) return DEFAULT_SILENCE_END_S;
    const s = res.silenceEndS;
    if (!Number.isInteger(s) || (s !== 0 && (s < 60 || s > 3600))) throw daemonError('DAEMON_BAD_RESPONSE');
    return s;
  }

  // How long the call may last: an hour, or less when a minute cap leaves
  // less (the daemon refuses under two minutes); a daemon from before the
  // caps sends none, which is the hour.
  function maxDurationOf(res) {
    if (res.maxDurationS === undefined) return MAX_DURATION_S;
    const s = res.maxDurationS;
    if (!Number.isInteger(s) || s < 120 || s > MAX_DURATION_S) throw daemonError('DAEMON_BAD_RESPONSE');
    return s;
  }

  // Where the call is, for the talker: a private chat, a group or a topic,
  // and the mailbox role whose session it is. A daemon from before places
  // sends none, and its calls were all in private chats. The daemon has
  // recorded the call by now, so an odd place never refuses it: an unknown
  // kind reads as a group (the talker then says others see the answers),
  // an odd role as none.
  function placeOf(res, chatLabel) {
    if (res.place === undefined) return { kind: 'private', label: chatLabel, role: null };
    const p = res.place && typeof res.place === 'object' ? res.place : {};
    const kind = PLACE_KINDS.includes(p.kind) ? p.kind : 'group';
    const role = p.role && typeof p.role === 'object' && typeof p.role.name === 'string' && ROLE_NAME.test(p.role.name)
      ? { name: p.role.name.slice(0, MAX_ROLE_NAME_CHARS), about: text(p.role.about, MAX_ABOUT_CHARS) } : null;
    return { kind, label: text(p.label, MAX_LABEL_CHARS) || chatLabel, role };
  }

  function knownSpeakersOf(res) {
    if (!Array.isArray(res.knownSpeakers)) return [];
    const out = [];
    const seen = new Set();
    for (const item of res.knownSpeakers) {
      if (out.length >= MAX_KNOWN_SPEAKERS) break;
      if (typeof item !== 'string') continue;
      const clean = item.trim();
      if (!FIRST_NAME_TOKEN.test(clean)) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  }

  /**
   * @returns {Promise<{ callId: string, chatLabel: string, callerName: string, context: string, superseded: string[],
   *   silenceEndS: number, maxDurationS: number, knownSpeakers: string[],
   *   place: { kind: string, label: string, role: ?{ name: string, about: string } },
   *   engine: 'elevenlabs'|'openai', openai?: { voice: string, idleTimeoutS: number } }>}
   * @throws an error whose code is the daemon's refusal code (VOICE_CALL_*),
   *   DAEMON_UNAVAILABLE, DAEMON_AUTH or DAEMON_BAD_RESPONSE
   */
  async function validateCall({ initData, startToken }) {
    const res = await request('call_validate', { initData, startToken });
    if (res?.ok !== true) throw refused(res);
    if (typeof res.callId !== 'string' || !CALL_ID.test(res.callId)) throw daemonError('DAEMON_BAD_RESPONSE');
    const superseded = Array.isArray(res.superseded)
      ? res.superseded.filter((id) => typeof id === 'string' && CALL_ID.test(id)).slice(0, MAX_SUPERSEDED) : [];
    const knownSpeakers = knownSpeakersOf(res);
    return {
      callId: res.callId,
      chatLabel: text(res.chatLabel, MAX_LABEL_CHARS),
      callerName: text(res.callerName, MAX_NAME_CHARS),
      context: text(res.context, MAX_CONTEXT_CHARS),
      superseded,
      silenceEndS: silenceEndOf(res),
      maxDurationS: maxDurationOf(res),
      ...(knownSpeakers.length ? { knownSpeakers } : {}),
      place: placeOf(res, text(res.chatLabel, MAX_LABEL_CHARS)),
      ...engineOf(res),
    };
  }

  /** @returns {Promise<{ taskId: string }>} */
  async function submitTask({ callId, taskId, task, confirmedByVoice = false, speaker } = {}) {
    const res = await request('call_submit', {
      callId, taskId, task,
      ...(confirmedByVoice === true ? { confirmedByVoice: true } : {}),
      ...(speaker !== undefined ? { speaker } : {}),
    });
    if (res?.ok !== true) throw refused(res);
    if (typeof res.taskId !== 'string' || !TASK_ID.test(res.taskId)) throw daemonError('DAEMON_BAD_RESPONSE');
    return { taskId: res.taskId };
  }

  /**
   * A pending task may carry its progress (a label from the daemon's fixed
   * list and whole seconds); one of any other shape is dropped.
   * @returns {Promise<{ state: 'pending'|'done'|'failed'|'lost', result?: string, progress?: { label: string, elapsedS: number } }>}
   */
  async function taskStatus({ callId, taskId }) {
    const res = await request('call_status', { callId, taskId });
    if (res?.ok !== true) throw refused(res);
    if (res.state === 'done') return { state: 'done', result: text(res.result, MAX_RESULT_CHARS) };
    if (res.state === 'pending') {
      const progress = progressOf(res.progress);
      return progress ? { state: 'pending', progress } : { state: 'pending' };
    }
    if (res.state === 'failed' || res.state === 'lost') return { state: res.state };
    throw daemonError('DAEMON_BAD_RESPONSE');
  }

  /** @returns {Promise<{ duplicate: boolean, jobSubmitted: boolean }>} */
  async function endCall({ callId, transcript, reason }) {
    const res = await request('call_end', { callId, transcript, reason });
    if (res?.ok !== true) throw refused(res);
    return { duplicate: res.duplicate === true, jobSubmitted: res.jobSubmitted === true };
  }

  return { validateCall, submitTask, taskStatus, endCall };
}

module.exports = { createDaemonClient };
