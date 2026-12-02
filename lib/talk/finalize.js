/**
 * The end of a call on the talk-service side: its transcript, handed to the
 * daemon (IPC `call_end`), which gives it to the chat's session (it is not
 * posted to the chat).
 *
 * The transcript comes from the conversation ElevenLabs sent the custom-LLM
 * endpoint: the latest request's turns plus the answer streamed to it. The
 * page's own captions are not used, and result markers become a short line.
 *
 * `call_end` is idempotent in the daemon, so a hand-over that failed because
 * the daemon was away (a deploy restarts it) or the session could not take
 * the transcript yet is retried with backoff for about two minutes. A
 * refusal is final.
 *
 * With a state directory (POLYGRAM_TALK_STATE_DIR, or systemd's
 * $STATE_DIRECTORY), each hand-over is written there before its first
 * attempt and removed once it is delivered or refused, so one still pending
 * when the service stops (the daemon down during a deploy) is handed over
 * at the next start (resume). Each is one owner-only file holding the
 * callId, the reason and the transcript; one older than a day is dropped.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { plain } = require('./llm-shim');

const TALKER_NAME = 'Shumabit';
const RETRY_DELAYS_MS = Object.freeze([2_000, 5_000, 15_000, 30_000, 60_000]);
const RETRYABLE = new Set(['DAEMON_UNAVAILABLE', 'DAEMON_AUTH', 'VOICE_CALL_END_JOB_FAILED']);
// What the daemon accepts as a transcript; a longer one keeps its end.
const MAX_TRANSCRIPT_CHARS = 200 * 1024;
const SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPOOL_FILE = /^[0-9a-f]{24}\.json$/;

const ref = (callId) => (typeof callId === 'string' ? callId.slice(0, 6) : '-');

/** The call's transcript as plain text, one turn per line; '' when nothing was said. */
function renderTranscript(call) {
  const caller = call.callerName || 'Caller';
  const turns = [...(call.turns || [])];
  if (call.lastReply) turns.push(...call.lastReply);
  const lines = [];
  for (const turn of turns) {
    if (turn.kind === 'caller') {
      const who = (turn.speakerId && call.speakers?.labelFor ? plain(call.speakers.labelFor(turn.speakerId)) : '')
        || plain(turn.speaker) || caller;
      lines.push(`${who}: ${turn.text}`);
    } else if (turn.kind === 'talker') lines.push(`${TALKER_NAME}: ${turn.text}`);
    else if (turn.kind === 'task') lines.push(`${TALKER_NAME} → ${plain(turn.role) || 'agent'}: ${turn.text}`);
    else if (turn.kind === 'result') lines.push(`(result of task ${turn.taskId}${turn.role ? ` from ${plain(turn.role)}` : ''} arrived)`);
    else if (turn.kind === 'refused') lines.push('(the task could not be handed over)');
  }
  let text = lines.join('\n');
  if (text.length > MAX_TRANSCRIPT_CHARS) {
    text = text.slice(-MAX_TRANSCRIPT_CHARS);
    const start = text.indexOf('\n');
    text = start >= 0 ? text.slice(start + 1) : text;
  }
  return text;
}

// Pending hand-overs on disk: one file each, written whole (temp file, then
// rename) so a crash leaves a complete file or none.
function createSpool(dir, logger) {
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    save(entry) {
      const id = crypto.randomBytes(12).toString('hex');
      const file = path.join(dir, `${id}.json`);
      const temp = `${file}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, file);
        return id;
      } catch (err) {
        try { fs.unlinkSync(temp); } catch {}
        logger.error?.(`[talk] hand-over not saved code=${err.code || 'unknown'}`);
        return null;
      }
    },
    remove(id) {
      if (id) { try { fs.unlinkSync(path.join(dir, `${id}.json`)); } catch {} }
    },
    list() {
      let names = [];
      try { names = fs.readdirSync(dir).filter((name) => SPOOL_FILE.test(name)); } catch { return []; }
      const out = [];
      for (const name of names) {
        try { out.push({ id: name.slice(0, -5), entry: JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) }); } catch {
          logger.error?.(`[talk] hand-over file unreadable, dropped id=${name.slice(0, 6)}`);
          try { fs.unlinkSync(path.join(dir, name)); } catch {}
        }
      }
      return out;
    },
  };
}

/**
 * @param {object} opts
 * @param {{ endCall: Function }} opts.daemon
 * @param {Function} [opts.setTimer]
 * @param {?string} [opts.stateDir]  where pending hand-overs survive a restart
 * @param {() => number} [opts.now]
 * @param {object} [opts.logger]
 */
function createFinalizer({ daemon, setTimer = setTimeout, stateDir = null, now = Date.now, logger = console }) {
  const inFlight = new Set();
  const spool = createSpool(stateDir, logger);

  async function attempt(call, reason, transcript) {
    const res = await daemon.endCall({ callId: call.callId, transcript, reason });
    logger.log?.(`[talk] call handed over ref=${ref(call.callId)} reason=${reason} chars=${transcript.length}${res.duplicate ? ' duplicate' : ''}`);
  }

  /**
   * Hands the call to the daemon, retrying while the daemon is unreachable
   * or the session could not take the transcript. The returned promise
   * settles when the hand-over succeeded or was given up, retries included,
   * so a service stop can wait for it (drain).
   */
  function finalize(call, reason) {
    const transcript = reason === 'not-started' ? '' : renderTranscript(call);
    return handOver({ callId: call.callId, reason, transcript }, spool?.save({ callId: call.callId, reason, transcript, at: now() }) ?? null);
  }

  // `spooled` is the hand-over's file id, removed once it is settled: done or
  // refused. One that ran out of retries stays for the next start.
  function handOver(entry, spooled) {
    const call = { callId: entry.callId };
    const { reason, transcript } = entry;
    const run = async () => {
      for (let tries = 0; ; tries += 1) {
        try {
          await attempt(call, reason, transcript);
          spool?.remove(spooled);
          return;
        } catch (err) {
          const code = typeof err?.code === 'string' ? err.code : 'UNKNOWN';
          if (!RETRYABLE.has(code)) {
            logger.error?.(`[talk] call hand-over failed ref=${ref(call.callId)} code=${code}`);
            spool?.remove(spooled);
            return;
          }
          if (tries >= RETRY_DELAYS_MS.length) {
            logger.error?.(`[talk] call hand-over failed ref=${ref(call.callId)} code=${code}${spooled ? ' kept for the next start' : ''}`);
            return;
          }
          const delay = RETRY_DELAYS_MS[tries];
          logger.log?.(`[talk] call hand-over retry ref=${ref(call.callId)} code=${code} in_ms=${delay}`);
          await new Promise((resolve) => { const timer = setTimer(resolve, delay); timer?.unref?.(); });
        }
      }
    };
    const promise = run();
    inFlight.add(promise);
    promise.finally(() => inFlight.delete(promise));
    return promise;
  }

  /**
   * Waits for hand-overs in progress (service stop), retries included, at
   * most `ms`. Its timer keeps the process up meanwhile.
   */
  function drain(ms) {
    let timer;
    return Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  /** Hands over what a previous run left pending (service start). */
  function resume() {
    if (!spool) return Promise.resolve();
    const pending = [];
    for (const { id, entry } of spool.list()) {
      if (typeof entry?.callId !== 'string' || typeof entry.transcript !== 'string' || !(now() - entry.at < SPOOL_MAX_AGE_MS)) {
        logger.error?.(`[talk] stale or malformed hand-over dropped ref=${ref(entry?.callId)}`);
        spool.remove(id);
        continue;
      }
      logger.log?.(`[talk] resuming hand-over ref=${ref(entry.callId)} reason=${entry.reason}`);
      pending.push(handOver(entry, id));
    }
    return Promise.allSettled(pending).then(() => {});
  }

  return { finalize, resume, drain };
}

module.exports = { createFinalizer, renderTranscript, TALKER_NAME, RETRY_DELAYS_MS };
