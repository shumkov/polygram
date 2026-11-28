/**
 * Voice-note replies: when the user sends a voice note, the bot answers with
 * a voice note too, after the text reply is delivered.
 *
 * The text reply is delivered exactly as without this feature. Once the turn
 * has finished and its delivery is settled, one `sendVoice` reading the final
 * reply aloud is sent in reply to the voice note. The text stays: it carries
 * links and code, and it is the fallback when TTS fails. Nothing here can
 * change or delay the text reply or the turn's result: the voice job runs
 * detached, its failures are logged and recorded, never thrown.
 *
 * Per-turn state. Every turn dispatched in an opted-in chat gets a state
 * object `{ voice, target, texts }`, also turns that are not voice turns, so
 * a voice note autosteered into a running text turn can make it one. Final
 * reply text arrives two ways:
 *   - the handler records the text it delivered itself (SDK, Codex, and CLI
 *     turns whose answer polygram delivers at turn end);
 *   - CLI replies are delivered by the channels dispatcher on another call
 *     stack, so it reports them with the turn id the reply names. Several
 *     turns of one session can be in flight at once, so the lookup is by turn
 *     id; a reply without a turn id is accepted only when exactly one turn of
 *     its session is live.
 *
 * Voice jobs are chained per session, so one chat's voice replies arrive in
 * the order their turns finished.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveBoolOverride } = require('../config-override');
const { getTopicConfig } = require('../session-key');
const { toSpeakable } = require('./speakable');
const { isTtsErrorCode } = require('./tts');

const TEMP_PREFIX = 'polygram-tts-';
const EVENT = 'voice-reply';
const SOURCE = 'voice-reply';

/** Per-chat opt-in: topic → chat → bot → defaults; unset means off. */
function resolveVoiceRepliesEnabled(config, chatId, threadId = null) {
  return resolveBoolOverride(config, 'voiceReplies', chatId, threadId);
}

/** Whether any tier of the config opts a chat into voice replies. */
function hasVoiceRepliesOptIn(config) {
  if (!config) return false;
  if (config.defaults?.voiceReplies === true || config.bot?.voiceReplies === true) return true;
  for (const chat of Object.values(config.chats || {})) {
    if (chat?.voiceReplies === true) return true;
    for (const threadId of Object.keys(chat?.topics || {})) {
      if (getTopicConfig(chat, threadId)?.voiceReplies === true) return true;
    }
  }
  return false;
}

/**
 * A turn is a voice turn when its message carries a voice note (not an audio
 * file) and is not a replay: boot replay, edit redelivery and redelivery
 * re-run a message whose answer the user may already have heard.
 */
function isVoiceTrigger(msg, attachments) {
  if (!msg || msg._isReplay) return false;
  return Array.isArray(attachments) && attachments.some((a) => a?.kind === 'voice');
}

/**
 * Whether a settled turn may answer by voice: its whole reply went out, the
 * delivery finalizer settled it as delivered (a Codex settlement can fail),
 * and the turn itself did not end in an error.
 *
 * @param {{ deliveryComplete: boolean, outcome: ?{ disposition: string }, result: ?object }} settled
 */
function isVoiceDeliveryComplete({ deliveryComplete, outcome, result } = {}) {
  return deliveryComplete === true
    && outcome?.disposition === 'delivered'
    && !result?.error;
}

function errorCodeOf(err, phase) {
  if (phase === 'send') return err?.code === 'DELIVERY_FENCED' ? 'delivery-fenced' : 'send-failed';
  return isTtsErrorCode(err?.code) ? err.code : 'synth-failed';
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig
 * @param {?Function} deps.synthesize  (text, { dir }) → { oggPath, durationSec };
 *   null when no TTS provider is available, which turns the feature off
 * @param {Function} deps.tg           (bot, method, params, meta) → Promise
 * @param {Function} [deps.sendChatAction] (bot, chatId, threadId) → Promise; best-effort
 * @param {Function} [deps.logEvent]   (kind, detail) → void
 * @param {object} [deps.logger]
 * @param {?string} [deps.botName]
 * @param {string} [deps.tmpRoot]
 */
function createVoiceReplies({
  getConfig,
  synthesize = null,
  tg,
  sendChatAction = null,
  logEvent = () => {},
  logger = console,
  botName = null,
  tmpRoot = os.tmpdir(),
} = {}) {
  const bySession = new Map();   // sessionKey → Set<state>, in dispatch order
  const byTurn = new Map();      // turn id → state
  const chains = new Map();      // sessionKey → tail of that session's voice jobs

  function enabledFor(chatId, threadId = null) {
    return typeof synthesize === 'function'
      && resolveVoiceRepliesEnabled(getConfig(), chatId, threadId);
  }

  function beginTurn({ sessionKey, chatId, threadId = null, voice = false, target = null }) {
    const state = {
      sessionKey,
      chatId,
      threadId: threadId ?? null,
      voice: voice === true,
      target,
      texts: [],
      // Index into `texts` where the spoken part starts: a voice note folded
      // in mid-turn is answered by what the turn says after it.
      textsFrom: 0,
      turnId: null,
      // Literals the agent flagged as secret in any recorded reply; kept out
      // of the speech text.
      redactions: [],
      skip: null,
      resulted: false,
      finished: false,
      live: true,
    };
    let set = bySession.get(sessionKey);
    if (!set) { set = new Set(); bySession.set(sessionKey, set); }
    set.add(state);
    return state;
  }

  function bindTurnId(state, turnId) {
    if (!state?.live || turnId == null) return;
    if (state.turnId != null && byTurn.get(state.turnId) === state) byTurn.delete(state.turnId);
    state.turnId = turnId;
    byTurn.set(turnId, state);
  }

  function endTurn(state) {
    if (!state?.live) return;
    state.live = false;
    if (state.turnId != null && byTurn.get(state.turnId) === state) byTurn.delete(state.turnId);
    const set = bySession.get(state.sessionKey);
    if (set) {
      set.delete(state);
      if (set.size === 0) bySession.delete(state.sessionKey);
    }
  }

  /**
   * The turn's result arrived: the process has moved on, and a message folded
   * from now on lands in the next turn, not this one.
   */
  function noteResult(state) {
    if (state?.live) state.resulted = true;
  }

  /**
   * A voice note was folded into the session's running turn: that turn now
   * answers by voice, replying to the newest voice note, with what it says
   * from here on. A session's turns run in dispatch order, so the running
   * turn is the oldest live one whose result has not arrived yet; an older
   * one may still be delivering.
   *
   * Not on the CLI backend: there the agent answers a folded message under a
   * turn id the engine minted for it and does not hand back, so the answer
   * cannot be credited, and the host turn would speak its own answer in
   * reply to the voice note. No audio beats wrong audio; the miss is
   * recorded as skipped.
   *
   * @param {string} sessionKey
   * @param {number} msgId   the folded voice note
   * @param {{ chatId?: string|number, backend?: ?string }} [opts]  backend of the live process
   */
  function noteAutosteer(sessionKey, msgId, { chatId = null, backend = null } = {}) {
    if (backend === 'cli') {
      logEvent(EVENT, { chat_id: chatId, msg_id: msgId, ok: false, skipped: 'cli-autosteer' });
      return false;
    }
    const set = bySession.get(sessionKey);
    if (!set) return false;
    for (const state of set) {
      if (state.resulted || state.finished) continue;
      state.voice = true;
      state.target = msgId;
      state.textsFrom = state.texts.length;
      return true;
    }
    return false;
  }

  function recordFinalText(state, text, { redactions = [] } = {}) {
    if (!state?.live || state.finished) return;
    if (Array.isArray(redactions)) {
      for (const r of redactions) if (typeof r === 'string' && r) state.redactions.push(r);
    }
    if (typeof text !== 'string' || !text.trim()) return;
    state.texts.push(text);
  }

  function onFinalReplyDelivered({ sessionKey, turnId = null, text, redactions = [] } = {}) {
    let state = null;
    if (turnId != null) {
      const byId = byTurn.get(turnId);
      if (byId && byId.sessionKey === sessionKey) state = byId;
    } else {
      const set = bySession.get(sessionKey);
      if (set?.size === 1) [state] = set;
    }
    if (!state) return false;
    recordFinalText(state, text, { redactions });
    return true;
  }

  function skip(state, reason) {
    if (state?.live && !state.finished) state.skip = reason;
  }

  async function runJob(job) {
    const base = { chat_id: job.chatId, msg_id: job.target };
    const skipped = (reason) => logEvent(EVENT, { ...base, ok: false, skipped: reason });
    if (!job.delivered) return skipped('delivery-incomplete');
    if (job.skip) return skipped(job.skip);
    if (job.texts.length === 0) return skipped('no-final-text');
    const speech = toSpeakable(job.texts.join('\n\n'), { redactions: job.redactions });
    if (!speech.text) return skipped('no-speakable-text');

    try {
      await sendChatAction?.(job.bot, job.chatId, job.threadId);
    } catch { /* cosmetic */ }

    const t0 = Date.now();
    let phase = 'synth';
    let dir = null;
    let synthMs = null;
    let durationSec = null;
    try {
      dir = fs.mkdtempSync(path.join(tmpRoot, TEMP_PREFIX));
      const out = await synthesize(speech.text, { dir });
      synthMs = Date.now() - t0;
      durationSec = Math.max(1, Math.round(out.durationSec));
      phase = 'send';
      // The file is read when the upload starts, so the directory is removed
      // only after the send settles.
      await tg(job.bot, 'sendVoice', {
        chat_id: job.chatId,
        ...(job.threadId != null ? { message_thread_id: job.threadId } : {}),
        voice: { source: out.oggPath },
        duration: durationSec,
        reply_parameters: { message_id: job.target, allow_sending_without_reply: true },
      }, {
        sessionKey: job.sessionKey,
        sourceMsgId: job.target,
        source: SOURCE,
        botName,
        voiceLabel: `[voice reply, ${durationSec} s]`,
      });
      // Delivered. A failure from here on is the event write, not the send.
      phase = 'sent';
      logEvent(EVENT, {
        ...base, ok: true, chars: speech.text.length, duration_sec: durationSec, synth_ms: synthMs,
      });
    } catch (err) {
      if (phase === 'sent') {
        logger.error?.(`[voice-reply] ${job.chatId}/${job.target} sent; event not recorded: ${err?.message || err}`);
        return undefined;
      }
      const code = errorCodeOf(err, phase);
      logger.error?.(`[voice-reply] ${job.chatId}/${job.target} failed: ${code}`
        + (err?.stderrTail ? ` (ffmpeg: ${String(err.stderrTail).slice(0, 300)})` : ''));
      logEvent(EVENT, {
        ...base,
        ok: false,
        error_code: code,
        chars: speech.text.length,
        duration_sec: durationSec,
        synth_ms: synthMs ?? (Date.now() - t0),
      });
    } finally {
      if (dir) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    }
    return undefined;
  }

  /**
   * The turn's delivery is settled. Starts the voice job without waiting for
   * it, and returns that job's promise (it never rejects) for callers that
   * want to observe it; the turn itself must not await it.
   *
   * @param {object} state
   * @param {{ bot: object, delivered: boolean }} outcome — `delivered` is
   *   true only when the turn succeeded and its whole reply went out
   */
  function finishTurn(state, { bot, delivered } = {}) {
    if (!state?.live || state.finished) return null;
    state.finished = true;
    if (!state.voice) return null;
    const job = {
      bot,
      sessionKey: state.sessionKey,
      chatId: state.chatId,
      threadId: state.threadId,
      target: state.target,
      texts: state.texts.slice(state.textsFrom),
      redactions: [...state.redactions],
      skip: state.skip,
      delivered: delivered === true,
    };
    const key = state.sessionKey;
    const prev = chains.get(key) || Promise.resolve();
    const run = prev
      .then(() => runJob(job))
      .catch((err) => {
        logger.error?.(`[voice-reply] ${job.chatId}/${job.target} job failed: ${err?.message || err}`);
      });
    chains.set(key, run);
    run.then(() => { if (chains.get(key) === run) chains.delete(key); });
    return run;
  }

  return {
    enabledFor,
    beginTurn,
    bindTurnId,
    endTurn,
    noteAutosteer,
    noteResult,
    recordFinalText,
    onFinalReplyDelivered,
    skip,
    finishTurn,
    // Introspection for tests and diagnostics.
    liveCount: (sessionKey) => bySession.get(sessionKey)?.size ?? 0,
  };
}

module.exports = {
  createVoiceReplies,
  resolveVoiceRepliesEnabled,
  hasVoiceRepliesOptIn,
  isVoiceTrigger,
  isVoiceDeliveryComplete,
  TEMP_PREFIX,
};
