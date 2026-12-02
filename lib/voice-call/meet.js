/**
 * Shumabit in Google Meet, the daemon's side (docs/meet-bot-spec.md).
 *
 * A meeting is a voice call row of kind 'meet', so the call machinery
 * (caps, task numbering, results, the end job) serves it. This module owns
 * how a meeting is asked for and handed to the talk service:
 *
 *   - `/meet <link> [chat|listen|talk]` from a starter (`meetBot.starters`)
 *     in a place with `meet: true` writes a requested row; that place is the
 *     meeting's home (its session gets the tasks and the notes). `/meet`
 *     alone first creates a meeting as the bot's Workspace user
 *     (meet-space.js, `meetBot.createAs`) and then does the same with its
 *     link, which the reply posts.
 *     `/meet stop` asks the place's running bot to leave; `/meet <mode>`
 *     switches it.
 *   - IPC `meet_request` (the talk service's calendar reader): an event the
 *     bot's account is invited to. A starter who organized it is its
 *     starter and their DM its home; anyone else's event gets
 *     `meetBot.calendarHome`, listen-only and without tasks.
 *   - IPC `meet_poll` lists what the talk service must do (requests to
 *     join, modes, bots to stop). `meet_claim` hands a request over once:
 *     it mints the callId, the talk service's credential, keeping only its
 *     key, as `call_validate` does. `meet_update` records the Recall bot.
 *
 * The starter is responsible for the meeting's tasks ("like real life"):
 * the row's user is theirs, and a task's header names them.
 *
 * A request no talk service claims within ten minutes never starts (a Meet
 * link may be reused for a later meeting nobody asked the bot into), and a
 * meeting still open after two hours is over (its talk service lost it).
 * A request id is a handle, not a credential, but it is claimable while its
 * row is requested: an agent on the daemon's user can already do more with
 * the IPC secret and the bot token.
 */

'use strict';

const crypto = require('crypto');
const { callKeyOf } = require('./request-ids');

const MEET_LINK = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#][^\s]*)?$/;
const MODES = new Set(['chat', 'listen', 'talk']);
const REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;
const BOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}$/;
const EVENT_KEY = /^[\w.:@-]{1,300}$/;
const CALL_ID_BYTES = 16;
const MAX_MEET_S = 3600;
const REQUEST_TTL_MS = 10 * 60_000;
const MEET_TTL_MS = 2 * 60 * 60_000;

function refusal(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * `/meet …` as an action, or null when the text is not the command (another
 * bot's `/meet@name`, or no command at all).
 * @returns {null | { action: 'start', link: string, mode: string } | { action: 'create', mode: string } | { action: 'stop' }
 *   | { action: 'mode', mode: string } | { action: 'usage' }}
 */
function parseMeetCommand(text, botUsername = null) {
  const m = typeof text === 'string' ? /^\/meet(?:@([A-Za-z0-9_]{5,32}))?(?:\s+([\s\S]*))?$/.exec(text.trim()) : null;
  if (!m) return null;
  if (m[1] && (typeof botUsername !== 'string' || m[1].toLowerCase() !== botUsername.toLowerCase())) return null;
  const args = (m[2] || '').trim().split(/\s+/).filter(Boolean);
  if (!args.length) return { action: 'create', mode: 'chat' };
  if (args.length === 1 && args[0].toLowerCase() === 'stop') return { action: 'stop' };
  if (args.length === 1 && MODES.has(args[0].toLowerCase())) return { action: 'mode', mode: args[0].toLowerCase() };
  const link = args[0] ? MEET_LINK.exec(args[0]) : null;
  if (link && args.length <= 2) {
    const mode = args[1] ? args[1].toLowerCase() : 'chat';
    if (MODES.has(mode)) return { action: 'start', link: `https://meet.google.com/${link[1]}`, mode };
  }
  return { action: 'usage' };
}

const USAGE = 'Send /meet to create a meeting with Shumabit in it, /meet https://meet.google.com/xxx-yyyy-zzz to bring Shumabit into yours'
  + ' (add listen or talk to start in that mode), /meet stop to send it away, /meet chat|listen|talk to switch its mode.';

/**
 * @param {object} opts
 * @param {object} opts.config
 * @param {object} opts.db
 * @param {(chatId: string, threadId: ?string, o: { kind: 'meet' }) => object} opts.resolvePlace  refuses where `meet` is off
 * @param {(place: object) => number} opts.timeLeft  minutes left under the caps, or a refusal
 * @param {(chatId: string) => object} opts.resolveEngine  the GPT-Live settings of a place
 * @param {(chatId: string) => number} opts.resolveSilenceEnd
 * @param {(chatId: string, userId: string) => void} [opts.noteMember]
 * @param {() => ?{ create: () => Promise<{ link: string, code: string }> }} [opts.meetSpaces]
 *   the creator of new meetings (meet-space.js), null when not set up
 * @param {(place: object, callerId: string) => { context: string, place: object }} [opts.talkerView]
 *   what a /talk call's talker knows of its place (service.js), given here
 *   with the starter as the caller
 */
function createMeetService({
  config, db, resolvePlace, timeLeft, resolveEngine, resolveSilenceEnd, noteMember = () => {},
  getBotUsername = () => null, postLine = async () => {}, isOffered = () => true, now = Date.now, logEvent = () => {},
  logger = console, talkerView = (place) => ({ context: '', place: { kind: place.kind, label: place.label, role: null } }),
  meetSpaces = () => null,
}) {
  // One line in a meeting's home place; a failed post holds nothing up.
  const say = (place, text) => {
    Promise.resolve().then(() => postLine({ chat_id: place.chat_id ?? place.chatId, thread_id: place.thread_id ?? place.threadId ?? null }, text))
      .catch((err) => logger.error?.(`[meet] line not posted: ${err?.code || err?.name || 'Error'}`));
  };
  const settings = () => {
    const value = config.bot?.meetBot;
    return value && typeof value === 'object' ? value : {};
  };

  function starters() {
    const list = Array.isArray(settings().starters) ? settings().starters : [];
    return list
      .map((s) => ({ telegramId: String(s?.telegramId ?? ''), email: typeof s?.email === 'string' ? s.email.trim().toLowerCase() : null }))
      .filter((s) => /^[1-9]\d{0,19}$/.test(s.telegramId));
  }

  const isStarter = (userId) => starters().some((s) => s.telegramId === String(userId));

  function minutesLine(minutes) {
    return Number.isInteger(minutes) ? ` Meeting time left here today: ${minutes} min.` : '';
  }

  /**
   * A `/meet` command from a person in a chat or topic: the reply to post,
   * or null when the text is not this bot's /meet.
   */
  /**
   * The reply to `/meet …`, or null when it is not this bot's command. For
   * `/meet` alone, a Promise of the reply: the meeting is created first.
   * Every refusal comes before a meeting is created.
   * @returns {null | string | Promise<string>}
   */
  function handleCommand({ text, chatId, threadId = null, userId, userName = null, botUsername = getBotUsername() }) {
    const parsed = parseMeetCommand(text, botUsername);
    if (!parsed) return null;
    if (parsed.action === 'usage') return USAGE;
    const place = resolvePlace(String(chatId), threadId == null ? null : String(threadId), { kind: 'meet' });
    if (parsed.action === 'stop' || parsed.action === 'mode') {
      const rows = db.listPlaceMeets(place.chatId, place.threadId);
      if (!rows.length) return 'Shumabit is not in a meeting from here.';
      if (parsed.action === 'stop') {
        for (const row of rows) db.stopMeet({ call_id: row.call_id, end_reason: 'stopped', now: now() });
        logEvent('meet-stop', { chat_id: place.chatId, thread_id: place.threadId, user_id: String(userId), count: rows.length });
        return 'Shumabit is leaving the meeting.';
      }
      const row = rows[0];
      if (row.mode_locked) return 'This meeting is listen-only: its organizer did not bring Shumabit.';
      db.setMeetMode({ call_id: row.call_id, mode: parsed.mode });
      return `Mode: ${parsed.mode}.`;
    }
    if (!isStarter(userId)) {
      throw refusal('MEET_NOT_STARTER', 'Only the people set as meeting starters can bring Shumabit into a meeting.');
    }
    if (place.kind !== 'private') noteMember(place.chatId, String(userId));
    const minutes = timeLeft(place);
    resolveEngine(place.chatId);
    if (parsed.action === 'create') {
      const spaces = meetSpaces();
      if (!spaces) throw refusal('MEET_NOT_CONFIGURED', 'Creating a meeting is not set up here: send /meet with a Google Meet link.');
      return createAndJoin(spaces, { place, userId, userName, mode: parsed.mode, minutes });
    }
    return request({ place, userId, userName, link: parsed.link, mode: parsed.mode, minutes, source: 'command' });
  }

  function request({ place, userId, userName, link, mode, minutes, source }) {
    const requestId = crypto.randomBytes(18).toString('base64url');
    const stored = db.insertMeetRequest({
      request_id: requestId, chat_id: place.chatId, thread_id: place.threadId, user_id: String(userId), caller_name: userName,
      meet_url: link, mode, started_at: now(), supersede: true,
    });
    logEvent('meet-requested', { chat_id: place.chatId, thread_id: place.threadId, user_id: String(userId), source, count: stored.superseded });
    const code = link.slice('https://meet.google.com/'.length);
    const lead = source === 'created'
      ? `Meeting: ${link}\nShumabit is joining it (mode ${mode}). UMI accounts join directly; Shumabit and guests ask to join: admit it in the meeting.`
      : `Shumabit is joining ${code} (mode ${mode}). It joins as "Shumabit (AI)" and asks to join: admit it in the meeting.`;
    return `${lead} Tell external guests an AI assistant will listen. Answers to its tasks are posted here;`
      + ' a role asked in the meeting answers in its own topic. /meet stop ends it.'
      + minutesLine(minutes);
  }

  // `/meet` alone: a new meeting as the bot's Workspace user, then the same
  // request as for a given link. A meeting that could not be made leaves no
  // request.
  async function createAndJoin(spaces, { place, userId, userName, mode, minutes }) {
    let space;
    try { space = await spaces.create(); } catch (err) {
      logger.error?.(`[meet] meeting not created: ${err?.code || err?.name || 'Error'}`);
      logEvent('meet-create-failed', { chat_id: place.chatId, thread_id: place.threadId, user_id: String(userId), error_code: typeof err?.code === 'string' ? err.code : 'MEET_SPACE_FAILED' });
      throw refusal(typeof err?.code === 'string' && err.code.startsWith('MEET_') ? err.code : 'MEET_SPACE_FAILED',
        `Could not create a Google Meet${err?.message ? ` (${err.message})` : ''}. Send /meet with a link to a meeting instead.`);
    }
    return request({ place, userId, userName, link: space.link, mode, minutes, source: 'created' });
  }

  /**
   * IPC `meet_request`: a calendar event the bot's account is invited to.
   * @returns {{ requestId: ?string, duplicate: boolean, starter: boolean }}
   */
  function requestFromCalendar({ eventKey, link, organizerEmail, verified = false } = {}) {
    if (typeof eventKey !== 'string' || !EVENT_KEY.test(eventKey)) throw refusal('MEET_BAD_REQUEST', 'A calendar event needs its key');
    const parsed = typeof link === 'string' ? MEET_LINK.exec(link) : null;
    if (!parsed) throw refusal('MEET_BAD_REQUEST', 'A calendar event needs a Google Meet link');
    const email = typeof organizerEmail === 'string' && EMAIL.test(organizerEmail.trim()) ? organizerEmail.trim().toLowerCase() : null;
    // Starter rights only for an organizer the calendar reader could trust
    // (an event made in Google Calendar by that account): an emailed invite
    // can name any organizer.
    const starter = email && verified === true ? starters().find((s) => s.email === email) : null;
    let place;
    let userId;
    let userName;
    if (starter) {
      place = resolvePlace(starter.telegramId, null, { kind: 'meet' });
      userId = starter.telegramId;
      userName = null;
    } else {
      const home = settings().calendarHome;
      if (!home || !/^-?[1-9]\d{0,19}$/.test(String(home.chatId ?? ''))) {
        throw refusal('MEET_NOT_CONFIGURED', 'meetBot.calendarHome is not set: an event organized by someone else has no home');
      }
      place = resolvePlace(String(home.chatId), home.threadId == null ? null : String(home.threadId), { kind: 'meet' });
      userId = place.kind === 'private' ? place.chatId : '0';
      userName = email ? `Calendar: ${email}` : 'Calendar';
    }
    timeLeft(place);
    const requestId = crypto.randomBytes(18).toString('base64url');
    const stored = db.insertMeetRequest({
      request_id: requestId, chat_id: place.chatId, thread_id: place.threadId, user_id: userId, caller_name: userName,
      meet_url: `https://meet.google.com/${parsed[1]}`, mode: starter ? 'chat' : 'listen', tasks_allowed: !!starter, mode_locked: !starter,
      event_key: eventKey, started_at: now(), supersede: false,
    });
    if (stored.duplicate) return { requestId: null, duplicate: true, starter: !!starter };
    logEvent('meet-requested', { chat_id: place.chatId, thread_id: place.threadId, user_id: userId, source: 'calendar', starter: !!starter });
    say(place, `Shumabit is joining ${parsed[1]} from its calendar (organizer: ${email || 'unknown'}${starter ? '' : ', listen-only'}). /meet stop cancels it.`);
    return { requestId, duplicate: false, starter: !!starter };
  }

  /**
   * IPC `meet_poll`: what the talk service must do. Request ids are
   * handles, never credentials; nothing here lets a client act on a call.
   */
  function poll() {
    const t = now();
    db.expireMeets({ now: t, requestedBefore: t - REQUEST_TTL_MS, activeBefore: t - MEET_TTL_MS });
    const requests = [];
    const active = [];
    const stops = [];
    for (const row of db.listPendingMeets()) {
      if (!row.request_id) continue;
      if (row.status === 'requested') requests.push({ requestId: row.request_id, link: row.meet_url });
      else if (row.status === 'active') active.push({ requestId: row.request_id, mode: row.mode || 'chat' });
      else if (row.status === 'stopping') stops.push({ requestId: row.request_id, botId: row.bot_id || null });
    }
    return { requests, active, stops };
  }

  /**
   * IPC `meet_claim`: the first claim of a requested meeting gets its
   * callId and what the talk service needs to run it; any later claim is
   * refused.
   */
  function claim({ requestId } = {}) {
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw refusal('MEET_BAD_REQUEST', 'Unknown meeting request');
    const row = db.getMeetByRequest(requestId);
    if (!row) throw refusal('MEET_UNKNOWN', 'Unknown meeting request');
    if (row.status !== 'requested') throw refusal('MEET_CLAIMED', 'This meeting request was already handed over');
    if (now() - row.started_at > REQUEST_TTL_MS) {
      db.stopMeet({ call_id: row.call_id, end_reason: 'not-started', now: now() });
      say(row, 'Shumabit did not join: the request waited too long. Send /meet again.');
      throw refusal('MEET_EXPIRED', 'This meeting request waited too long');
    }
    let place;
    let minutes;
    let engine;
    try {
      place = resolvePlace(row.chat_id, row.thread_id, { kind: 'meet' });
      minutes = timeLeft(place);
      engine = resolveEngine(place.chatId);
    } catch (err) {
      db.stopMeet({ call_id: row.call_id, end_reason: 'not-started', now: now() });
      say(row, `Shumabit did not join: ${err.message || 'the meeting was refused'}.`);
      throw err;
    }
    const callId = crypto.randomBytes(CALL_ID_BYTES).toString('base64url');
    if (!db.claimMeet({ request_id: requestId, call_id: callKeyOf(callId), now: now() })) throw refusal('MEET_CLAIMED', 'This meeting request was already handed over');
    logEvent('voice-call-started', { chat_id: place.chatId, thread_id: place.threadId, user_id: String(row.user_id), count: 0, provider: 'meet' });
    // The talker knows its home place as a /talk call's does, with the
    // starter as the caller. A meeting someone else organized (listen-only,
    // no tasks) gets none of the home's text: it cannot use it.
    const view = row.tasks_allowed === 1
      ? talkerView(place, String(row.user_id))
      : { context: '', place: { kind: place.kind, label: place.label, role: null }, roles: [] };
    return {
      callId,
      link: row.meet_url,
      mode: row.mode || 'chat',
      modeLocked: row.mode_locked === 1,
      tasksAllowed: row.tasks_allowed === 1,
      chatLabel: place.label,
      callerName: row.caller_name || null,
      context: view.context,
      place: view.place,
      roles: view.roles || [],
      maxDurationS: Math.min(MAX_MEET_S, minutes * 60),
      silenceEndS: resolveSilenceEnd(place.chatId),
      ...engine,
    };
  }

  /** IPC `meet_update`: the Recall bot of a claimed meeting, recorded once. */
  function update({ callId, botId } = {}) {
    if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(callId)) throw refusal('MEET_BAD_REQUEST', 'Unknown meeting');
    if (typeof botId !== 'string' || !BOT_ID.test(botId)) throw refusal('MEET_BAD_REQUEST', 'A Recall bot id is a UUID');
    const key = callKeyOf(callId);
    const row = db.getVoiceCall(key);
    if (!row || row.kind !== 'meet') throw refusal('MEET_UNKNOWN', 'Unknown meeting');
    return { recorded: db.setMeetBot({ call_id: key, bot_id: botId }) };
  }

  /** IPC `meet_mode`: a mode switched inside the meeting, stored on the row. */
  function setMode({ callId, mode } = {}) {
    if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(callId) || !MODES.has(mode)) throw refusal('MEET_BAD_REQUEST', 'Unknown meeting or mode');
    const key = callKeyOf(callId);
    const row = db.getVoiceCall(key);
    if (!row || row.kind !== 'meet') throw refusal('MEET_UNKNOWN', 'Unknown meeting');
    return { stored: db.setMeetMode({ call_id: key, mode }) };
  }

  return {
    handleCommand, requestFromCalendar, poll, claim, update, setMode, isStarter, offeredIn: isOffered,
    /** This bot's `/meet …` as an action, or null. */
    parse: (text) => parseMeetCommand(text, getBotUsername()),
  };
}

module.exports = { createMeetService, parseMeetCommand, MEET_LINK, USAGE };
