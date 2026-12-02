/**
 * The OpenAI GPT-Live engine of the talk service: one Live session per call,
 * its sideband and its call controller (openai-call.js), and the close.
 *
 * connect(call, offer) creates the session from the page's offer, saves its
 * id, attaches the sideband and returns the SDP answer; a sideband that
 * cannot attach ends the session and fails the connect, since a call
 * without one would have no tasks and no transcript. end(call) sends
 * session.close and waits for session.closed; a session the sideband cannot
 * reach is hung up over HTTP. Ids of sessions not yet confirmed closed are
 * kept in the state directory (one owner-only file each), so a service that
 * stopped mid-call closes them at its next start (closeLeftovers): the
 * restarted service has lost those calls.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const live = require('./openai-live');
const { createLiveCall } = require('./openai-call');

const LEFTOVER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CLOSE_WAIT_MS = 5_000;
// At service stop the close must fit in the stop's wait (8 s in
// polygram-talk): a shorter wait for session.closed, one hangup, no retry.
// What does not close then is closed at the next start (the store).
const QUICK_CLOSE_WAIT_MS = 2_000;
// A session that would not close is tried again after these delays, three
// tries in about a minute: it bills until it is closed.
const CLOSE_RETRY_DELAYS_MS = Object.freeze([20_000, 40_000]);
const STORE_FILE = /^[0-9a-f]{24}\.json$/;

const ref = (callId) => (typeof callId === 'string' ? callId.slice(0, 6) : '-');

// Open session ids on disk, one file each, named by a hash of the id.
function createSessionStore(dir, logger) {
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fileOf = (sessionId) => path.join(dir, `${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}.json`);
  return {
    save(sessionId, at) {
      const file = fileOf(sessionId);
      const temp = `${file}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify({ sessionId, at }), { mode: 0o600 });
        fs.renameSync(temp, file);
      } catch (err) {
        try { fs.unlinkSync(temp); } catch {}
        logger.error?.(`[talk] openai session id not saved code=${err.code || 'unknown'}`);
      }
    },
    remove(sessionId) {
      try { fs.unlinkSync(fileOf(sessionId)); } catch {}
    },
    list() {
      let names = [];
      try { names = fs.readdirSync(dir).filter((name) => STORE_FILE.test(name)); } catch { return []; }
      const out = [];
      for (const name of names) {
        const file = path.join(dir, name);
        try {
          const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (typeof entry?.sessionId === 'string' && Number.isFinite(entry.at)) { out.push(entry); continue; }
        } catch {}
        logger.error?.('[talk] openai session file unreadable, dropped');
        try { fs.unlinkSync(file); } catch {}
      }
      return out;
    },
  };
}

/**
 * @param {object} opts
 * @param {string} opts.keyFile        POLYGRAM_TALK_OPENAI_KEY_FILE
 * @param {object} opts.prompts        voice-call/openai-live.json
 * @param {?object} [opts.meetPrompts] voice-call/meet-live.json: a call with `call.meeting` (a Google Meet
 *                                     bot) gets the meeting session (ask_agent only)
 * @param {string} [opts.backendModel]
 * @param {?string} [opts.timeZone]
 * @param {?string} [opts.stateDir]    where open session ids survive a restart
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.WebSocketImpl]
 * @param {string} [opts.apiBase]
 * @param {string} [opts.sidebandBase]
 * @param {() => number} [opts.now]
 * @param {Function} [opts.setTimer]
 * @param {Function} [opts.clearTimer]
 * @param {object} [opts.logger]
 * @param {object} [opts.timing]       test overrides: { reattachDelaysMs, closeWaitMs, closeRetryDelaysMs }
 */
function createOpenAIEngine({
  keyFile, prompts, meetPrompts = null, backendModel = live.DEFAULT_BACKEND_MODEL, timeZone = null, stateDir = null,
  fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, apiBase = live.API_BASE, sidebandBase = live.SIDEBAND_BASE,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, logger = console, timing = {},
}) {
  if (typeof keyFile !== 'string' || !path.isAbsolute(keyFile)) throw new TypeError('the OpenAI key file must be an absolute path');
  for (const field of ['instructions', 'backendInstructions']) {
    if (typeof prompts?.[field] !== 'string' || !prompts[field].trim()) throw new TypeError(`the GPT-Live prompts have no ${field}`);
  }
  if (prompts.askAgentTool?.name !== 'ask_agent') throw new TypeError('the GPT-Live prompts have no ask_agent tool');
  const store = createSessionStore(stateDir, logger);
  const readKey = () => live.readOpenAIKey(keyFile);
  const inFlight = new Set();

  function track(promise) {
    inFlight.add(promise);
    const done = () => inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  }

  const callEnded = () => Object.assign(new Error('openai live: OPENAI_CALL_ENDED'), { code: 'OPENAI_CALL_ENDED' });

  // Closes a session the service can no longer follow: over a sideband of
  // its own if one attaches, else by hangup. Resolves whether it is gone.
  async function closeById(sessionId, waitMs = timing.closeWaitMs ?? CLOSE_WAIT_MS) {
    let key;
    try { key = readKey(); } catch { return false; }
    let closedEvent = null;
    let sideband;
    try {
      sideband = live.createSideband({
        sessionId, getKey: () => key, WebSocketImpl, base: sidebandBase, setTimer, now, logger,
        onEvent: (event) => { if (event.type === 'session.closed') closedEvent = event; },
        reattachDelaysMs: [],
      });
      await sideband.attach();
      sideband.send({ type: 'session.close', event_id: 'close_leftover' });
      for (let waited = 0; !closedEvent && waited < waitMs; waited += 100) await new Promise((resolve) => { const t = setTimeout(resolve, 100); t.unref?.(); });
      sideband.close();
      if (closedEvent) return true;
    } catch {
      sideband?.close();
    }
    return live.hangupLiveSession({ key, sessionId, fetchImpl, apiBase });
  }

  /**
   * Creates the call's session from the page's offer and attaches to it.
   * @param {object} call   the registry's call; gets `live`
   * @param {string} offer  the page's SDP offer
   * @param {object} hooks
   * @param {Function} hooks.submit   (task) => Promise<{ taskId } | { error }>
   * @param {Function} hooks.refresh  (taskId) => Promise<{ state, result? }>
   * @param {Function} hooks.onEnded  (reason) => void: OpenAI ended the session, or the sideband is lost
   * @returns {Promise<{ answer: string }>}
   */
  function connect(call, offer, hooks) {
    // Tracked, so a service stop waits for a session still being created.
    return track(connectNow(call, offer, hooks));
  }

  async function connectNow(call, offer, { submit, refresh, onEnded, onHeard = () => {}, onVoice = () => {} }) {
    const key = readKey();
    if (call.meeting && !meetPrompts) throw Object.assign(new Error('openai live: OPENAI_NO_MEET_PROMPTS'), { code: 'OPENAI_NO_MEET_PROMPTS' });
    const session = call.meeting
      ? live.buildMeetSessionConfig({
        prompts: meetPrompts, settings: call.openai, backendModel, now: now(), timeZone,
        meeting: {
          starterName: call.callerName, homeLabel: call.chatLabel, mode: call.meeting.brain.mode(),
          context: call.context, role: call.place?.role ?? null, roles: call.roles,
        },
      })
      : live.buildSessionConfig({ prompts, call, settings: call.openai, backendModel, now: now(), timeZone });
    const t0 = now();
    const { sessionId, answer } = await live.createLiveSession({ key, session, offer, fetchImpl, apiBase });
    store?.save(sessionId, now());
    let controller = null;
    const sideband = live.createSideband({
      sessionId, getKey: readKey, WebSocketImpl, base: sidebandBase, setTimer, now, logger, ref: ref(call.callId),
      onEvent: (event) => controller?.handleEvent(event),
      onLost: () => onEnded('voice-lost'),
      ...(timing.reattachDelaysMs ? { reattachDelaysMs: timing.reattachDelaysMs } : {}),
    });
    controller = createLiveCall({
      call, sideband, tasks: { submit, refresh }, speakers: call.speakers || null, diarizer: call.diarizer || null,
      meeting: call.meeting || null,
      onClosed: () => onEnded('voice-ended'), onHeard, onVoice,
      now, setTimer, clearTimer, logger, ref: ref(call.callId),
    });
    const state = { sessionId, sideband, controller, ended: false, ending: null };
    call.live = state;
    // The call ended while its session was being created: close it now.
    if (call.liveEndRequested) {
      await end(call, call.liveEndRequested);
      throw callEnded();
    }
    try {
      await sideband.attach();
    } catch (err) {
      if (state.ending) {
        await state.ending;
        throw callEnded();
      }
      logger.error?.(`[talk] openai sideband attach failed ref=${ref(call.callId)} code=${err?.code || 'unknown'}`);
      call.live = null;
      if (await live.hangupLiveSession({ key, sessionId, fetchImpl, apiBase })) store?.remove(sessionId);
      throw Object.assign(new Error('openai live: OPENAI_SIDEBAND_FAILED'), { code: 'OPENAI_SIDEBAND_FAILED' });
    }
    logger.log?.(`[talk] openai session ref=${ref(call.callId)} ms=${now() - t0} voice=${call.openai.voice} standby_s=${call.openai.idleTimeoutS}`);
    return { answer };
  }

  const sleep = (ms) => new Promise((resolve) => { const t = setTimer(resolve, ms); t?.unref?.(); });

  /**
   * Ends the call's session, once: session.close over its sideband, else a
   * hangup; one that does not go is tried again (a fresh sideband, then a
   * hangup) after CLOSE_RETRY_DELAYS_MS. Resolves when it is closed or given
   * up; a session given up stays in the store for the next start.
   * `quick` (service stop): QUICK_CLOSE_WAIT_MS and no retry.
   */
  function end(call, { quick = false } = {}) {
    const state = call.live;
    if (!state) {
      // A session still being created is closed by connect once it exists.
      call.liveEndRequested = { quick };
      return Promise.resolve();
    }
    if (state.ending) return state.ending;
    state.ended = true;
    state.ending = track((async () => {
      const waitMs = Math.min(timing.closeWaitMs ?? CLOSE_WAIT_MS, quick ? QUICK_CLOSE_WAIT_MS : Infinity);
      let { confirmed, reason, seconds } = state.sideband.isOpen() ? await state.controller.close({ waitMs }) : { confirmed: false };
      state.sideband.close();
      let gone = confirmed;
      let tries = 1;
      if (!gone) {
        let key = null;
        try { key = readKey(); } catch {}
        gone = key ? await live.hangupLiveSession({ key, sessionId: state.sessionId, fetchImpl, apiBase }) : false;
      }
      for (const ms of quick ? [] : timing.closeRetryDelaysMs || CLOSE_RETRY_DELAYS_MS) {
        if (gone) break;
        await sleep(ms);
        tries += 1;
        gone = await closeById(state.sessionId, waitMs);
      }
      if (!confirmed) reason = gone ? 'hangup' : 'unconfirmed';
      if (gone) store?.remove(state.sessionId);
      logger.log?.(`[talk] openai session end ref=${ref(call.callId)} reason=${reason} s=${seconds ?? '-'} tries=${tries}${gone ? '' : ' kept for the next start'}`);
    })());
    return state.ending;
  }

  /** Closes the sessions a previous run left open (service start). */
  function closeLeftovers() {
    if (!store) return Promise.resolve();
    const pending = [];
    for (const { sessionId, at } of store.list()) {
      pending.push(track((async () => {
        const gone = await closeById(sessionId);
        if (gone || !(now() - at < LEFTOVER_MAX_AGE_MS)) store.remove(sessionId);
        logger.log?.(`[talk] openai leftover session ${gone ? 'closed' : 'not reached'}`);
      })()));
    }
    return Promise.allSettled(pending).then(() => {});
  }

  /** Waits for closes in progress (service stop), at most `ms`. */
  function drain(ms) {
    let timer;
    return Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  return { connect, end, closeLeftovers, drain };
}

module.exports = { createOpenAIEngine };
