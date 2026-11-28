/**
 * The talk service's in-memory view of the calls it started.
 *
 * The durable record is the daemon's `voice_calls` row; this map only lets
 * the page's later requests (tasks, end) be checked against a call this
 * process opened, by callId. A call is dropped when the page ends it, when
 * it is older than the agent's 60-minute maximum, or when it is the oldest
 * of more than `maxCalls` (calls are per operator, so a handful at most).
 * A restart of the service forgets every call; the page then reports the
 * call as gone.
 */

'use strict';

const DEFAULT_MAX_CALLS = 8;
const DEFAULT_MAX_DURATION_MS = 60 * 60 * 1000;

function createCallRegistry({ now = Date.now, maxCalls = DEFAULT_MAX_CALLS, maxDurationMs = DEFAULT_MAX_DURATION_MS, onDrop = () => {} } = {}) {
  const calls = new Map();

  function drop(callId, reason) {
    const call = calls.get(callId);
    if (!call) return false;
    calls.delete(callId);
    onDrop(call, reason);
    return true;
  }

  function prune() {
    const cutoff = now() - maxDurationMs;
    for (const [callId, call] of calls) {
      if (call.openedAt < cutoff) drop(callId, 'max-duration');
    }
  }

  return {
    /** @returns {object} the call: { callId, openedAt, tasks: Map, taskCount } */
    open(callId) {
      prune();
      // Map iteration is insertion order: the first key is the oldest call.
      while (calls.size >= maxCalls) drop(calls.keys().next().value, 'evicted');
      const call = { callId, openedAt: now(), tasks: new Map(), taskCount: 0 };
      calls.set(callId, call);
      return call;
    },
    get(callId) {
      prune();
      return typeof callId === 'string' ? calls.get(callId) || null : null;
    },
    end(callId) {
      return typeof callId === 'string' ? drop(callId, 'ended') : false;
    },
    size: () => calls.size,
  };
}

module.exports = { createCallRegistry };
