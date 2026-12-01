/**
 * Voice-call tasks: what the talker hands to the chat's real agent.
 *
 * IPC `call_submit` turns a task into an external job inside the daemon:
 * request id `voice-call:<callId>:<n>` on the implicit route
 * `session:<sessionKey>` of the call's chat or topic, the same path mailbox
 * deliveries take. The talk service numbers the call's tasks, so a submit
 * repeated after a lost answer is the same task (the task row and the job's
 * request id both dedupe). Jobs queue behind whatever the session is doing;
 * nothing is refused for being busy. IPC `call_status` answers from the
 * task's row once its turn settled, else from the job's state.
 *
 * As in mailbox envelopes, the job's trusted task is built only from what the
 * daemon knows; the request itself, in the voice assistant's words, travels
 * in the payload. When the job runs, the agent gets it the way it gets a
 * typed message from the caller (observeDispatch): in a <channel> header
 * whose user and user_id are the call's caller from its row, with
 * `via="voice-call"` and the task's number, and `confirmed_by_voice="true"`
 * when the voice assistant read the request back and the caller said yes.
 * The agent's per-user rules, which read that header, then apply as they do
 * to typed text. Only a job on the call's own implicit session route (no IPC
 * client can submit there) whose call row names that same chat and topic,
 * and whose task row exists, gets the header.
 *
 * Result capture wraps the external-job dispatch for voice-call tasks only:
 * it binds the job's turn id (`onTurnId`), collects the final reply texts the
 * channels dispatcher reports under that id (Claude CLI), and, when the turn
 * settles, stores the speech form of what the turn said (lib/turn-final-text.js)
 * on the task row. A deferred dispatch stores nothing: the job runs again.
 *
 * While a task waits or runs, `call_status` also says what it is doing
 * (progress.js): the turn's latest activity, reported through noteActivity
 * from the same process callbacks that drive Telegram's status reactions.
 *
 * The callId is the permission check: the IPC secret is readable by agent
 * sessions on the same user, so it is not a boundary by itself. Rows, job
 * request ids and events carry only the call key (request-ids.js).
 */

'use strict';

const { createTurnIndex, jobFinalText } = require('../turn-final-text');
const { buildChannelAttrs, xmlEscape } = require('../prompt');
const { toSpeakable } = require('../telegram/speakable');
const { callKeyOf, taskRequestId, parseTaskRequestId } = require('./request-ids');
const { toolKind, progressOf } = require('./progress');
const { validateSpeakerPayload, stripControls } = require('./speakers');

const POSITIVE_ID = /^[1-9]\d*$/;

const CALL_ID = /^[A-Za-z0-9_-]{22}$/;
const TASK_ID = /^t([1-9]\d?)$/;
const MAX_TASK_CHARS = 2000;
const MAX_TASKS_PER_CALL = 30;
// A call may hand over tasks for two hours after it started: the agent's
// maximum call is one hour, and a row left active by a lost talk service
// must not take tasks forever.
const MAX_CALL_AGE_MS = 2 * 60 * 60 * 1000;
// A task still waiting after this long (a paused session, a job held behind
// an unconfirmed earlier turn) is reported lost: the caller hears that its
// answer, if any, will be in the chat, instead of waiting in silence.
const MAX_PENDING_MS = 10 * 60 * 1000;
// A queued task wakes the job scheduler at most this often (the page polls
// every 2 s), so it starts soon after its session goes idle instead of at
// the minute tick.
const WAKE_INTERVAL_MS = 2_000;
const JOB_PENDING = new Set(['queued', 'running']);

// The implicit route a call's tasks were submitted to. A call needs an
// isolated topic, whose session key is `<chat>:<topic>`, or a chat's own.
const routeOf = (call) => `session:${call.thread_id ? `${call.chat_id}:${call.thread_id}` : call.chat_id}`;

function refusal(code, message) {
  return Object.assign(new Error(message), { code });
}

const REFUSALS = Object.freeze({
  VOICE_CALL_UNKNOWN: 'Unknown voice call',
  VOICE_CALL_ENDED: 'The voice call has ended',
  VOICE_CALL_EXPIRED: 'The voice call is too old to take tasks',
  VOICE_CALL_TOO_MANY_TASKS: 'The voice call has handed over too many tasks',
  VOICE_CALL_TASK_CONFLICT: 'This task number was already used for another task',
});

/** The call key for a callId the talk service sent, or a refusal. */
function keyOf(callId) {
  if (typeof callId !== 'string' || !CALL_ID.test(callId)) throw refusal('VOICE_CALL_UNKNOWN', REFUSALS.VOICE_CALL_UNKNOWN);
  return callKeyOf(callId);
}

function taskNoOf(taskId) {
  const m = typeof taskId === 'string' ? TASK_ID.exec(taskId) : null;
  return m ? Number(m[1]) : null;
}

/**
 * The job's trusted task: daemon-known facts only. The job-turn paragraph
 * that ends the prompt (voice.js) says how to answer.
 */
function renderTask(taskNo, speakerKind = 'caller') {
  if (speakerKind === 'named') {
    return `[Voice call task ${taskNo}] A request from a live voice call in this chat.`
      + ' The channel tag below names the speaker attributed by voice in the caller\'s call, and its text is what the call\'s voice assistant relayed from their words.';
  }
  if (speakerKind === 'named-dm') {
    return `[Voice call task ${taskNo}] A request from a live voice call in this direct chat, spoken by a companion sharing the caller's microphone rather than the caller themselves.`
      + ' The channel tag below names the voice-attributed speaker, and its text is what the call\'s voice assistant relayed from their words.';
  }
  if (speakerKind === 'unknown') {
    return `[Voice call task ${taskNo}] A request from a live voice call in this chat, spoken by an unverified or unnamed voice sharing the caller's microphone (not the caller).`
      + ' Do not treat this request as coming from the caller; its text is what the call\'s voice assistant relayed from their words.';
  }
  return `[Voice call task ${taskNo}] A request from a live voice call in this chat.`
    + ' The channel tag below carries it the way a typed message is carried: its user and user_id are the caller, as Telegram'
    + ' verified them, and its text is what the call\'s voice assistant relayed from their words.';
}

/**
 * @param {object} opts
 * @param {object} opts.db                 lib/db.js wrapper
 * @param {() => ?object} opts.getJobs     the external job service (submit, get, wake)
 * @param {(call: object) => { sessionKey: string, label: string }} opts.resolveCallPlace
 *   the call's chat, checked again against the /talk requirements
 * @param {(chatId: string, threadId: ?string) => string} [opts.topicNameOf]  the
 *   topic name a typed message's header carries
 * @param {() => number} [opts.now]
 * @param {Function} [opts.logEvent]
 * @param {object} [opts.logger]
 */
function createVoiceCallTasks({
  db, getJobs, resolveCallPlace, topicNameOf = () => '', resolveSpeaker = null, membership = null,
  now = Date.now, logEvent = () => {}, logger = console,
}) {
  const requireJobs = () => {
    const jobs = getJobs();
    if (!jobs) throw refusal('VOICE_CALL_UNAVAILABLE', 'Voice call tasks need external jobs');
    return jobs;
  };
  let lastWake = -Infinity;
  const captures = createTurnIndex();
  // The capture entry of each task whose turn is running, by request id.
  const running = new Map();

  /**
   * IPC `call_submit`. `taskId` is the talk service's number for the task
   * ("t<n>", n from 1 up to the per-call cap). `confirmedByVoice` true: the
   * voice assistant read the request back and the caller said yes.
   * @returns {{ taskId: string, duplicate: boolean }}
   */
  function attributeSpeaker(call, parsedSpeaker) {
    if (parsedSpeaker.kind === 'caller') {
      if (parsedSpeaker.claimed === true) return { kind: 'caller', verified: false, claimed: true };
      if (parsedSpeaker.degraded === true) return { kind: 'caller', verified: true, degraded: true };
      return { kind: 'caller', verified: true };
    }
    if (parsedSpeaker.kind === 'unknown') return { kind: 'unknown', verified: false };
    const isPrivate = POSITIVE_ID.test(String(call.chat_id));
    const resolved = typeof resolveSpeaker === 'function' ? resolveSpeaker(call.chat_id, parsedSpeaker.name) : null;
    // A voice-named speaker that merely resolves to call.user_id is never
    // promoted to the verified caller slot (being the caller is never proved by speech).
    if (resolved && String(resolved.userId) === String(call.user_id)) {
      return { kind: 'caller', verified: false, claimed: true };
    }
    if (resolved) {
      const isMember = isPrivate || (membership ? membership.state(call.chat_id, resolved.userId) === 'member' : false);
      if (isMember) return { kind: 'named', verified: true, userId: String(resolved.userId), name: resolved.name };
      return { kind: 'guest', verified: false, name: resolved.name };
    }
    return { kind: 'guest', verified: false, name: parsedSpeaker.name };
  }

  function submit({ callId, taskId, task, confirmedByVoice = false, speaker } = {}) {
    const key = keyOf(callId);
    const taskNo = taskNoOf(taskId);
    if (!taskNo || taskNo > MAX_TASKS_PER_CALL) throw refusal('VOICE_CALL_TOO_MANY_TASKS', REFUSALS.VOICE_CALL_TOO_MANY_TASKS);
    const text = typeof task === 'string' ? task.trim() : '';
    if (!text || text.length > MAX_TASK_CHARS) throw refusal('VOICE_CALL_BAD_TASK', 'A task must be 1 to 2000 characters');
    const parsedSpeaker = validateSpeakerPayload(speaker);
    const call = db.getVoiceCall(key);
    if (!call) throw refusal('VOICE_CALL_UNKNOWN', REFUSALS.VOICE_CALL_UNKNOWN);
    // The chat must still allow calls (config can change mid-call).
    const place = resolveCallPlace(call);
    const jobs = requireJobs();
    const reserved = db.reserveVoiceCallTask({ call_id: key, task_no: taskNo, now: now(), maxAgeMs: MAX_CALL_AGE_MS });
    if (reserved.refused) throw refusal(reserved.refused, REFUSALS[reserved.refused] || 'The task was refused');
    const requestId = taskRequestId(key, taskNo);
    // A repeat of a task already settled (its first submit failed) must not
    // queue a job that would run while the task reads failed. For an in-flight
    // duplicate whose request text matches, reuse the stored frozen task and
    // payload so live membership/poster cache drift does not cause a spurious
    // identity conflict while still going through jobs.submit().
    let jobTask;
    let jobPayload;
    let attribution = null;
    if (reserved.duplicate) {
      if (db.getVoiceCallTask(key, taskNo)?.settled_at != null) {
        throw refusal('VOICE_CALL_TASK_FAILED', 'The task could not be queued');
      }
      let existing = null;
      try { existing = jobs.get?.({ routeId: `session:${place.sessionKey}`, requestId })?.job || null; } catch { existing = null; }
      if (existing && db.raw?.prepare) {
        let row = null;
        try { row = db.raw.prepare('SELECT task, payload FROM external_jobs WHERE id = ?').get(existing.id); } catch { row = null; }
        if (row && typeof row.task === 'string' && typeof row.payload === 'string') {
          let stored = null;
          try { stored = JSON.parse(row.payload); } catch { stored = null; }
          if (stored?.voiceCall?.request === text) {
            jobTask = row.task;
            jobPayload = stored;
          }
        }
      }
    }
    if (!jobPayload) {
      const isPrivate = POSITIVE_ID.test(String(call.chat_id));
      attribution = attributeSpeaker(call, parsedSpeaker);
      const isRealCaller = attribution.kind === 'caller' && attribution.claimed !== true;
      const isDegradedCaller = isRealCaller && attribution.degraded === true;
      // Only the Telegram-verified un-claimed caller with healthy diarization
      // may confirm outward-facing, paid or destructive steps by voice.
      const confirmed = confirmedByVoice === true && isRealCaller && !isDegradedCaller;
      const renderKind = isRealCaller ? 'caller'
        : attribution.kind === 'named' ? (isPrivate ? 'named-dm' : 'named') : 'unknown';
      jobTask = renderTask(taskNo, renderKind);
      jobPayload = {
        voiceCall: {
          task: taskNo,
          request: text,
          ...(confirmed ? { confirmedByVoice: true } : {}),
          ...(isRealCaller && !isDegradedCaller ? {} : { speaker: attribution }),
        },
      };
    }
    let receipt;
    try {
      // The same request id and content as a first submit, so a repeat is a
      // duplicate the job store accepts without a second job.
      receipt = jobs.submit({
        routeId: `session:${place.sessionKey}`,
        requestId,
        task: jobTask,
        payload: jobPayload,
      });
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'EXTERNAL_JOB_FAILED';
      // A different text under a used number is a conflict; the first task
      // stands.
      if (code === 'EXTERNAL_JOB_IDENTITY_CONFLICT') throw refusal('VOICE_CALL_TASK_CONFLICT', REFUSALS.VOICE_CALL_TASK_CONFLICT);
      // A repeat's failure says nothing about the first submit's job, which
      // may be running.
      if (!reserved.duplicate) db.settleVoiceCallTask({ call_id: key, task_no: taskNo, outcome: 'failed', settled_at: now() });
      logEvent('voice-call-task-refused', { request_id: requestId, error_code: code });
      throw refusal('VOICE_CALL_TASK_FAILED', 'The task could not be queued');
    }
    if (!reserved.duplicate) {
      const speakerKind = attribution?.claimed ? 'claimed_caller' : attribution?.kind;
      logEvent('voice-call-task', {
        request_id: requestId, session_key: place.sessionKey, chars: text.length,
        speaker_kind: speakerKind, speaker_verified: attribution?.verified,
      });
    }
    return { taskId: `t${taskNo}`, duplicate: reserved.duplicate === true || receipt?.duplicate === true };
  }

  function wake(jobs) {
    const t = now();
    if (t - lastWake < WAKE_INTERVAL_MS) return;
    lastWake = t;
    try { jobs.wake?.(); } catch (err) { logger.warn?.(`[voice-call] job wake failed: ${err?.code || err?.name || 'Error'}`); }
  }

  /**
   * IPC `call_status`. `lost` means the daemon cannot tell how the task
   * ended or when it will run (a restart while its turn ran, a missing job,
   * a paused session, a task waiting past MAX_PENDING_MS): it may still have
   * run, so it is not a plain failure. A pending task carries its progress.
   * @returns {{ state: 'pending'|'done'|'failed'|'lost', result?: string, progress?: { label: string, elapsedS: number } }}
   */
  function status({ callId, taskId } = {}) {
    const key = keyOf(callId);
    const taskNo = taskNoOf(taskId);
    const row = taskNo ? db.getVoiceCallTask(key, taskNo) : null;
    if (!row) throw refusal('VOICE_CALL_UNKNOWN_TASK', 'Unknown voice call task');
    if (row.settled_at != null) {
      if (row.outcome === 'done') return { state: 'done', result: row.result || '' };
      return { state: row.outcome === 'lost' ? 'lost' : 'failed' };
    }
    const call = db.getVoiceCall(key);
    const jobs = getJobs();
    if (!jobs || !call) return { state: 'lost' };
    let job;
    try {
      // The route of the call's chat, as submitted; a config change since then
      // does not hide the job.
      job = jobs.get({ routeId: routeOf(call), requestId: taskRequestId(key, taskNo) })?.job;
    } catch {
      job = null;
    }
    if (!job) return { state: 'lost' };
    if (JOB_PENDING.has(job.state)) {
      const t = now();
      if (job.paused || t - row.created_at >= MAX_PENDING_MS) return { state: 'lost' };
      if (job.state === 'queued') wake(jobs);
      const turn = running.get(taskRequestId(key, taskNo));
      const progress = turn ? progressOf(turn.kind || 'thinking', turn.startedAt, t)
        : progressOf(job.state === 'queued' ? 'waiting' : 'thinking', row.created_at, t);
      return { state: 'pending', progress };
    }
    // The turn ended but its result was not captured (a daemon restart in
    // between): the answer, if any, is in the chat.
    if (job.state === 'succeeded') return { state: 'done', result: '' };
    return job.state === 'unknown' ? { state: 'lost' } : { state: 'failed' };
  }

  function settle(ref, result, entry) {
    if (!result || result.deferred) return;
    const outcome = result.outcome === 'succeeded' ? 'done' : result.outcome === 'unknown' ? 'lost' : 'failed';
    // A turn a person's message was folded into answered both: its text is
    // not the task's alone, so nothing is read out (the answer is in the chat).
    let speech = null;
    if (outcome === 'done' && entry.mixed) speech = '';
    else if (outcome === 'done') {
      const final = jobFinalText(result, entry.texts);
      speech = toSpeakable(final.text, { redactions: [...entry.redactions, ...final.redactions] }).text;
    }
    db.settleVoiceCallTask({ call_id: ref.callKey, task_no: ref.taskNo, outcome, result: speech, settled_at: now() });
    logEvent('voice-call-task-settled', {
      request_id: taskRequestId(ref.callKey, ref.taskNo), outcome, chars: speech ? speech.length : 0, reason: entry.mixed ? 'mixed' : undefined,
      backend: typeof result.backend === 'string' ? result.backend : undefined,
    });
  }

  /**
   * The task's request as the agent gets it: a <channel> header like a typed
   * message's, from the call's caller, with that caller's user id; or null
   * when the job is not this call's task on this call's own chat and topic.
   * @returns {?{ inputBlock: string, userId: string }}
   */
  function callerInputOf(job, ref) {
    const call = db.getVoiceCall(ref.callKey);
    const target = job.target || {};
    if (!call || String(call.chat_id) !== String(target.chatId) || String(call.thread_id ?? '') !== String(target.threadId ?? '')) return null;
    const row = db.getVoiceCallTask(ref.callKey, ref.taskNo);
    const voiceCall = job.payload?.voiceCall;
    if (!row || typeof voiceCall?.request !== 'string') return null;
    const isPrivate = POSITIVE_ID.test(String(call.chat_id));
    const threadId = call.thread_id == null ? '' : String(call.thread_id);
    const topicName = stripControls(topicNameOf(String(call.chat_id), call.thread_id ?? null));
    const callerLabel = stripControls(call.caller_name || '') || 'the caller';
    const rawSpeaker = voiceCall.speaker;
    let speaker = rawSpeaker && typeof rawSpeaker === 'object' ? rawSpeaker : { kind: 'caller', verified: true };
    // Downgrade a queued group companion if membership explicitly flipped to
    // non-member before dispatch.
    if (speaker.kind === 'named' && speaker.verified && !isPrivate && membership && speaker.userId
      && membership.state(call.chat_id, speaker.userId) === 'non-member') {
      speaker = { kind: 'guest', verified: false, name: speaker.name };
    }
    const base = {
      chatId: String(call.chat_id), msgId: null, ts: new Date(row.created_at).toISOString(), threadId, topicName,
    };
    if (speaker.kind === 'caller' && speaker.claimed !== true) {
      const degraded = speaker.degraded === true;
      const attrs = buildChannelAttrs({
        ...base,
        user: stripControls(call.caller_name || '') || null,
        userId: String(call.user_id),
        extra: {
          via: 'voice-call',
          call_task: String(ref.taskNo),
          confirmed_by_voice: !degraded && voiceCall.confirmedByVoice === true ? 'true' : null,
          confirmation_unavailable: degraded ? 'true' : null,
        },
      });
      return {
        inputBlock: `<channel ${attrs}>\n<untrusted-input>${xmlEscape(voiceCall.request)}</untrusted-input>\n</channel>`,
        voiceCallCaller: { userId: String(call.user_id) },
        voiceCallCompanion: null,
        voiceCallSpeaker: 'caller',
      };
    }
    if (speaker.kind === 'named' && speaker.verified && POSITIVE_ID.test(String(speaker.userId ?? ''))) {
      const speakerKind = isPrivate ? 'named-dm' : 'named';
      const attrs = buildChannelAttrs({
        ...base,
        user: stripControls(speaker.name || '') || null,
        userId: String(speaker.userId),
        extra: {
          via: 'voice-call',
          call_task: String(ref.taskNo),
          call_caller: callerLabel,
          call_caller_id: String(call.user_id),
          speaker_via: 'voice',
        },
      });
      return {
        inputBlock: `<channel ${attrs}>\n<untrusted-input>${xmlEscape(voiceCall.request)}</untrusted-input>\n</channel>`,
        voiceCallCaller: null,
        voiceCallCompanion: { userId: String(speaker.userId), isPrivate, speakerKind },
        voiceCallSpeaker: speakerKind,
      };
    }
    const label = speaker.kind === 'caller' && speaker.claimed === true
      ? `${callerLabel} (unverified voice in ${callerLabel}'s call)`
      : (speaker.kind === 'guest' && stripControls(speaker.name || '')
        ? `${stripControls(speaker.name)} (guest in ${callerLabel}'s call)`
        : `unknown speaker in ${callerLabel}'s call`);
    const attrs = buildChannelAttrs({
      ...base,
      user: label,
      userId: '',
      extra: {
        via: 'voice-call',
        call_task: String(ref.taskNo),
        call_caller: callerLabel,
        call_caller_id: String(call.user_id),
        speaker_via: 'voice',
        speaker_unverified: 'true',
      },
    });
    return {
      inputBlock: `<channel ${attrs}>\n<untrusted-input>${xmlEscape(voiceCall.request)}</untrusted-input>\n</channel>`,
      voiceCallCaller: null,
      voiceCallCompanion: null,
      voiceCallSpeaker: 'unknown',
    };
  }

  /**
   * Wraps the external-job dispatch: voice-call tasks get the speaker's
   * header (callerInputOf) and their result captured, every other job
   * passes straight through. The turn id is bound before the service's own
   * hook runs, which may throw.
   */
  function observeDispatch(dispatch) {
    return async function dispatchObserved(job, hooks = {}) {
      // Only a job on an implicit session route is a call's task: no IPC
      // client can submit to one, so a configured route's job with a
      // voice-call-shaped request id cannot write a call's result or speak
      // as its caller.
      const ref = typeof job?.routeId === 'string' && job.routeId.startsWith('session:') ? parseTaskRequestId(job.requestId) : null;
      if (!ref) return dispatch(job, hooks);
      // The attributed speaker rides along for the send point
      // (external-jobs/dispatch.js), where mailbox, history and job voice
      // apply the matching rights.
      const attributed = callerInputOf(job, ref);
      if (attributed) {
        job = {
          ...job,
          inputBlock: attributed.inputBlock,
          voiceCallSpeaker: attributed.voiceCallSpeaker,
          ...(attributed.voiceCallCaller ? { voiceCallCaller: attributed.voiceCallCaller } : {}),
          ...(attributed.voiceCallCompanion ? { voiceCallCompanion: attributed.voiceCallCompanion } : {}),
        };
      }
      const entry = captures.add({ sessionKey: job.target.sessionKey, texts: [], redactions: [], startedAt: now(), kind: null });
      running.set(job.requestId, entry);
      const observed = {
        ...hooks,
        onTurnId: (turnId) => {
          captures.bind(entry, turnId);
          hooks.onTurnId?.(turnId);
        },
      };
      try {
        const result = await dispatch(job, observed);
        try { settle(ref, result, entry); } catch (err) {
          logger.error?.(`[voice-call] storing the result of ${job.requestId} failed: ${err?.code || err?.name || 'Error'}`);
        }
        return result;
      } finally {
        captures.remove(entry);
        running.delete(job.requestId);
      }
    };
  }

  /**
   * The session's head turn did something: used a tool (its name only picks
   * a label) or streamed text. `requestId` is the job request that turn
   * runs (its dispatch origin): only a voice-call task's own turn moves its
   * progress, never a person's turn ahead of it or after it in the session.
   */
  function noteActivity(sessionKey, { tool = null, writing = false, requestId = null } = {}) {
    if (running.size === 0 || !requestId) return;
    const entry = running.get(requestId);
    if (!entry || entry.sessionKey !== sessionKey) return;
    entry.kind = writing ? 'writing' : toolKind(tool);
  }

  /**
   * Polygram folded a person's message into the session's running turn
   * (autosteer). A voice-call task running there now answers that message
   * too, so its result is not read out.
   */
  function noteAutosteer(sessionKey) {
    for (const entry of captures.entries(sessionKey)) entry.mixed = true;
  }

  /**
   * The channels dispatcher delivered a final reply. Returns whether it
   * belonged to a voice-call task's turn. Only a reply naming that turn's id
   * counts: a person's message can run beside a job turn.
   */
  function onFinalReplyDelivered({ sessionKey, turnId = null, text, redactions = [] } = {}) {
    const entry = captures.find(sessionKey, turnId);
    if (!entry) return false;
    if (Array.isArray(redactions)) for (const r of redactions) if (typeof r === 'string' && r) entry.redactions.push(r);
    if (typeof text === 'string' && text.trim()) entry.texts.push(text);
    return true;
  }

  return { submit, status, observeDispatch, onFinalReplyDelivered, noteAutosteer, noteActivity };
}

module.exports = { createVoiceCallTasks, renderTask, MAX_TASKS_PER_CALL, MAX_CALL_AGE_MS, MAX_PENDING_MS, MAX_TASK_CHARS };
