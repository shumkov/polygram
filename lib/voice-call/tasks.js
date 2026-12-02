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
 * to typed text. A task may name a role (docs/voice-call-roles-spec.md,
 * "Phase 2"): its job then goes to that role's session, checked as a call
 * started there would be, and its header names the role's chat and topic.
 * The task row records the route its job went to; only a job on that
 * implicit session route (no IPC client can submit there) gets the header
 * and has its result captured, and a task number is never reused for
 * another route.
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

const CALL_ID = /^[A-Za-z0-9_-]{22}$/;
const TASK_ID = /^t([1-9]\d?)$/;
const MAX_TASK_CHARS = 2000;
// A task's result is the talker's reference for a dialogue about it: its
// whole answer in speakable form, tables as lines, up to this many
// characters (the talker speaks only its gist unless asked).
const MAX_RESULT_CHARS = 3000;
const MAX_TASKS_PER_CALL = 30;
// A call may hand over tasks for two hours after it started: the agent's
// maximum call is one hour, and a row left active by a lost talk service
// must not take tasks forever.
const MAX_CALL_AGE_MS = 2 * 60 * 60 * 1000;
// A queued task wakes the job scheduler at most this often (the page polls
// every 2 s), so it starts soon after its session goes idle instead of at
// the minute tick.
const WAKE_INTERVAL_MS = 2_000;
const JOB_PENDING = new Set(['queued', 'running']);

// The implicit route of a call's home. A call needs an isolated topic, whose
// session key is `<chat>:<topic>`, or a chat's own. A task row records its
// own route; rows from before that went to the home.
const routeOf = (call) => `session:${call.thread_id ? `${call.chat_id}:${call.thread_id}` : call.chat_id}`;
const taskRouteOf = (row, call) => row.route_id ?? routeOf(call);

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
function renderTask(taskNo, { meet = false, role = false } = {}) {
  if (meet) {
    const where = role ? 'for this topic\'s role, asked of Shumabit in a Google Meet meeting started from another chat'
      : 'asked of Shumabit in a Google Meet meeting started from this chat';
    return `[Google Meet task ${taskNo}] A request ${where}.`
      + ' The channel tag below names the person who brought Shumabit to the meeting (as Telegram verified them), not who asked:'
      + ' anyone in the meeting may have asked it, and its text is what Shumabit relayed from the meeting.';
  }
  return `[Voice call task ${taskNo}] A request ${role ? 'for this topic\'s role from a live voice call started in another chat' : 'from a live voice call in this chat'}.`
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
 * @param {(sessionKey: string) => boolean} [opts.hasBackgroundWork]  whether
 *   the session's process still runs background work (a detached shell, a
 *   subagent) that an earlier turn started
 * @param {() => number} [opts.now]
 * @param {Function} [opts.logEvent]
 * @param {object} [opts.logger]
 */
function createVoiceCallTasks({
  db, getJobs, resolveCallPlace, resolveRolePlace = () => null, topicNameOf = () => '', hasBackgroundWork = () => false,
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
   * voice assistant read the request back and the caller said yes. `role`:
   * a mailbox role to ask instead of the home (refused before any row when
   * the caller could not call there).
   * @returns {{ taskId: string, duplicate: boolean }}
   */
  function submit({ callId, taskId, task, confirmedByVoice = false, role = null } = {}) {
    const key = keyOf(callId);
    const taskNo = taskNoOf(taskId);
    if (!taskNo || taskNo > MAX_TASKS_PER_CALL) throw refusal('VOICE_CALL_TOO_MANY_TASKS', REFUSALS.VOICE_CALL_TOO_MANY_TASKS);
    const text = typeof task === 'string' ? task.trim() : '';
    if (!text || text.length > MAX_TASK_CHARS) throw refusal('VOICE_CALL_BAD_TASK', 'A task must be 1 to 2000 characters');
    const call = db.getVoiceCall(key);
    if (!call) throw refusal('VOICE_CALL_UNKNOWN', REFUSALS.VOICE_CALL_UNKNOWN);
    // A Google Meet bot's task: none at all from a meeting its organizer did
    // not bring it to. Its confirmation is the starter's yes to a read-back,
    // which the talk service passes only when the starter was speaking.
    const meet = call.kind === 'meet';
    if (meet && call.tasks_allowed !== 1) throw refusal('MEET_NO_TASKS', 'This meeting takes no tasks');
    // The chat must still allow calls (config can change mid-call).
    const place = resolveCallPlace(call);
    // A role, checked again now: the home's own role is the home.
    const rolePlace = resolveRolePlace(call, role, place);
    const target = rolePlace || place;
    const routeId = `session:${target.sessionKey}`;
    const jobs = requireJobs();
    const reserved = db.reserveVoiceCallTask({
      call_id: key, task_no: taskNo, now: now(), maxAgeMs: MAX_CALL_AGE_MS, route_id: routeId, homeRoute: routeOf(call),
    });
    if (reserved.refused) throw refusal(reserved.refused, REFUSALS[reserved.refused] || 'The task was refused');
    const requestId = taskRequestId(key, taskNo);
    // A repeat of a task already settled (its first submit failed) must not
    // queue a job that would run while the task reads failed.
    if (reserved.duplicate && db.getVoiceCallTask(key, taskNo)?.settled_at != null) {
      throw refusal('VOICE_CALL_TASK_FAILED', 'The task could not be queued');
    }
    let receipt;
    try {
      // The same request id and content as a first submit, so a repeat is a
      // duplicate the job store accepts without a second job.
      receipt = jobs.submit({
        routeId,
        requestId,
        task: renderTask(taskNo, { meet, role: Boolean(rolePlace) }),
        payload: {
          voiceCall: {
            task: taskNo, request: text, ...(confirmedByVoice === true ? { confirmedByVoice: true } : {}), ...(meet ? { meet: true } : {}),
            ...(rolePlace ? { role: rolePlace.role } : {}),
          },
        },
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
      logEvent('voice-call-task', { request_id: requestId, session_key: target.sessionKey, chars: text.length, ...(rolePlace ? { role: rolePlace.role } : {}) });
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
   * IPC `call_status`. `lost` means the daemon cannot tell what became of
   * the task (its job is gone, or its turn's outcome is unknown): it may
   * still have run, so it is not a plain failure. A task whose job is queued
   * or running is pending however long it waits (a call lasts at most an
   * hour): its phase, its place in its session's queue when queued (1 runs
   * next), and its progress.
   * @returns {{ state: 'pending'|'done'|'failed'|'lost', result?: string, phase?: 'queued'|'running', position?: number,
   *   progress?: { label: string, elapsedS: number } }}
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
      // The route the task was submitted to; a config change since then
      // does not hide the job.
      job = jobs.get({ routeId: taskRouteOf(row, call), requestId: taskRequestId(key, taskNo) })?.job;
    } catch {
      job = null;
    }
    if (!job) return { state: 'lost' };
    if (JOB_PENDING.has(job.state)) {
      const t = now();
      const queued = job.state === 'queued';
      if (queued && !job.paused) wake(jobs);
      const turn = running.get(taskRequestId(key, taskNo));
      const progress = turn ? progressOf(turn.kind || 'thinking', turn.startedAt, t)
        : progressOf(job.paused ? 'paused' : queued ? 'waiting' : 'thinking', row.created_at, t);
      if (!queued) return { state: 'pending', phase: 'running', progress };
      let position;
      try { position = 1 + jobs.queuedAhead(job); } catch { position = undefined; }
      return Number.isSafeInteger(position) ? { state: 'pending', phase: 'queued', position, progress } : { state: 'pending', phase: 'queued', progress };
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
      speech = toSpeakable(final.text, { redactions: [...entry.redactions, ...final.redactions], maxChars: MAX_RESULT_CHARS, keepTables: true }).text;
    }
    db.settleVoiceCallTask({ call_id: ref.callKey, task_no: ref.taskNo, outcome, result: speech, settled_at: now() });
    logEvent('voice-call-task-settled', {
      request_id: taskRequestId(ref.callKey, ref.taskNo), outcome, chars: speech ? speech.length : 0, reason: entry.mixed ? 'mixed' : undefined,
      backend: typeof result.backend === 'string' ? result.backend : undefined,
    });
  }

  /**
   * The task's request as the agent gets it: a <channel> header like a typed
   * message's, from the call's caller, with that caller's user id, in the
   * job's own chat and topic (the home, or the role's); or null when the job
   * is not on the route its task row recorded.
   * A Google Meet task names its starter the same way, with via="meet" and
   * confirmed_by_voice="true" when the starter confirmed a read-back in the
   * meeting; `meet` tells the send point to give it a job's powers, not a
   * typed message's.
   * @returns {?{ inputBlock: string, userId: string, meet: boolean }}
   */
  function callerInputOf(job, ref) {
    const call = db.getVoiceCall(ref.callKey);
    const row = call ? db.getVoiceCallTask(ref.callKey, ref.taskNo) : null;
    const voiceCall = job.payload?.voiceCall;
    if (!row || job.routeId !== taskRouteOf(row, call) || typeof voiceCall?.request !== 'string') return null;
    const target = job.target || {};
    if (target.chatId == null) return null;
    const chatId = String(target.chatId);
    const threadId = target.threadId == null ? '' : String(target.threadId);
    const meet = call.kind === 'meet';
    const attrs = buildChannelAttrs({
      chatId, msgId: null, user: call.caller_name, userId: String(call.user_id),
      ts: new Date(row.created_at).toISOString(), threadId, topicName: topicNameOf(chatId, target.threadId ?? null),
      extra: meet
        ? { via: 'meet', call_task: String(ref.taskNo), confirmed_by_voice: voiceCall.confirmedByVoice === true ? 'true' : null }
        : { via: 'voice-call', call_task: String(ref.taskNo), confirmed_by_voice: voiceCall.confirmedByVoice === true ? 'true' : null },
    });
    return {
      inputBlock: `<channel ${attrs}>\n<untrusted-input>${xmlEscape(voiceCall.request)}</untrusted-input>\n</channel>`,
      userId: String(call.user_id),
      meet,
    };
  }

  /**
   * Wraps the external-job dispatch: voice-call tasks get the caller's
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
      // Only the job on the route its task row recorded is the task's: a
      // job with the same request id elsewhere neither speaks as the caller
      // nor writes the task's result.
      const call = db.getVoiceCall(ref.callKey);
      const row = call ? db.getVoiceCallTask(ref.callKey, ref.taskNo) : null;
      if (!row || job.routeId !== taskRouteOf(row, call)) return dispatch(job, hooks);
      // The caller rides along for the send point (external-jobs/dispatch.js),
      // where the mailbox and the history command give the task a typed
      // message's rights.
      const caller = callerInputOf(job, ref);
      if (caller) job = { ...job, inputBlock: caller.inputBlock, voiceCallCaller: { userId: caller.userId, ...(caller.meet ? { meet: true } : {}) } };
      const entry = captures.add({ sessionKey: job.target.sessionKey, texts: [], redactions: [], startedAt: now(), kind: null });
      running.set(job.requestId, entry);
      const observed = {
        ...hooks,
        // Background work an earlier turn left running does not hold the
        // job back. When it finishes, the CLI folds its notification into
        // the job's turn, and the reply about it may name no turn, so the
        // head-turn fallback would read it out as the task's answer. A task
        // admitted then is mixed: nothing is read out, the answer is in the
        // chat. A failed check counts as busy.
        onSend: () => {
          let busy;
          try { busy = hasBackgroundWork(entry.sessionKey) === true; } catch { busy = true; }
          if (busy) entry.mixed = true;
          hooks.onSend?.();
        },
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
   * belonged to a voice-call task's turn: a reply naming that turn's id, or
   * one naming no turn (the channels reply tool often names none) while the
   * task's job is the session's head turn (`requestId`, the head turn's
   * dispatch origin, as for progress). A reply naming another turn is never
   * the task's. A person's message folded into the task's turn makes it
   * mixed (noteAutosteer), so nothing is read out then.
   */
  function onFinalReplyDelivered({ sessionKey, turnId = null, requestId = null, text, redactions = [] } = {}) {
    let entry = captures.find(sessionKey, turnId);
    if (!entry && turnId == null && typeof requestId === 'string') {
      const head = running.get(requestId);
      if (head && head.sessionKey === sessionKey) entry = head;
    }
    if (!entry) return false;
    if (Array.isArray(redactions)) for (const r of redactions) if (typeof r === 'string' && r) entry.redactions.push(r);
    if (typeof text === 'string' && text.trim()) entry.texts.push(text);
    return true;
  }

  return { submit, status, observeDispatch, onFinalReplyDelivered, noteAutosteer, noteActivity };
}

module.exports = { createVoiceCallTasks, renderTask, MAX_TASKS_PER_CALL, MAX_CALL_AGE_MS, MAX_TASK_CHARS };
