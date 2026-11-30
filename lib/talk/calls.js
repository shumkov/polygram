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
 * when it is older than the agent's 60-minute maximum, or when it is the
 * oldest of more than `maxCalls`. A restart of the service forgets every
 * call; the page then reports the call as gone.
 */

'use strict';

const crypto = require('crypto');

const DEFAULT_MAX_CALLS = 8;
const DEFAULT_MAX_DURATION_MS = 60 * 60 * 1000;
const DEFAULT_IDLE_MS = 2 * 60 * 1000;

function createCallRegistry({
  now = Date.now, maxCalls = DEFAULT_MAX_CALLS, maxDurationMs = DEFAULT_MAX_DURATION_MS, idleMs = DEFAULT_IDLE_MS,
  onDrop = () => {},
} = {}) {
  const calls = new Map();
  const byRef = new Map();

  function drop(callId, reason) {
    const call = calls.get(callId);
    if (!call) return false;
    calls.delete(callId);
    byRef.delete(call.callRef);
    onDrop(call, reason);
    return true;
  }

  function sweep() {
    const t = now();
    for (const [callId, call] of calls) {
      if (t - call.openedAt >= maxDurationMs) drop(callId, 'max-duration');
      else if (t - call.lastSeenAt >= idleMs) drop(callId, 'idle');
    }
  }

  return {
    /**
     * @param {string} callId
     * @param {{ callerName?: string, chatLabel?: string, context?: string,
     *   engine?: 'elevenlabs'|'openai', openai?: ?{ voice: string, idleTimeoutS: number } }} [info]
     * @returns {object} the call
     */
    open(callId, { callerName = '', chatLabel = '', context = '', engine = 'elevenlabs', openai = null } = {}) {
      sweep();
      // Map iteration is insertion order: the first key is the oldest call.
      while (calls.size >= maxCalls) drop(calls.keys().next().value, 'evicted');
      const t = now();
      const call = {
        callId,
        callRef: crypto.randomBytes(16).toString('base64url'),
        openedAt: t,
        lastSeenAt: t,
        callerName,
        chatLabel,
        context,
        // The voice engine, its GPT-Live settings, and once connected its
        // session, sideband and controller (openai-engine.js).
        engine,
        openai,
        live: null,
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

module.exports = { createCallRegistry, DEFAULT_IDLE_MS };
