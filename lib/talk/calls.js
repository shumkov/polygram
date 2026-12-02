/**
 * The talk service's in-memory view of the calls it started.
 *
 * The durable record is the daemon's `voice_calls` row; this map holds what
 * only this process knows: the page's credential (callId), the reference
 * ElevenLabs uses on the custom-LLM endpoint (callRef), the call's context
 * for the talker, its tasks, its request counters and its transcript turns.
 *
 * Two identifiers, because they travel differently. The callId is the daemon's
 * id and the page's only credential on /api/*. ElevenLabs needs some id on
 * every custom-LLM request (`custom_llm_extra_body`) and keeps it in its
 * conversation data, so it gets the callRef: random too, and useful only on
 * /llm, which also needs the custom-LLM secret.
 *
 * A call ends (onDrop with a reason) when the page ends it, when nothing was
 * heard from it for `idleMs` (the page sends a heartbeat while it is live),
 * when it is older than the agent's 60-minute maximum (or the shorter time
 * the daemon gave it, when a minute cap leaves less: reason `time-limit`),
 * when it is the
 * oldest of more than `maxCalls`, or after its silence (`silenceEndS` from
 * the daemon): no words from the caller, no speech from the talker and no
 * task pending for that long. Only `heard()` moves a call's silence clock:
 * the transcripts and results the server sees, never the heartbeat or
 * audio levels, so room noise keeps no call alive. A restart of the
 * service forgets every call; the page then reports the call as gone.
 *
 * Words reach the service only when a turn ends (ElevenLabs) or is
 * transcribed (GPT-Live), so at the limit a sentence may be in progress:
 * speech-level input seen in the last GRACE_MS (`voice()`: GPT-Live's
 * reflected microphone, the page's heartbeat flag on ElevenLabs) holds the
 * end, at most GRACE_MS past the limit, so noise cannot keep a call alive.
 *
 * Why a call ended is kept for ENDED_MEMORY_MS, so the page can be told
 * (its heartbeat asks after the call has gone).
 */

'use strict';

const crypto = require('crypto');

const DEFAULT_MAX_CALLS = 8;
const DEFAULT_MAX_DURATION_MS = 60 * 60 * 1000;
const DEFAULT_IDLE_MS = 2 * 60 * 1000;
const DEFAULT_SILENCE_END_S = 600;
const ENDED_MEMORY_MS = 15 * 60 * 1000;
// The page's 30 s heartbeat plus a 15 s sweep: speech it reported, or the
// service heard, this recently holds the end; and never longer than this.
const GRACE_MS = 45_000;
const MAX_ENDED_REMEMBERED = 64;

// A pending task holds a silent call open only while the daemon still says
// so: both engines poll every 2 s, and a task nobody polls (the page gave it
// up when its poll failed) or the daemon keeps refusing would otherwise stay
// pending here until the 60-minute cap.
const TASK_FRESH_MS = 60_000;
const hasPendingTask = (call, t) => [...call.tasks.values()].some((task) => task.state === 'pending'
  && t - (task.lastPolledAt ?? task.submittedAt ?? -Infinity) < TASK_FRESH_MS);

function createCallRegistry({
  now = Date.now, maxCalls = DEFAULT_MAX_CALLS, maxDurationMs = DEFAULT_MAX_DURATION_MS, idleMs = DEFAULT_IDLE_MS,
  onDrop = () => {},
} = {}) {
  const calls = new Map();
  const byRef = new Map();
  const ended = new Map(); // callId → { reason, at, silenceEndS }

  function remember(call, reason) {
    const t = now();
    for (const [id, entry] of ended) if (t - entry.at >= ENDED_MEMORY_MS || ended.size >= MAX_ENDED_REMEMBERED) ended.delete(id);
    ended.set(call.callId, { reason, at: t, silenceEndS: call.silenceEndS });
  }

  function drop(callId, reason) {
    const call = calls.get(callId);
    if (!call) return false;
    calls.delete(callId);
    byRef.delete(call.callRef);
    remember(call, reason);
    onDrop(call, reason);
    return true;
  }

  function sweep() {
    const t = now();
    for (const [callId, call] of calls) {
      if (t - call.openedAt >= call.maxDurationMs) drop(callId, call.maxDurationMs < maxDurationMs ? 'time-limit' : 'max-duration');
      else if (t - call.lastSeenAt >= idleMs) drop(callId, 'idle');
      // A muted or paused call waits for its caller: only its maximum
      // duration ends it.
      else if (call.silenceEndS > 0 && !call.muted && !call.held && t - call.heardAt >= call.silenceEndS * 1000 && !hasPendingTask(call, t)) {
        const past = t - call.heardAt - call.silenceEndS * 1000;
        const speaking = call.voiceAt != null && t - call.voiceAt < GRACE_MS;
        if (!speaking || past >= GRACE_MS) drop(callId, 'silence');
      }
    }
  }

  return {
    /**
     * @param {string} callId
     * @param {{ callerName?: string, chatLabel?: string, context?: string,
     *   engine?: 'elevenlabs'|'openai', openai?: ?{ voice: string, idleTimeoutS: number },
     *   silenceEndS?: number, maxDurationS?: number }} [info]  silenceEndS 0: never ends for silence;
     *   maxDurationS: how long the call may last (the registry's maximum when longer or unset)
     * @returns {object} the call
     */
    open(callId, {
      callerName = '', chatLabel = '', context = '', engine = 'elevenlabs', openai = null, silenceEndS = DEFAULT_SILENCE_END_S,
      maxDurationS = null, place = null, roles = [],
    } = {}) {
      sweep();
      // Map iteration is insertion order: the first key is the oldest call.
      while (calls.size >= maxCalls) drop(calls.keys().next().value, 'evicted');
      const t = now();
      const call = {
        callId,
        callRef: crypto.randomBytes(16).toString('base64url'),
        openedAt: t,
        lastSeenAt: t,
        // Less than the registry's maximum only when the daemon said so.
        maxDurationMs: Number.isInteger(maxDurationS) && maxDurationS > 0 ? Math.min(maxDurationMs, maxDurationS * 1000) : maxDurationMs,
        // The silence clock: when the call was last heard (words, speech or
        // a result), and how long it may be silent.
        heardAt: t,
        silenceEndS,
        callerName,
        chatLabel,
        // Where the call is, for the talker's call block (llm-shim.js callLines).
        place,
        // The roles the caller may ask from this call ({ name, about, label }).
        roles: Array.isArray(roles) ? roles : [],
        context,
        // The voice engine, its GPT-Live settings, and once connected its
        // session, sideband and controller (openai-engine.js).
        engine,
        openai,
        live: null,
        // Per-call speaker state machine, diarizer adapter, caller-turn
        // speaker bindings (ElevenLabs), and /api/call/audio rate state.
        speakers: null,
        diarizer: null,
        turnSpeakers: new Map(),
        pendingTurnSpeakers: [],
        audioRate: { recent: [], minuteStart: t, minuteCount: 0 },
        tasks: new Map(),
        taskCount: 0,
        llm: { total: 0, windowStart: t, windowCount: 0, failures: 0, authLoggedAt: 0 },
        // Transcript turns of the latest custom-LLM request, and the answer
        // streamed to it (the next request carries it as history).
        turns: [],
        lastReply: null,
      };
      calls.set(callId, call);
      byRef.set(call.callRef, call);
      return call;
    },
    get(callId) {
      sweep();
      return typeof callId === 'string' ? calls.get(callId) || null : null;
    },
    byRef(callRef) {
      sweep();
      return typeof callRef === 'string' ? byRef.get(callRef) || null : null;
    },
    /** Something was heard from the call: it is not idle. */
    touch(call) {
      if (call) call.lastSeenAt = now();
    },
    /** The call was heard: the caller's words, the talker's speech or a task's result. */
    heard(call) {
      if (call) call.heardAt = now();
    },
    /** The caller muted or unmuted the call; unmuting restarts the silence clock. */
    mute(call, value) {
      if (!call) return;
      call.muted = value === true;
      if (!call.muted) call.heardAt = now();
    },
    /** The caller paused or resumed the call; resuming restarts the silence clock. */
    hold(call, value) {
      if (!call) return;
      call.held = value === true;
      if (!call.held) call.heardAt = now();
    },
    /** Speech-level input from the caller, words or not: it holds a silence end a little. */
    voice(call) {
      if (call) call.voiceAt = now();
    },
    /** The call, without ending the ones due first (no sweep). */
    peek(callId) {
      return typeof callId === 'string' ? calls.get(callId) || null : null;
    },
    /** Why a call that is gone ended, while that is remembered; null otherwise. */
    ended(callId) {
      const entry = typeof callId === 'string' ? ended.get(callId) : null;
      return entry && now() - entry.at < ENDED_MEMORY_MS ? { reason: entry.reason, silenceEndS: entry.silenceEndS } : null;
    },
    end(callId, reason = 'ended') {
      return typeof callId === 'string' ? drop(callId, reason) : false;
    },
    list() {
      return [...calls.values()];
    },
    endAll(reason) {
      for (const callId of [...calls.keys()]) drop(callId, reason);
    },
    sweep,
    size: () => calls.size,
  };
}

module.exports = { createCallRegistry, DEFAULT_IDLE_MS, DEFAULT_SILENCE_END_S, DEFAULT_MAX_CALLS };
