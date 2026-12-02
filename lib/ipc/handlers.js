// The op set the IPC server registers.
//
// Assembled here rather than inline at the call site so tests exercise the SAME
// object production serves. A test that builds its own handler map proves the
// transport works and nothing about which ops a running daemon actually answers
// — it would keep passing after an op was dropped.

'use strict';

const { buildBusySnapshot } = require('../queue-utils');
const { REFUSAL, refusal } = require('../mailbox/rules');
const { isReservedRouteId, JOB_BACKENDS } = require('../external-jobs/runtime');
const {
  assertClosedQualificationRequest,
  projectQualificationResponse,
} = require('../ops/clean-restart-qualification');

// Implicit and reserved routes belong to the mailbox inside the daemon. An
// IPC client may not submit to them or ask for their status, or a session
// address would become a way to reach any session of the bot. external_job_get
// still reads one job by its exact request id, as for configured routes.
function publicRoute(input) {
  if (isReservedRouteId(input?.routeId)) throw Object.assign(new Error('External job route is unavailable'), { code: 'EXTERNAL_JOB_ROUTE_UNAVAILABLE' });
  return input;
}

/**
 * @param {object} opts
 * @param {string} opts.botName
 * @param {object} opts.daemonIdentity
 * @param {() => Map<string, number>} opts.getInFlightHandlers — read late, not
 *   captured: the dispatcher's map is assigned during boot and replaced on
 *   reload, so a value bound at wiring time can go stale.
 * @param {() => Promise<Iterable<string>>|Iterable<string>} [opts.getBackgroundSessions]
 *   — the sessions whose process is still working with no handler in flight
 *   (see listWorkingSessions), read at call time.
 * @param {(req) => any} opts.handleSendOverIpc
 * @param {(req) => any} opts.requestDeployRestart
 * @param {(req) => any} opts.requestForegroundCanaryTarget
 * @param {() => any} opts.inspectCleanRestartQualification
 * @param {object} [opts.mailbox] — the session mailbox. send and reply take
 *   the caller's session token separately from the message fields; identify
 *   takes only a token; submit is for configured system senders and has none.
 * @param {object} [opts.history] — scoped transcript reads; history_query
 *   takes the caller's session scope token separately from the query fields.
 * @param {object} [opts.voiceCalls] — live voice calls; call_validate checks
 *   a Mini App's Telegram initData and start token and opens the call;
 *   call_submit / call_status hand a call's tasks to the chat's agent and
 *   read their results; call_end hands the transcript to the chat's
 *   session without posting it. The callId the
 *   daemon issued is the permission check on all four.
 */
function createIpcHandlers({
  botName,
  daemonIdentity,
  getInFlightHandlers,
  getBackgroundSessions = () => [],
  handleSendOverIpc,
  requestDeployRestart,
  requestForegroundCanaryTarget,
  inspectCleanRestartQualification,
  externalJobs = null,
  notifications = null,
  mailbox = null,
  history = null,
  voiceCalls = null,
} = {}) {
  const requireJobs = () => {
    if (!externalJobs) throw new Error('External jobs are not enabled');
    return externalJobs;
  };
  const requireNotifications = () => { if (!notifications) throw new Error('Recorded notifications are disabled'); return notifications; };
  const requireMailbox = () => { if (!mailbox) throw refusal(REFUSAL.disabled, 'Mailbox is disabled'); return mailbox; };
  const requireHistory = () => { if (!history) throw new Error('History reads are not available'); return history; };
  const requireVoiceCalls = () => { if (!voiceCalls) throw Object.assign(new Error('Voice calls are not available'), { code: 'VOICE_CALL_UNAVAILABLE' }); return voiceCalls; };
  const requestData = ({ op, id, secret, ...request }) => request;
  const linked = (mailbox, result) => (typeof mailbox.linked === 'function' ? mailbox.linked(result) : result);
  return {
    notify: (req) => requireNotifications().notify(requestData(req)),
    notification_get: (req) => requireNotifications().get(requestData(req)),
    notification_reinspect: (req) => requireNotifications().reinspect(requestData(req)),
    notification_status: (req) => requireNotifications().scopedStatus(req.scope),
    notification_wake: (req) => { const { scope, ...input } = requestData(req); return requireNotifications().schedule(scope, input); },
    // A receipt carries its card's link once the card is posted, so the
    // sender can point at the message.
    mailbox_send: (req) => { const { token, ...input } = requestData(req); const m = requireMailbox(); return linked(m, m.send(token, input)); },
    mailbox_reply: (req) => { const { token, ...input } = requestData(req); const m = requireMailbox(); return linked(m, m.reply(token, input)); },
    mailbox_submit: (req) => { const m = requireMailbox(); return linked(m, m.submit(requestData(req))); },
    mailbox_identify: (req) => requireMailbox().identify(requestData(req)),
    mailbox_directory: (req) => { const { token, ...input } = requestData(req); return requireMailbox().directory(token, input); },
    mailbox_open: (req) => { const { token, ...input } = requestData(req); return requireMailbox().open(token, input); },
    history_query: (req) => { const { token, ...input } = requestData(req); return requireHistory().query(token, input); },
    // A group caller's membership is refreshed first (it asks Telegram);
    // the checks themselves are synchronous.
    call_validate: async (req) => {
      const { initData, startToken } = requestData(req);
      const calls = requireVoiceCalls();
      await calls.prepare?.({ startToken });
      return calls.validate({ initData, startToken });
    },
    call_submit: async (req) => {
      const { callId, taskId, task, confirmedByVoice, role } = requestData(req);
      const calls = requireVoiceCalls();
      const asked = typeof role === 'string' && role ? role : null;
      await calls.prepare?.({ callId, ...(asked ? { role: asked } : {}) });
      // true only when the voice assistant read the request back and the caller said yes
      return calls.submit({ callId, taskId, task, ...(confirmedByVoice === true ? { confirmedByVoice: true } : {}), ...(asked ? { role: asked } : {}) });
    },
    call_status: (req) => { const { callId, taskId } = requestData(req); return requireVoiceCalls().status({ callId, taskId }); },
    call_end: (req) => { const { callId, transcript, reason } = requestData(req); return requireVoiceCalls().end({ callId, transcript, reason }); },
    // Google Meet bots (lib/voice-call/meet.js): what the talk service must
    // do, the one-time hand-over of a request, its Recall bot, a mode
    // switched in the meeting, and a calendar event the bot is invited to.
    meet_poll: () => requireVoiceCalls().meet.poll(),
    meet_claim: async (req) => {
      const { requestId } = requestData(req);
      const calls = requireVoiceCalls();
      // The starter's membership in the role chats, for the talker's role list.
      await calls.prepare?.({ requestId });
      return calls.meet.claim({ requestId });
    },
    meet_update: (req) => { const { callId, botId } = requestData(req); return requireVoiceCalls().meet.update({ callId, botId }); },
    meet_mode: (req) => { const { callId, mode } = requestData(req); return requireVoiceCalls().meet.setMode({ callId, mode }); },
    meet_request: (req) => {
      const { eventKey, link, organizerEmail, verified } = requestData(req);
      return requireVoiceCalls().meet.requestFromCalendar({ eventKey, link, organizerEmail, verified: verified === true });
    },
    external_jobs_info: () => externalJobs?.info() ?? { protocolVersion: 1, enabled: false, supportedBackends: [...JOB_BACKENDS] },
    external_job_submit: (req) => requireJobs().submit(publicRoute(requestData(req))),
    external_job_get: (req) => requireJobs().get(requestData(req)),
    external_jobs_status: (req) => requireJobs().status(publicRoute(requestData(req))),
    ping: async () => ({ pong: true, bot: botName }),

    identity: async () => ({ bot: botName, ...daemonIdentity }),

    // Deploy pre-flight: what would restarting this daemon interrupt right now?
    // Counts and session keys only — enough to decide, nothing quotable.
    // The handler map is copied before the probes' wait, in the same step the
    // probes skip the sessions it names, so a handler that ends meanwhile is
    // still counted.
    busy: async () => {
      const handlers = typeof getInFlightHandlers === 'function' ? getInFlightHandlers() : null;
      const inFlightHandlers = handlers ? new Map(handlers) : null;
      return buildBusySnapshot({ inFlightHandlers, backgroundSessions: await getBackgroundSessions(), botName });
    },

    deploy_restart: (req) => requestDeployRestart(req),

    foreground_canary_target: (req) => requestForegroundCanaryTarget(req),

    clean_restart_qualification: async (req) => {
      assertClosedQualificationRequest(req);
      let observation = null;
      try {
        observation = typeof inspectCleanRestartQualification === 'function'
          ? await inspectCleanRestartQualification()
          : null;
      } catch {}
      return projectQualificationResponse({
        botName,
        daemonIdentity,
        observation,
      });
    },

    send: (req) => handleSendOverIpc(req),
  };
}

module.exports = { createIpcHandlers };
