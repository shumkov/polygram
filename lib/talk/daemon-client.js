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
// The roles a call may ask (lib/voice-call/service.js rolesFor).
const MAX_ROLES = 24;
const MAX_ROLE_ABOUT_CHARS = 160;
const VOICE = /^[a-z][a-z0-9_-]{0,63}$/;
const CONNECT_TIMEOUT_MS = 3_000;
const CALL_TIMEOUT_MS = 10_000;

// `cause` is the underlying error's code (ENOENT, ECONNREFUSED,
// IPC_DIR_WRONG_MODE, a timeout), for the service log.
function daemonError(code, cause = null) {
  return Object.assign(new Error(`polygram daemon: ${code}`), { code, ...(cause ? { cause } : {}) });
}

// A bot chat, or a supergroup's topic, message (a forum's General) or
// message in a topic.
const CHAT_LINK = /^https:\/\/t\.me\/(?:[A-Za-z0-9_]{5,32}|c\/\d{1,20}\/\d{1,12}(?:\/\d{1,12})?)$/;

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

  const refused = (res) => daemonError(typeof res?.code === 'string' && /^(?:VOICE_CALL|MEET)_[A-Z_]+$/.test(res.code) ? res.code : 'DAEMON_ERROR');
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

  // The voice engine the daemon chose; a daemon from before engines were
  // switchable sends none, which is ElevenLabs.
  function engineOf(res) {
    if (res.engine === undefined || res.engine === 'elevenlabs') return { engine: 'elevenlabs' };
    const settings = res.openai;
    if (res.engine !== 'openai' || !settings || typeof settings.voice !== 'string' || !VOICE.test(settings.voice)
      || (settings.idleTimeoutS !== null
        && (!Number.isInteger(settings.idleTimeoutS) || settings.idleTimeoutS < 0 || settings.idleTimeoutS > 60))) {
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

  /**
   * @returns {Promise<{ callId: string, chatLabel: string, callerName: string, context: string, superseded: string[],
   *   silenceEndS: number, maxDurationS: number, place: { kind: string, label: string, role: ?{ name: string, about: string } },
   *   engine: 'elevenlabs'|'openai', openai?: { voice: string, idleTimeoutS: number } }>}
   * @throws an error whose code is the daemon's refusal code (VOICE_CALL_*),
   *   DAEMON_UNAVAILABLE, DAEMON_AUTH or DAEMON_BAD_RESPONSE
   */
  // The roles a call may ask; a daemon from before roles sends none, and a
  // malformed entry is dropped.
  function rolesOf(res) {
    if (!Array.isArray(res.roles)) return [];
    const out = [];
    for (const r of res.roles) {
      if (out.length >= MAX_ROLES) break;
      if (!r || typeof r !== 'object' || typeof r.name !== 'string' || r.name.length > MAX_ROLE_NAME_CHARS || !ROLE_NAME.test(r.name)) continue;
      out.push({ name: r.name, about: text(r.about, MAX_ROLE_ABOUT_CHARS), label: text(r.label, MAX_LABEL_CHARS) });
    }
    return out;
  }

  async function validateCall({ initData, startToken }) {
    const res = await request('call_validate', { initData, startToken });
    if (res?.ok !== true) throw refused(res);
    if (typeof res.callId !== 'string' || !CALL_ID.test(res.callId)) throw daemonError('DAEMON_BAD_RESPONSE');
    const superseded = Array.isArray(res.superseded)
      ? res.superseded.filter((id) => typeof id === 'string' && CALL_ID.test(id)).slice(0, MAX_SUPERSEDED) : [];
    return {
      callId: res.callId,
      chatLabel: text(res.chatLabel, MAX_LABEL_CHARS),
      callerName: text(res.callerName, MAX_NAME_CHARS),
      context: text(res.context, MAX_CONTEXT_CHARS),
      superseded,
      silenceEndS: silenceEndOf(res),
      maxDurationS: maxDurationOf(res),
      place: placeOf(res, text(res.chatLabel, MAX_LABEL_CHARS)),
      roles: rolesOf(res),
      ...engineOf(res),
      // The call's chat, for the screen's chat button: a bot chat or a
      // supergroup topic on t.me, nothing else.
      ...(typeof res.chatLink === 'string' && CHAT_LINK.test(res.chatLink) ? { chatLink: res.chatLink } : {}),
    };
  }

  /** @returns {Promise<{ taskId: string }>} */
  async function submitTask({ callId, taskId, task, confirmedByVoice = false, role = null }) {
    const res = await request('call_submit', {
      callId, taskId, task, ...(confirmedByVoice === true ? { confirmedByVoice: true } : {}), ...(typeof role === 'string' && role ? { role } : {}),
    });
    if (res?.ok !== true) throw refused(res);
    if (typeof res.taskId !== 'string' || !TASK_ID.test(res.taskId)) throw daemonError('DAEMON_BAD_RESPONSE');
    return { taskId: res.taskId };
  }

  /**
   * A pending task may carry its progress (a label from the daemon's fixed
   * list and whole seconds), its phase (queued or running) and, when
   * queued, its place in its session's queue (1 runs next); any other shape
   * is dropped.
   * @returns {Promise<{ state: 'pending'|'done'|'failed'|'lost', result?: string, phase?: 'queued'|'running', position?: number,
   *   progress?: { label: string, elapsedS: number } }>}
   */
  async function taskStatus({ callId, taskId }) {
    const res = await request('call_status', { callId, taskId });
    if (res?.ok !== true) throw refused(res);
    if (res.state === 'done') return { state: 'done', result: text(res.result, MAX_RESULT_CHARS) };
    if (res.state === 'pending') {
      const out = { state: 'pending' };
      if (res.phase === 'queued' || res.phase === 'running') out.phase = res.phase;
      if (out.phase === 'queued' && Number.isInteger(res.position) && res.position >= 1 && res.position <= 1000) out.position = res.position;
      const progress = progressOf(res.progress);
      if (progress) out.progress = progress;
      return out;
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

  // Google Meet bots (lib/voice-call/meet.js on the daemon's side).
  const REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;
  const MEET_LINK = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
  const BOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const MEET_MODES = new Set(['chat', 'listen', 'talk']);
  const MAX_MEET_ITEMS = 32;
  const listOf = (value) => (Array.isArray(value) ? value.slice(0, MAX_MEET_ITEMS) : []);

  /**
   * What the talk service must do: requests to join, modes of the running
   * meetings, bots to send away. Items of any other shape are dropped.
   * @returns {Promise<{ requests: { requestId: string, link: string }[], active: { requestId: string, mode: string }[],
   *   stops: { requestId: string, botId: ?string }[] }>}
   */
  async function meetPoll() {
    const res = await request('meet_poll', {});
    if (res?.ok !== true) throw refused(res);
    const okId = (item) => item && typeof item.requestId === 'string' && REQUEST_ID.test(item.requestId);
    return {
      requests: listOf(res.requests).filter((r) => okId(r) && typeof r.link === 'string' && MEET_LINK.test(r.link))
        .map((r) => ({ requestId: r.requestId, link: r.link })),
      active: listOf(res.active).filter((a) => okId(a) && MEET_MODES.has(a.mode)).map((a) => ({ requestId: a.requestId, mode: a.mode })),
      stops: listOf(res.stops).filter(okId)
        .map((s) => ({ requestId: s.requestId, botId: typeof s.botId === 'string' && BOT_ID.test(s.botId) ? s.botId : null })),
    };
  }

  /**
   * The one-time hand-over of a requested meeting: its callId and what the
   * service needs to run it. A meeting always speaks with GPT-Live.
   */
  async function meetClaim({ requestId }) {
    const res = await request('meet_claim', { requestId });
    if (res?.ok !== true) throw refused(res);
    if (typeof res.callId !== 'string' || !CALL_ID.test(res.callId)) throw daemonError('DAEMON_BAD_RESPONSE');
    if (typeof res.link !== 'string' || !MEET_LINK.test(res.link) || !MEET_MODES.has(res.mode)) throw daemonError('DAEMON_BAD_RESPONSE');
    const engine = engineOf(res);
    if (engine.engine !== 'openai') throw daemonError('DAEMON_BAD_RESPONSE');
    const chatLabel = text(res.chatLabel, MAX_LABEL_CHARS);
    return {
      callId: res.callId,
      link: res.link,
      mode: res.mode,
      modeLocked: res.modeLocked === true,
      tasksAllowed: res.tasksAllowed === true,
      chatLabel,
      callerName: text(res.callerName, MAX_NAME_CHARS),
      context: text(res.context, MAX_CONTEXT_CHARS),
      place: placeOf(res, chatLabel),
      roles: rolesOf(res),
      silenceEndS: silenceEndOf(res),
      maxDurationS: maxDurationOf(res),
      ...engine,
    };
  }

  /** Records a claimed meeting's Recall bot. */
  async function meetUpdate({ callId, botId }) {
    const res = await request('meet_update', { callId, botId });
    if (res?.ok !== true) throw refused(res);
    return { recorded: res.recorded === true };
  }

  /** Stores a mode switched inside the meeting. */
  async function meetMode({ callId, mode }) {
    const res = await request('meet_mode', { callId, mode });
    if (res?.ok !== true) throw refused(res);
    return { stored: res.stored === true };
  }

  /** A calendar event the bot's account is invited to. */
  async function meetRequest({ eventKey, link, organizerEmail, verified = false }) {
    const res = await request('meet_request', { eventKey, link, organizerEmail, verified: verified === true });
    if (res?.ok !== true) throw refused(res);
    return { requestId: typeof res.requestId === 'string' && REQUEST_ID.test(res.requestId) ? res.requestId : null, duplicate: res.duplicate === true };
  }

  return { validateCall, submitTask, taskStatus, endCall, meetPoll, meetClaim, meetUpdate, meetMode, meetRequest };
}

module.exports = { createDaemonClient };
