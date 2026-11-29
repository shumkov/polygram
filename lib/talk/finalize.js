/**
 * The end of a call on the talk-service side: its transcript, handed to the
 * daemon (IPC `call_end`), which posts it to the chat.
 *
 * The transcript comes from the conversation ElevenLabs sent the custom-LLM
 * endpoint: the latest request's turns plus the answer streamed to it. The
 * page's own captions are not used, and result markers become a short line.
 *
 * `call_end` is idempotent in the daemon, so a hand-over that failed because
 * the daemon was away (a deploy restarts it) is retried with backoff for
 * about two minutes. A refusal is final.
 */

'use strict';

const TALKER_NAME = 'Shumabit';
const RETRY_DELAYS_MS = Object.freeze([2_000, 5_000, 15_000, 30_000, 60_000]);
const RETRYABLE = new Set(['DAEMON_UNAVAILABLE', 'DAEMON_AUTH']);

const ref = (callId) => (typeof callId === 'string' ? callId.slice(0, 6) : '-');

/** The call's transcript as plain text, one turn per line; '' when nothing was said. */
function renderTranscript(call) {
  const caller = call.callerName || 'Caller';
  const turns = [...(call.turns || [])];
  if (call.lastReply) turns.push(...call.lastReply);
  const lines = [];
  for (const turn of turns) {
    if (turn.kind === 'caller') lines.push(`${caller}: ${turn.text}`);
    else if (turn.kind === 'talker') lines.push(`${TALKER_NAME}: ${turn.text}`);
    else if (turn.kind === 'task') lines.push(`${TALKER_NAME} → agent: ${turn.text}`);
    else if (turn.kind === 'result') lines.push(`(result of task ${turn.taskId} arrived)`);
  }
  return lines.join('\n');
}

/**
 * @param {object} opts
 * @param {{ endCall: Function }} opts.daemon
 * @param {Function} [opts.setTimer]
 * @param {object} [opts.logger]
 */
function createFinalizer({ daemon, setTimer = setTimeout, logger = console }) {
  const inFlight = new Set();

  async function attempt(call, reason, transcript) {
    const res = await daemon.endCall({ callId: call.callId, transcript, reason });
    logger.log?.(`[talk] call handed over ref=${ref(call.callId)} reason=${reason} chars=${transcript.length}${res.duplicate ? ' duplicate' : ''}`);
  }

  /**
   * Hands the call to the daemon, retrying while the daemon is unreachable.
   * Resolves after the first attempt; retries continue in the background.
   */
  function finalize(call, reason) {
    const transcript = reason === 'not-started' ? '' : renderTranscript(call);
    let tries = 0;
    const run = async () => {
      try {
        await attempt(call, reason, transcript);
      } catch (err) {
        const code = typeof err?.code === 'string' ? err.code : 'UNKNOWN';
        if (RETRYABLE.has(code) && tries < RETRY_DELAYS_MS.length) {
          const delay = RETRY_DELAYS_MS[tries++];
          logger.log?.(`[talk] call hand-over retry ref=${ref(call.callId)} code=${code} in_ms=${delay}`);
          const timer = setTimer(() => { void track(run()); }, delay);
          timer?.unref?.();
          return;
        }
        logger.error?.(`[talk] call hand-over failed ref=${ref(call.callId)} code=${code}`);
      }
    };
    const track = (promise) => { inFlight.add(promise); promise.finally(() => inFlight.delete(promise)); return promise; };
    return track(run());
  }

  /** Waits for hand-overs already started (service stop), at most `ms`. */
  function drain(ms) {
    return Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }),
    ]);
  }

  return { finalize, drain };
}

module.exports = { createFinalizer, renderTranscript, TALKER_NAME, RETRY_DELAYS_MS };
