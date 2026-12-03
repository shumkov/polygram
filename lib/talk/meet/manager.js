/**
 * Shumabit in Google Meet, the talk service's side (docs/meet-bot-spec.md).
 *
 * Every few seconds the manager asks the daemon what to do (IPC meet_poll):
 *   - a requested meeting is claimed once (meet_claim gives its callId), opened
 *     as a call in the registry (caps, silence end, transcript and the end
 *     job are the call's), and a Recall bot is sent with our bot page as its
 *     camera and microphone (recall.js); the bot's id goes back to the daemon;
 *   - a mode switched from Telegram (/meet <mode>) reaches the brain;
 *   - a stopped meeting ends.
 *
 * The bot page (voice-call/web/meet-bot.html) trades the single-use page
 * token in its URL fragment for a page key, connects its GPT-Live session
 * here (the call engine, with the meeting brain as `call.meeting`), long-polls
 * gate commands (each poll is its heartbeat) and reports what the gate did.
 * Recall's webhook brings who speaks and the Meet chat; it is verified with
 * the workspace secret before anything in it is read.
 *
 * The brain (meeting.js) decides the gate, the modes and what a chat line
 * asks; this module carries its decisions out: gate commands to the page,
 * instructions and notes to GPT-Live's sideband, lines to the Meet chat,
 * modes to the daemon, tasks to the daemon (a chat question as a chat-only
 * task), results to the Meet chat.
 *
 * A meeting ends as a call does (registry drop): the bot leaves, the
 * session closes, the transcript goes to the daemon (finalize.js). Call ids
 * and bot ids are kept in its state directory until then, so a restart
 * after a crash sends the bots away and ends their calls.
 *
 * Logs carry ids, codes and timings, never what was said or typed.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { createMeetingBrain, isStarterSpeaker } = require('./meeting');
const { verifyRecallRequest, parseRecallEvent, MAX_CHAT_CHARS } = require('./recall');
const { readSmallFile } = require('../llm-config');

const BOT_NAME = 'Shumabit (AI)';
const DEFAULT_POLL_MS = 2_000;
const STATUS_JOINING_MS = 10_000;
const STATUS_IN_CALL_MS = 60_000;
const NEXT_HOLD_MS = 20_000;
const MAX_COMMANDS = 32;
const MAX_REPORT_EVENTS = 50;
// Log lines a bot page's own failure reports may take, per meeting.
const MAX_PAGE_DIAGNOSTICS = 20;
const KEY = /^[A-Za-z0-9_-]{22,64}$/;
const SEGMENT_BYTES = 18;
const TOKEN_BYTES = 24;
const DISCLOSURE = 'UMI\'s AI assistant Shumabit is in this call. It listens to this call and answers when called by name. Audio is processed by Recall.ai and OpenAI. Say or type "Shumabit, leave" to remove it. / Шумабит (ИИ) — ассистент UMI: слушает встречу и отвечает, когда его зовут по имени. Чтобы убрать его, скажите «Шумабит, выйди».';
const MODE_LINES = Object.freeze({
  chat: 'Mode: chat. I answer in this chat and speak only when you call me by name. Say "Shumabit, join the conversation" to let me talk, or "Shumabit, just listen".',
  listen: 'Mode: listen. I only listen and take notes. Say "Shumabit, chat only" or "Shumabit, join the conversation" to change it.',
  talk: 'Mode: talk. I join the conversation. Say "Shumabit, chat only" to make me quiet, or "Shumabit, just listen".',
});
const LOCKED_LINE = 'Mode: listen. This meeting\'s organizer did not bring me, so I only listen and take notes.';

// Recall's sub-codes of an ended bot, as our end reasons.
function endReasonOf({ code, subCode }) {
  if (code === 'fatal') return 'bot-failed';
  if (/waiting_room|kicked|denied|not_admitted|rejected/.test(String(subCode || ''))) return 'not-admitted';
  return 'meeting-ended';
}

function createMeetManager({
  daemon, registry, openai, recall, submitTask, refreshTask,
  publicBase, webhookSecretFile = null, loginGroupId = null, readFile = (file) => readSmallFile(file, { ownerOnly: true }),
  stateDir = null, maxCalls = 8, pollMs = DEFAULT_POLL_MS, statusMs = { joining: STATUS_JOINING_MS, inCall: STATUS_IN_CALL_MS },
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, logger = console,
}) {
  if (!/^https:\/\/[^/\s]+(\/[^\s]*)?$/.test(String(publicBase))) throw new TypeError('the Meet bot needs the talk service\'s public https base');
  const base = String(publicBase).replace(/\/+$/, '');
  const meetings = new Map(); // callId → meeting
  const byRequest = new Map();
  const byHook = new Map();
  const byToken = new Map();
  const byPageKey = new Map();
  const claiming = new Set();
  const leaving = new Set(); // leave requests in flight, awaited at stop
  const dir = stateDir || null;
  let pollTimer = null;
  let polling = false;
  let stopped = false;
  let warnedNoSecret = false;
  const ref = (callId) => String(callId).slice(0, 6);
  const random = (bytes) => crypto.randomBytes(bytes).toString('base64url');

  // --- the state directory: what a crash must not lose ---------------------
  function stateFile(callId) { return dir ? path.join(dir, `${crypto.createHash('sha256').update(callId).digest('hex').slice(0, 24)}.json`) : null; }
  function save(m) {
    const file = stateFile(m.callId);
    if (!file) return;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify({ callId: m.callId, botId: m.botId || null }), { mode: 0o600 });
    } catch (err) {
      logger.error?.(`[meet] state not saved ref=${ref(m.callId)} code=${err?.code || 'unknown'}`);
    }
  }
  function forget(callId) {
    const file = stateFile(callId);
    if (file) { try { fs.unlinkSync(file); } catch {} }
  }

  /** After a crash: the bots of the last run leave and their calls end. */
  async function resume() {
    if (!dir) return;
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return; }
    for (const name of names) {
      const file = path.join(dir, name);
      let saved = null;
      try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      if (saved && KEY.test(String(saved.callId))) {
        if (saved.botId) await recall.leave(saved.botId).catch((err) => logger.log?.(`[meet] leftover bot leave code=${err?.code || 'unknown'}`));
        await daemon.endCall({ callId: saved.callId, transcript: '', reason: 'service-restart' })
          .catch((err) => logger.log?.(`[meet] leftover call end code=${err?.code || 'unknown'}`));
      }
      try { fs.unlinkSync(file); } catch {}
    }
  }

  // --- talking to the page, GPT-Live and the Meet chat ---------------------
  function push(m, cmd) {
    if (cmd === 'close') m.gateOpen = false;
    if (cmd === 'open') m.gateOpen = true;
    m.commands.push(cmd);
    if (m.commands.length > MAX_COMMANDS) m.commands.splice(0, m.commands.length - MAX_COMMANDS);
    for (const wake of m.waiters.splice(0)) wake();
  }

  let seq = 0;
  function toSession(m, type, content) {
    const sideband = m.call.live?.sideband;
    if (!sideband?.isOpen?.()) return false;
    return sideband.send({ type, event_id: `meet_${(seq += 1)}`, delegation_id: null, content });
  }

  function chat(m, text, opts = {}) {
    if (!m.botId || m.ended) return Promise.resolve(false);
    // What the bot posted, so an echo of it in the chat events is not taken
    // for a person's line (whatever name Recall shows for the bot).
    m.sent.add(String(text).replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_CHARS));
    if (m.sent.size > 64) m.sent.delete(m.sent.values().next().value);
    return recall.sendChat(m.botId, text, opts).then(() => true, (err) => {
      logger.log?.(`[meet] chat not sent ref=${ref(m.callId)} code=${err?.code || 'unknown'}`);
      return false;
    });
  }

  function resultLine(m, item) {
    const body = item.state === 'done' ? String(item.result || 'Done.') : item.state === 'failed' ? 'That task failed.' : 'That task was lost on the way.';
    // A role's result says whose it is and where its full answer is.
    const role = typeof item.role === 'string' && item.role ? item.role : null;
    const head = role ? `${role[0].toUpperCase()}${role.slice(1)}: ${body}` : body;
    const tail = ` (full answer in Telegram: ${(role && item.roleLabel) || m.call.chatLabel || 'the chat'})`;
    const flat = head.replace(/\s+/g, ' ').trim();
    const room = MAX_CHAT_CHARS - tail.length - 1;
    return flat.length > room ? `${flat.slice(0, room - 1)}…${tail}` : `${flat}${tail}`;
  }

  async function chatTask(m, { text, asker }) {
    const out = await submitTask(m.call, text, { speakerLabel: asker });
    if (!out?.taskId) {
      void chat(m, 'I could not hand that over right now.');
      return;
    }
    const controller = m.call.live?.controller;
    if (controller?.adopt) controller.adopt(out.taskId, text, { chatOnly: true });
    else void chat(m, 'Asked; the answer will be in Telegram.');
  }

  // --- a meeting's life ------------------------------------------------------
  function open(requestId, claimed) {
    const call = registry.open(claimed.callId, {
      callerName: claimed.callerName, chatLabel: claimed.chatLabel, context: claimed.context, engine: 'openai', openai: claimed.openai,
      silenceEndS: claimed.silenceEndS, maxDurationS: claimed.maxDurationS, place: claimed.place, roles: claimed.roles,
    });
    const m = {
      callId: claimed.callId, requestId, call, link: claimed.link, botId: null, ended: false,
      hook: random(SEGMENT_BYTES), pageToken: random(TOKEN_BYTES), pageKey: null,
      commands: [], waiters: [], gateOpen: false, state: 'joining', statusTimer: null, announced: false,
      modeLocked: claimed.modeLocked, polledMode: claimed.mode, sent: new Set(), keepAlive: null, working: false,
    };
    m.brain = createMeetingBrain({
      now,
      mode: claimed.mode,
      modeLocked: claimed.modeLocked,
      tasksAllowed: claimed.tasksAllowed,
      onGate: (cmd) => push(m, cmd),
      onInstruction: (text) => toSession(m, 'session.instructions.append', text),
      onThinking: (text) => toSession(m, 'session.thinking.append', text),
      onModeChange: (mode) => {
        void daemon.meetMode({ callId: m.callId, mode }).catch((err) => logger.log?.(`[meet] mode not stored ref=${ref(m.callId)} code=${err?.code || 'unknown'}`));
        void chat(m, MODE_LINES[mode]);
        logger.log?.(`[meet] mode ref=${ref(m.callId)} ${mode}`);
      },
      onLeave: (reason) => registry.end(m.callId, reason),
      onChatTask: (task) => { void chatTask(m, task).catch((err) => logger.error?.(`[meet] chat task failed ref=${ref(m.callId)} code=${err?.code || 'unknown'}`)); },
    });
    call.meeting = {
      brain: m.brain,
      onResult: (item) => { if (m.brain.postResults()) void chat(m, resultLine(m, item)); },
      heard: () => m.gateOpen,
      // Only the starter's yes confirms a read-back: whoever Meet shows
      // speaking when the request is handed over.
      confirmable: () => isStarterSpeaker(m.brain.currentSpeaker(), claimed.callerName),
    };
    // Transcript labels follow Meet's active speaker; a task is labelled
    // with whoever called the bot by name.
    call.speakers = {
      activeSpeakerId: () => m.brain.currentSpeaker(),
      activeLabel: () => m.brain.currentSpeaker(),
      taskSpeakerLabel: () => (m.brain.mode() === 'talk' ? m.brain.currentSpeaker() : m.brain.asker()),
    };
    meetings.set(m.callId, m);
    byRequest.set(requestId, m);
    byHook.set(m.hook, m);
    byToken.set(m.pageToken, m);
    m.tick = setInterval(() => {
      if (m.ended) return;
      m.brain.tick();
      // The tile shows "Working on a task" while one is open.
      const working = [...call.tasks.values()].some((task) => task.state === 'pending');
      if (working !== m.working) {
        m.working = working;
        push(m, working ? 'status:working' : 'status:idle');
      }
    }, 250);
    m.tick.unref?.();
    save(m);
    return m;
  }

  async function sendBot(m, claimed) {
    // Recall may keep the bot request waiting (no capacity, retried for
    // minutes): the call must not end as idle meanwhile.
    m.keepAlive = setInterval(() => { if (!m.ended) registry.touch(m.call); }, 30_000);
    m.keepAlive.unref?.();
    try {
      const { botId } = await recall.createBot({
        meetingUrl: claimed.link, botName: BOT_NAME,
        pageUrl: `${base}/meet/bot/#${m.pageToken}`, eventsUrl: `${base}/meet/events/${m.hook}`,
        maxSeconds: Math.max(60, Math.min(3600, claimed.maxDurationS)),
        loginGroupId,
      });
      if (m.ended) { await recall.leave(botId).catch(() => {}); return; }
      m.botId = botId;
      save(m);
      await daemon.meetUpdate({ callId: m.callId, botId }).catch((err) => logger.log?.(`[meet] bot not recorded ref=${ref(m.callId)} code=${err?.code || 'unknown'}`));
      logger.log?.(`[meet] bot sent ref=${ref(m.callId)} mode=${claimed.mode} tasks=${claimed.tasksAllowed ? 1 : 0}`);
      watch(m);
    } catch (err) {
      logger.error?.(`[meet] bot not sent ref=${ref(m.callId)} code=${err?.code || 'unknown'}`);
      registry.end(m.callId, 'bot-failed');
    } finally {
      clearInterval(m.keepAlive);
    }
  }

  function watch(m) {
    const delay = m.state === 'in-call' ? statusMs.inCall : statusMs.joining;
    m.statusTimer = setTimer(async () => {
      if (m.ended) return;
      let st;
      try { st = await recall.status(m.botId); } catch (err) {
        logger.log?.(`[meet] status unknown ref=${ref(m.callId)} code=${err?.code || 'unknown'}`);
      }
      if (m.ended) return;
      if (st) {
        // Waiting to be admitted: the page is not loaded yet, so this keeps the call alive.
        if (st.state !== 'in-call') registry.touch(m.call);
        if (st.state !== m.state) logger.log?.(`[meet] bot ref=${ref(m.callId)} ${st.code}${st.subCode ? ` sub=${st.subCode}` : ''}`);
        m.state = st.state;
        if (st.state === 'in-call' && !m.announced) {
          m.announced = true;
          void announce(m);
        }
        if (st.state === 'ended') {
          m.botGone = true;
          registry.end(m.callId, endReasonOf(st));
          return;
        }
      }
      watch(m);
    }, delay);
    m.statusTimer?.unref?.();
  }

  // The disclosure goes first, pinned where Meet allows it, else unpinned. A
  // meeting where the bot cannot say what it is does not keep it.
  async function announce(m) {
    const posted = await chat(m, DISCLOSURE, { pin: true }) || await chat(m, DISCLOSURE);
    if (m.ended) return;
    if (!posted) {
      logger.error?.(`[meet] disclosure refused ref=${ref(m.callId)}: leaving`);
      registry.end(m.callId, 'no-disclosure');
      return;
    }
    await chat(m, m.modeLocked ? LOCKED_LINE : MODE_LINES[m.brain.mode()]);
  }

  async function claimAndSend(request) {
    claiming.add(request.requestId);
    try {
      let claimed;
      try { claimed = await daemon.meetClaim({ requestId: request.requestId }); } catch (err) {
        logger.log?.(`[meet] claim refused code=${err?.code || 'unknown'}`);
        return;
      }
      // The service is stopping: the claimed meeting ends before any bot goes.
      if (stopped) {
        await daemon.endCall({ callId: claimed.callId, transcript: '', reason: 'service-stop' }).catch(() => {});
        return;
      }
      const m = open(request.requestId, claimed);
      await sendBot(m, claimed);
    } finally {
      claiming.delete(request.requestId);
    }
  }

  async function pollOnce() {
    if (polling || stopped) return;
    polling = true;
    try {
      const { requests, active, stops } = await daemon.meetPoll();
      for (const r of requests) {
        if (byRequest.has(r.requestId) || claiming.has(r.requestId)) continue;
        registry.sweep?.();
        if (registry.size() + claiming.size >= maxCalls) break;
        void claimAndSend(r);
      }
      // Only a mode the daemon changed since the last poll is new (/meet
      // <mode> in Telegram); a switch made in the meeting is already applied.
      for (const a of active) {
        const m = byRequest.get(a.requestId);
        if (!m || a.mode === m.polledMode) continue;
        m.polledMode = a.mode;
        if (!m.modeLocked && m.brain.mode() !== a.mode) m.brain.setMode(a.mode);
      }
      for (const s of stops) {
        const m = byRequest.get(s.requestId);
        if (m) registry.end(m.callId, 'stopped');
      }
    } catch (err) {
      logger.log?.(`[meet] poll failed code=${err?.code || 'unknown'}`);
    } finally {
      polling = false;
    }
  }

  function schedule() {
    if (stopped) return;
    pollTimer = setTimer(async () => { await pollOnce(); schedule(); }, pollMs);
    pollTimer?.unref?.();
  }

  // --- the page's API ----------------------------------------------------------
  function byKey(body) {
    const m = typeof body?.pageKey === 'string' ? byPageKey.get(body.pageKey) : null;
    return m && !m.ended && registry.get(m.callId) === m.call ? m : null;
  }

  async function pageToken(body) {
    const m = typeof body?.token === 'string' ? byToken.get(body.token) : null;
    if (!m || m.ended) return [404, { error: 'unknown-call' }];
    byToken.delete(body.token);
    m.pageKey = random(TOKEN_BYTES);
    byPageKey.set(m.pageKey, m);
    registry.touch(m.call);
    logger.log?.(`[meet] page loaded ref=${ref(m.callId)}`);
    return [200, { pageKey: m.pageKey }];
  }

  async function pageConnect(body) {
    const m = byKey(body);
    if (!m) return [404, { error: 'unknown-call' }];
    const offer = body.sdp;
    if (typeof offer !== 'string' || !offer.startsWith('v=0') || offer.length > 32 * 1024) return [400, { error: 'bad-request' }];
    if (!openai) return [502, { error: 'voice-unavailable' }];
    const { call } = m;
    if (call.live || call.connecting) return [409, { error: 'already-connected' }];
    call.connecting = true;
    try {
      const { answer } = await openai.connect(call, offer, {
        submit: (task, options) => submitTask(call, task, options),
        refresh: (taskId) => refreshTask(call, taskId),
        onEnded: (reason) => registry.end(call.callId, reason),
        onHeard: () => registry.heard(call),
        onVoice: () => registry.voice(call),
      });
      if (registry.get(call.callId) !== call) {
        void openai.end(call);
        return [404, { error: 'unknown-call' }];
      }
      call.liveStarted = true;
      logger.log?.(`[meet] voice connected ref=${ref(m.callId)}`);
      return [200, { answer }];
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'unknown';
      logger.error?.(`[meet] voice connect failed ref=${ref(m.callId)} code=${code}`);
      return code === 'OPENAI_REJECTED' ? [422, { error: 'offer-rejected' }] : [502, { error: 'voice-unavailable' }];
    } finally {
      call.connecting = false;
    }
  }

  async function pageNext(body) {
    const m = byKey(body);
    if (!m) return [410, { error: 'gone' }];
    registry.touch(m.call);
    // The page's gate as it is (it shuts on any failed request): talk mode
    // needs it open, an armed window needs it armed again.
    const pageGate = typeof body.gate === 'string' ? body.gate : null;
    if (pageGate === 'closed' || pageGate === 'armed') m.gateOpen = false;
    // A shut page is not audible, whatever its last report said.
    if (pageGate === 'closed') m.brain.outputAudible(false);
    if (pageGate === 'closed' && !m.commands.length) {
      if (m.brain.mode() === 'talk') push(m, 'open');
      else if (m.brain.snapshot().armed) push(m, 'arm');
    }
    if (!m.commands.length) {
      await new Promise((resolve) => {
        const timer = setTimer(resolve, NEXT_HOLD_MS);
        timer?.unref?.();
        m.waiters.push(() => { clearTimer(timer); resolve(); });
      });
    }
    if (m.ended) return [410, { error: 'gone' }];
    const commands = m.commands.splice(0);
    // The tile's state with every answer, so a lost status command heals.
    return [200, { commands, working: m.working }];
  }

  function pageReport(body) {
    const m = byKey(body);
    if (!m) return [410, { error: 'gone' }];
    const events = Array.isArray(body.events) ? body.events.slice(0, MAX_REPORT_EVENTS) : [];
    for (const e of events) {
      if (e?.type === 'open') m.gateOpen = true;
      else if (e?.type === 'audible') m.brain.outputAudible(e.on === true);
      else if (e?.type === 'busy') m.brain.pageBusy();
      else if (e?.type === 'lost') registry.end(m.callId, 'voice-lost');
      else if (e?.type === 'error' || e?.type === 'csp') pageDiagnostic(m, e);
    }
    return [200, { ok: true }];
  }

  // What the bot page reports about itself (meet-report.js): an error that
  // stopped it, an action a content-security policy refused or would refuse.
  // One log line each, a bounded number per meeting, never the page's own
  // token or key.
  function pageDiagnostic(m, e) {
    m.diagnostics = (m.diagnostics || 0) + 1;
    if (m.diagnostics > MAX_PAGE_DIAGNOSTICS) return;
    const text = (value, max) => {
      let s = String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' | ').replace(/[\u0000-\u001f\u007f"]/g, ' ');
      for (const secret of [m.pageKey, m.pageToken]) if (secret) s = s.split(secret).join('<key>');
      return s.length > max ? `${s.slice(0, max)}…` : s;
    };
    if (e.type === 'error') {
      logger.error?.(`[meet] page error ref=${ref(m.callId)} name=${text(e.name, 60)} code=${text(e.code, 40)} message="${text(e.message, 400)}" stack="${text(e.stack, 2000)}" ua="${text(e.ua, 200)}"`);
    } else {
      logger.log?.(`[meet] page csp ref=${ref(m.callId)} ${text(e.directive, 40)} blocked=${text(e.blocked, 120)} source=${text(e.source, 200) || '-'}:${Number(e.line) || 0} ${e.enforced === false ? 'report-only' : 'enforced'}`);
    }
  }

  // --- Recall's webhook ----------------------------------------------------------
  /**
   * A webhook request for `segment` with its raw body: verified with the
   * workspace secret before anything in it is believed. Always answers at
   * once (Recall delivers serially).
   */
  function webhook(segment, headers, rawBody) {
    const m = byHook.get(segment);
    if (!m || m.ended) return [404, { error: 'not-found' }];
    let secret = null;
    try { secret = webhookSecretFile ? String(readFile(webhookSecretFile)).trim() : null; } catch {}
    if (!secret) {
      if (!warnedNoSecret) { warnedNoSecret = true; logger.error?.('[meet] no Recall webhook secret: speaker and chat events are refused'); }
      return [503, { error: 'not-configured' }];
    }
    if (!verifyRecallRequest({ secret, headers, body: rawBody, now })) return [401, { error: 'signature' }];
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return [200, {}]; }
    const event = parseRecallEvent(payload);
    if (!event || (m.botId && event.botId !== m.botId)) return [200, {}];
    // The bot's own participant (its chat lines, its voice) is not a person.
    if (event.participant?.name === BOT_NAME) return [200, {}];
    if (event.kind === 'speech' && event.on) m.brain.speaker({ name: event.participant.name });
    else if (event.kind === 'chat' && !m.sent.has(event.text.replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_CHARS))) {
      m.brain.chat({ name: event.participant.name, text: event.text });
    }
    return [200, {}];
  }

  // --- the end --------------------------------------------------------------------
  /** The registry dropped a meeting's call: the bot leaves, the page stops. */
  function onDrop(call, reason) {
    const m = meetings.get(call.callId);
    if (!m) return;
    m.ended = true;
    clearTimer(m.statusTimer);
    clearInterval(m.tick);
    clearInterval(m.keepAlive);
    for (const wake of m.waiters.splice(0)) wake();
    if (m.botId && !m.botGone) {
      const botId = m.botId;
      // At a service stop the bot leaves at once; otherwise it says so first.
      const goodbye = reason === 'service-stop' ? Promise.resolve() : recall.sendChat(botId, 'Leaving the meeting now.').catch(() => {});
      const leave = goodbye.then(() => recall.leave(botId))
        .then(() => forget(m.callId), (err) => logger.log?.(`[meet] leave failed ref=${ref(m.callId)} code=${err?.code || 'unknown'}`));
      leaving.add(leave);
      leave.finally(() => leaving.delete(leave));
    } else {
      forget(m.callId);
    }
    meetings.delete(m.callId);
    byRequest.delete(m.requestId);
    byHook.delete(m.hook);
    byToken.delete(m.pageToken);
    if (m.pageKey) byPageKey.delete(m.pageKey);
    logger.log?.(`[meet] ended ref=${ref(m.callId)} reason=${reason}`);
  }

  return {
    async start() {
      await resume();
      schedule();
    },
    stop() {
      stopped = true;
      clearTimer(pollTimer);
    },
    /** Resolves once the bots asked to leave have left, or `ms` passed. */
    drain(ms = 5_000) {
      if (!leaving.size) return Promise.resolve();
      return Promise.race([Promise.allSettled([...leaving]), new Promise((resolve) => { const t = setTimer(resolve, ms); t?.unref?.(); })]).then(() => {});
    },
    /** Meetings being claimed: they will take a place in the registry. */
    pending: () => claiming.size,
    pollOnce,
    pageToken,
    pageConnect,
    pageNext,
    pageReport,
    webhook,
    onDrop,
  };
}

module.exports = { createMeetManager, endReasonOf, BOT_NAME, DISCLOSURE, MODE_LINES };
