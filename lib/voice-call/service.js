/**
 * Live voice calls: the daemon side of the entry check.
 *
 * A call is opened in two steps. `/talk` in a chat or topic with
 * `voiceCall: true` gives whoever sent it a Mini App link carrying a start
 * token for that chat/topic and that person (createStartLink). The Mini App
 * then sends Telegram's initData and the token to the talk service, which
 * asks the daemon over IPC (`call_validate`, validate below): the daemon
 * alone holds the bot token, so it alone can tell that initData is
 * Telegram's and the user is the one the link was made for. An accepted call
 * gets a random callId and a `voice_calls` row. The start token is
 * single-use: its hash is stored with the call, so a replayed link opens
 * nothing.
 *
 * A call is its chat's or topic's own session, so whoever may write there
 * may call there, with what a typed message from them gets: in a private
 * chat its own person, in a group a member (membership.js; `prepare`
 * refreshes it before `validate` and each task).
 *
 * During the call the talk service hands tasks to the chat's agent
 * (`call_submit` / `call_status`, tasks.js), and at its end the transcript
 * (`call_end`, transcript.js).
 *
 * The chat requirements are the external-job ones, checked with the same
 * target resolver the call's tasks will use: external jobs on for the bot,
 * the chat (or topic) on the Claude CLI or Codex backend, and a forum topic
 * configured with `isolateTopics`, so the call talks to that topic's own
 * session.
 *
 * Bot-level settings live in `bots.<name>.voiceCallApp` (a separate name from
 * the per-chat boolean `voiceCall`, which the override walk reads at bot
 * level too):
 *   appName       the Mini App short name registered in BotFather
 *   tokenKeyFile  absolute path of the start-token HMAC key (created 0600)
 *
 * The voice engine (ElevenLabs or OpenAI's GPT-Live) is chosen per chat
 * with `voiceCallEngine` (engine.js); `call_validate` tells the talk service
 * which one to start.
 */

'use strict';

const crypto = require('crypto');

const { voiceCallOn, voiceCallOffered, meetOn, meetOffered } = require('./flags');
const { createExternalJobTargetResolver, isForumChat } = require('../external-jobs/runtime');
const { getTopicName } = require('../session-key');
const { createStartToken, verifyStartToken, loadOrCreateKey } = require('./start-token');
const { verifyInitData } = require('./init-data');
const { buildCallContext } = require('./context');
const { resolveCallEngine, resolveMeetEngine, resolveSilenceEnd, DEFAULT_SILENCE_END_S } = require('./engine');
const { callKeyOf } = require('./request-ids');
const { createVoiceCallTasks } = require('./tasks');
const { createVoiceCallEnd } = require('./transcript');
const { createCallMembership } = require('./membership');
const { createMeetService } = require('./meet');
const { meetSpacesFromConfig } = require('./meet-space');
const { callTimeLeft } = require('./limits');

// BotFather short names: 3–30 letters, digits and underscores.
const APP_NAME = /^[A-Za-z0-9_]{3,30}$/;
const BOT_USERNAME = /^[A-Za-z0-9_]{5,32}$/;
const CALL_ID_BYTES = 16;
// A call lasts at most an hour (the talk service and ElevenLabs end it then).
const MAX_CALL_S = 3600;

function refusal(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {object} opts
 * @param {object} opts.config          the runtime config (config.bot is the active bot)
 * @param {object} opts.db              lib/db.js wrapper (voice_calls, voice_call_tasks, messages)
 * @param {Function} opts.getSessionKey
 * @param {Function} opts.resolveBackend ({ chatId, threadId }) => backend name
 * @param {() => ?string} [opts.getBotUsername]  known once getMe has run
 * @param {() => ?object} [opts.getJobs]  the external job service, read late:
 *   its dispatch is wrapped by this service's observeDispatch
 * @param {(sessionKey: string) => boolean} [opts.hasBackgroundWork]  the
 *   session's process still runs background work from an earlier turn
 * @param {() => number} [opts.now]
 * @param {Function} [opts.logEvent]
 * @param {object} [opts.logger]
 */
// Why a meeting ended, for its line in the home place.
const MEET_END_WORDS = Object.freeze({
  'asked-to-leave': 'asked to leave', 'not-admitted': 'not admitted', 'meeting-ended': 'the meeting ended',
  stopped: 'stopped by /meet stop', superseded: 'a new meeting replaced it', 'time-limit': 'time limit',
  'max-duration': 'time limit', silence: 'nobody spoke for a while', 'bot-failed': 'it could not join',
  'voice-ended': 'its voice ended', 'voice-lost': 'its voice was lost', 'service-stop': 'the service restarted',
  'service-restart': 'the service restarted', 'no-disclosure': 'it could not post its notice in the Meet chat',
  expired: 'it was still open after two hours', idle: 'it lost contact with its page',
});

function createVoiceCallService({
  config, db, getSessionKey, resolveBackend,
  getBotUsername = () => null, getJobs = () => null,
  // The daemon's Telegram sender (tg(bot, method, params, meta)), for the
  // one line a call that ended for silence leaves in its chat.
  tg = null, bot = null, botName = null,
  // Telegram's getChatMember, for whether a group caller is still a member.
  getChatMember = bot?.api?.getChatMember ? (chatId, userId) => bot.api.getChatMember(chatId, userId) : null,
  // The mailbox role whose session a place is ({ name, about }), for the
  // talker; read late, since the mailbox is built after this service.
  getRole = () => null,
  // The mailbox roles ([{ name, about, target: { chatId, threadId,
  // sessionKey } }]) a call may ask (docs/voice-call-roles-spec.md, "Phase 2").
  getRoles = () => [],
  // `/meet` alone creates a meeting with this (meet-space.js); by default it
  // is built from meetBot.createAs.
  createMeetSpace = null,
  hasBackgroundWork = () => false,
  now = Date.now, logEvent = () => {}, logger = console,
}) {
  const membership = createCallMembership({ getChatMember, now, logger });
  const resolveTarget = createExternalJobTargetResolver({ config, getSessionKey, resolveBackend });
  const settings = () => {
    const value = config.bot?.voiceCallApp;
    return value && typeof value === 'object' ? value : {};
  };

  function readKey() {
    const file = settings().tokenKeyFile;
    if (typeof file !== 'string' || !file) {
      throw refusal('VOICE_CALL_NOT_CONFIGURED', 'Voice calls are not configured: set voiceCallApp.tokenKeyFile for this bot');
    }
    return loadOrCreateKey(file);
  }

  // Topic, then chat; never the bot or defaults (flags.js).
  function isEnabled(chatId, threadId = null) {
    return voiceCallOn(config, chatId, threadId);
  }

  /** Whether the chat itself or any of its topics takes calls. */
  function offeredIn(chatId) {
    return voiceCallOffered(config, chatId);
  }

  /** `/talk`, or `/talk@<this bot>` as a group's command menu sends it. */
  function isTalkCommand(text) {
    if (text === '/talk') return true;
    const m = typeof text === 'string' ? /^\/talk@([A-Za-z0-9_]{5,32})$/.exec(text) : null;
    const own = getBotUsername();
    return !!m && typeof own === 'string' && m[1].toLowerCase() === own.toLowerCase();
  }

  // A private chat's id is its person's user id, positive; groups and
  // supergroups are negative.
  const isPrivateChat = (chatId) => /^[1-9]\d*$/.test(String(chatId));

  // A group caller must be a member, as a typed message's sender is.
  function requireMember(chatId, userId) {
    if (membership.state(chatId, userId) !== 'member') {
      throw refusal('VOICE_CALL_NOT_MEMBER', 'Could not confirm you are in this group: send /talk here again');
    }
  }

  function chatLabel(chat, threadId) {
    const name = typeof chat.name === 'string' && chat.name ? chat.name : 'Chat';
    const topic = threadId == null ? null : getTopicName(chat, threadId);
    return topic ? `${name} · ${topic}` : name;
  }

  /**
   * The session a call in this chat/topic would talk to, or a refusal. A
   * call is that session's: its tasks get what a typed message from the
   * caller there gets, so any chat or topic with `voiceCall` qualifies,
   * private or group. A channel never reaches here: /talk refuses a
   * message without a person behind it.
   * @returns {{ chatId: string, threadId: ?string, sessionKey: string, label: string, kind: 'private'|'group'|'topic' }}
   */
  function resolvePlace(chatId, threadId = null, { kind: callKind = 'talk' } = {}) {
    const id = String(chatId);
    const chat = Object.hasOwn(config.chats || {}, id) ? config.chats[id] : null;
    const thread = threadId == null ? null : String(threadId);
    if (isPrivateChat(id) && thread != null) {
      throw refusal('VOICE_CALL_UNAVAILABLE', 'A private chat has no topics');
    }
    // A Meet bot is enabled by `meet`, a /talk call by `voiceCall`.
    if (callKind === 'meet' ? !chat || !meetOn(config, id, thread) : !chat || !isEnabled(id, thread)) {
      throw refusal('VOICE_CALL_NOT_ENABLED', callKind === 'meet' ? 'Shumabit in Google Meet is not enabled here' : 'Voice calls are not enabled in this chat');
    }
    if (config.bot?.externalJobs?.enabled !== true) {
      throw refusal('VOICE_CALL_UNAVAILABLE', 'Voice calls need external jobs enabled for this bot');
    }
    // A topic is its own session only in a chat that isolates topics.
    if (thread != null && chat.isolateTopics !== true) {
      throw refusal('VOICE_CALL_UNAVAILABLE', 'Voice calls in a topic need isolateTopics: this chat\'s topics share one session');
    }
    // Any topic of such a chat, listed in the config or not: the thread id
    // comes from a real /talk sent in it, and typed messages there get the
    // same per-topic session.
    const route = thread != null ? { chatId: id, threadId: thread, anyIsolatedTopic: true }
      : isForumChat(chat) ? { chatId: id, general: true } : { chatId: id };
    let target;
    try { target = resolveTarget(route); } catch (err) {
      throw refusal('VOICE_CALL_UNAVAILABLE', `Voice calls are unavailable here: ${err.message}`);
    }
    const kind = isPrivateChat(id) ? 'private' : thread != null ? 'topic' : 'group';
    return { ...target, label: chatLabel(chat, thread), kind };
  }

  // The Telegram link to a call's chat, for the call screen's chat button:
  // the bot's own chat for a private one; in a supergroup (its internal id
  // is the chat id without -100) the /talk message that asked for the call,
  // which Telegram opens in its chat or topic (a forum's General has no
  // topic of its own to link), else the topic itself. Null where nothing
  // can be linked: a basic group, or a General with no message known (a
  // link from before messages were recorded).
  function chatLinkOf(place, messageId = null) {
    if (place.kind === 'private') {
      const username = getBotUsername();
      return typeof username === 'string' && /^[A-Za-z0-9_]{5,32}$/.test(username) ? `https://t.me/${username}` : null;
    }
    const id = String(place.chatId);
    if (!/^-100\d+$/.test(id)) return null;
    const thread = place.threadId == null ? '' : String(place.threadId);
    const message = messageId == null ? '' : String(messageId);
    const path = [id.slice(4), ...(/^\d+$/.test(thread) ? [thread] : []), ...(/^\d+$/.test(message) ? [message] : [])];
    return path.length > 1 ? `https://t.me/c/${path.join('/')}` : null;
  }

  // The call time left in a place (limits.js), or a refusal when less than
  // two minutes are.
  function timeLeft(place) {
    const left = callTimeLeft({ config, db, chatId: place.chatId, threadId: place.threadId, now: now() });
    if (left.reached === 'daily') {
      throw refusal('VOICE_CALL_LIMIT_REACHED', `Today's call time here is used up (${left.dailyUsed} of ${left.daily} min); it frees up over the next 24 hours.`);
    }
    if (left.reached === 'monthly') {
      throw refusal('VOICE_CALL_LIMIT_REACHED', `This month's call time for the bot is used up (${left.monthly} min).`);
    }
    return left.minutesLeft;
  }

  // A call row's place, checked again: config can change during a call.
  const resolveCallPlace = (call) => resolvePlace(call.chat_id, call.thread_id, { kind: call.kind === 'meet' ? 'meet' : 'talk' });
  // A task also needs its group caller still to be a member (the end of a
  // call still hands its transcript over).
  const resolveTaskPlace = (call) => {
    const place = resolveCallPlace(call);
    if (place.kind !== 'private') requireMember(call.chat_id, call.user_id);
    return place;
  };
  // The topic name a typed message's header carries for this place.
  const topicNameOf = (chatId, threadId) => (threadId == null ? '' : getTopicName(config.chats?.[String(chatId)], String(threadId)) || '');
  // --- roles a call may ask ----------------------------------------------
  const MAX_ROLES = 24;
  const MAX_ROLE_ABOUT_CHARS = 160;
  const roleList = () => {
    let list;
    try { list = getRoles(); } catch { list = []; }
    return (Array.isArray(list) ? list : []).filter((r) => r && typeof r.name === 'string' && r.target && r.target.chatId != null);
  };

  // A role is reachable when a call started in its topic would pass: the
  // topic takes calls, a private chat only for its own person, a group only
  // for a confirmed member. Returns the role's place, or the refusal code.
  function roleReach(role, callerId) {
    let place;
    try { place = resolvePlace(role.target.chatId, role.target.threadId ?? null); } catch { return { refused: 'VOICE_CALL_UNKNOWN_ROLE' }; }
    if (place.kind === 'private') return String(callerId) === place.chatId ? { place } : { refused: 'VOICE_CALL_UNKNOWN_ROLE' };
    return membership.state(place.chatId, callerId) === 'member' ? { place } : { refused: 'VOICE_CALL_NOT_MEMBER' };
  }

  /** The roles the caller could ask from `home`, for the talker. */
  function rolesFor(callerId, home) {
    const out = [];
    for (const role of roleList()) {
      if (out.length >= MAX_ROLES) break;
      if (role.target.sessionKey === home.sessionKey) continue;
      const reach = roleReach(role, callerId);
      if (!reach.place) continue;
      out.push({ name: role.name, about: String(role.about || '').replace(/\s+/g, ' ').trim().slice(0, MAX_ROLE_ABOUT_CHARS), label: reach.place.label });
    }
    return out;
  }

  /**
   * The place a task naming `name` goes to: null for the home (no role, or
   * the home's own role), else the role's place, checked as at call start.
   * @throws VOICE_CALL_UNKNOWN_ROLE | VOICE_CALL_NOT_MEMBER
   */
  function resolveRolePlace(call, name, home) {
    if (name == null || name === '') return null;
    const wanted = String(name).trim().toLowerCase();
    const role = roleList().find((r) => r.name === wanted);
    if (!role) throw refusal('VOICE_CALL_UNKNOWN_ROLE', 'There is no such role here');
    if (role.target.sessionKey === home.sessionKey) return null;
    const reach = roleReach(role, String(call.user_id));
    if (!reach.place) {
      throw refusal(reach.refused, reach.refused === 'VOICE_CALL_NOT_MEMBER' ? 'The caller is not a member of that role\'s group' : 'There is no such role here');
    }
    return { ...reach.place, role: role.name };
  }

  const callTasks = createVoiceCallTasks({
    db, getJobs, resolveCallPlace: resolveTaskPlace, resolveRolePlace, topicNameOf, hasBackgroundWork, now, logEvent, logger,
  });
  // The line a call that ended for silence leaves in its chat (its topic, if
  // any). The minutes are the chat's setting; one turned off since then
  // still ended for the default.
  async function postSilenceLine(call) {
    if (typeof tg !== 'function') return;
    let seconds;
    try { seconds = resolveSilenceEnd(config, call.chat_id) || DEFAULT_SILENCE_END_S; } catch { seconds = DEFAULT_SILENCE_END_S; }
    const minutes = Math.max(1, Math.round(seconds / 60));
    await tg(bot, 'sendMessage', {
      chat_id: call.chat_id,
      text: `Call ended after ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} of silence.`,
      ...(call.thread_id != null ? { message_thread_id: Number(call.thread_id) } : {}),
    }, { source: 'voice-call-silence', botName });
  }
  // The one line a meeting's end leaves in its home place.
  async function postMeetEndLine(call, reason) {
    if (typeof tg !== 'function') return;
    await tg(bot, 'sendMessage', {
      chat_id: call.chat_id,
      text: `Shumabit left the meeting (${MEET_END_WORDS[reason] || reason}).`,
      ...(call.thread_id != null ? { message_thread_id: Number(call.thread_id) } : {}),
    }, { source: 'meet-end', botName });
  }
  /**
   * What the talker knows of its place, the same for a /talk call and a
   * meeting: the place's recent text with the caller (a meeting's starter)
   * marked (context.js, capped there), the mailbox role whose session the
   * place is, if any, and the other roles the caller may ask.
   */
  function talkerView(place, callerId) {
    let context = '';
    try { context = buildCallContext(db, place, { callerId }); } catch (err) {
      // The call works without it; the talker then knows only the call.
      logger.warn?.(`[voice-call] chat context unavailable: ${err?.code || err?.name || 'Error'}`);
    }
    let role = null;
    try { role = getRole(place.sessionKey) ?? null; } catch { role = null; }
    return {
      context,
      place: { kind: place.kind, label: place.label, role: role ? { name: String(role.name), about: String(role.about || '') } : null },
      roles: rolesFor(callerId, place),
    };
  }

  const callEnd = createVoiceCallEnd({ db, getJobs, resolveCallPlace, onSilenceEnd: postSilenceLine, onMeetEnd: postMeetEndLine, now, logEvent, logger });
  // The meeting creator, rebuilt only when meetBot.createAs changes (its
  // access token is cached inside).
  let spaces = { setting: undefined, value: null };
  const meetSpaces = () => {
    if (createMeetSpace) return { create: createMeetSpace };
    const meetBot = config.bot?.meetBot;
    const setting = JSON.stringify(meetBot?.createAs ?? null);
    if (setting !== spaces.setting) spaces = { setting, value: meetSpacesFromConfig(meetBot) };
    return spaces.value;
  };
  const meet = createMeetService({
    config, db, resolvePlace, timeLeft,
    resolveEngine: (chatId) => resolveMeetEngine(config, chatId),
    resolveSilenceEnd: (chatId) => resolveSilenceEnd(config, chatId),
    noteMember: (chatId, userId) => membership.note(chatId, userId),
    getBotUsername, now, logEvent, logger, talkerView, meetSpaces,
    isOffered: (chatId) => meetOffered(config, chatId),
    postLine: async (place, text) => {
      if (typeof tg !== 'function') return;
      await tg(bot, 'sendMessage', {
        chat_id: place.chat_id, text, ...(place.thread_id != null ? { message_thread_id: Number(place.thread_id) } : {}),
      }, { source: 'meet-line', botName });
    },
  });

  /**
   * The Mini App direct link for a call in this chat/topic.
   * @returns {{ url: string, expiresAt: number, label: string, kind: 'private'|'group'|'topic', minutesLeft: number }}
   */
  function createStartLink({ chatId, threadId = null, userId, messageId = null }) {
    try {
      const place = resolvePlace(chatId, threadId);
      // Only a message from this person in this chat asks for a link, so
      // it proves they are a member of a group right now.
      if (place.kind !== 'private') membership.note(place.chatId, userId);
      const minutesLeft = timeLeft(place);
      resolveCallEngine(config, place.chatId);
      resolveSilenceEnd(config, place.chatId);
      const { appName } = settings();
      if (typeof appName !== 'string' || !APP_NAME.test(appName)) {
        throw refusal('VOICE_CALL_NOT_CONFIGURED', 'Voice calls are not configured: set voiceCallApp.appName (the BotFather Mini App short name) for this bot');
      }
      const botUsername = getBotUsername();
      if (typeof botUsername !== 'string' || !BOT_USERNAME.test(botUsername)) {
        throw refusal('VOICE_CALL_UNAVAILABLE', 'The bot username is not known yet; try again in a moment');
      }
      // The /talk message rides in the token: the call screen's chat button
      // links it.
      const message = Number.isSafeInteger(Number(messageId)) && Number(messageId) > 0 ? Number(messageId) : null;
      const { token, expiresAt } = createStartToken({ key: readKey(), chatId: place.chatId, threadId: place.threadId, userId, messageId: message, now: now() });
      logEvent('voice-call-link', { chat_id: place.chatId, thread_id: place.threadId, user_id: String(userId) });
      return { url: `https://t.me/${botUsername}/${appName}?startapp=${token}`, expiresAt, label: place.label, kind: place.kind, minutesLeft };
    } catch (err) {
      logEvent('voice-call-link-refused', { chat_id: String(chatId), thread_id: threadId == null ? null : String(threadId), error_code: typeof err?.code === 'string' ? err.code : 'VOICE_CALL_FAILED' });
      throw err;
    }
  }

  /**
   * IPC `call_validate`. Checks, in order: initData, the start token, that
   * initData's start_param is present and is that token, that the token
   * names this user, the chat requirements, that a private chat is the
   * caller's own and that a group caller is a member (as `prepare` last
   * confirmed), that the token has not opened a call before; then records
   * the call.
   *
   * The row is keyed by the call key, never the callId (request-ids.js).
   * `context` is the chat's recent text for the talker (context.js), fixed
   * for the call; `superseded` are the call keys of the caller's earlier
   * calls this one ended, which the talk service then finalizes; `engine`
   * (and `openai`, its settings) is the voice engine (engine.js);
   * `silenceEndS` how long the call may be silent before it ends;
   * `maxDurationS` how long it may last: an hour, or less when a minute cap
   * leaves less (limits.js); `place` where the call is, for the talker: a
   * private chat, a group or a topic, and the mailbox role whose session it
   * is, if any.
   * @returns {{ callId: string, chatLabel: string, callerName: ?string, context: string, superseded: string[],
   *   silenceEndS: number, maxDurationS: number, place: { kind: 'private'|'group'|'topic', label: string, role: ?{ name: string, about: string } },
   *   engine: 'elevenlabs'|'openai', openai?: { voice: string, idleTimeoutS: number } }}
   */
  function validate({ initData, startToken } = {}) {
    const ts = now();
    try {
      const auth = verifyInitData(initData, config.bot?.token, { now: ts });
      const target = verifyStartToken(startToken, { key: readKey(), now: ts });
      // A direct link always sets start_param, so it must be there and be
      // the token the page sent.
      if (auth.startParam === null || auth.startParam !== startToken) {
        throw refusal('VOICE_CALL_START_PARAM_MISMATCH', 'The start token is not the one Telegram opened the Mini App with');
      }
      // The link names who asked for it. Checked before the row, so another
      // person's tap (anyone in a group can tap it) does not use it up.
      if (String(auth.userId) !== target.userId) {
        throw refusal('VOICE_CALL_WRONG_USER', 'This link was made for someone else: send /talk to get your own');
      }
      const place = resolvePlace(target.chatId, target.threadId);
      if (place.kind === 'private' && auth.userId !== place.chatId) {
        throw refusal('VOICE_CALL_WRONG_USER', 'A private chat takes calls only from its own person');
      }
      if (place.kind !== 'private') requireMember(place.chatId, auth.userId);
      // Before the row: a misconfigured setting or a used-up cap must not
      // use up the token.
      const engine = resolveCallEngine(config, place.chatId);
      const silenceEndS = resolveSilenceEnd(config, place.chatId);
      const maxDurationS = Math.min(MAX_CALL_S, timeLeft(place) * 60);
      const callId = crypto.randomBytes(CALL_ID_BYTES).toString('base64url');
      const started = db.startVoiceCall({
        call_id: callKeyOf(callId), chat_id: place.chatId, thread_id: place.threadId, user_id: auth.userId, caller_name: auth.name, started_at: ts,
        start_token_hash: crypto.createHash('sha256').update(startToken).digest('hex'),
      });
      if (started.tokenUsed) throw refusal('VOICE_CALL_TOKEN_USED', 'This start token has already opened a call');
      logEvent('voice-call-started', { chat_id: place.chatId, thread_id: place.threadId, user_id: auth.userId, count: started.superseded, provider: engine.engine });
      const view = talkerView(place, auth.userId);
      return {
        callId, chatLabel: place.label, callerName: auth.firstName, context: view.context, superseded: started.supersededCallIds, silenceEndS, maxDurationS,
        place: view.place, chatLink: chatLinkOf(place, target.messageId), roles: view.roles,
        ...engine,
      };
    } catch (err) {
      logEvent('voice-call-refused', { error_code: typeof err?.code === 'string' ? err.code : 'VOICE_CALL_FAILED' });
      throw err;
    }
  }

  /**
   * Before `validate` or `submit` (the IPC ops await it): asks Telegram
   * whether the group caller a start token or a call names is still a
   * member, when the stored answer is older than a minute. Only a token this
   * daemon signed, or a call it recorded, makes it ask, so the public page
   * cannot make it look anyone up. Never throws: the check itself decides.
   */
  async function prepare({ startToken, callId, requestId, role } = {}) {
    let place;
    try {
      if (startToken !== undefined) {
        const target = verifyStartToken(startToken, { key: readKey(), now: now() });
        place = { chatId: target.chatId, userId: target.userId };
      } else if (requestId !== undefined) {
        const row = typeof requestId === 'string' ? db.getMeetByRequest(requestId) : null;
        place = row ? { chatId: row.chat_id, userId: row.user_id } : null;
      } else {
        const call = typeof callId === 'string' && /^[A-Za-z0-9_-]{22}$/.test(callId) ? db.getVoiceCall(callKeyOf(callId)) : null;
        place = call ? { chatId: call.chat_id, userId: call.user_id } : null;
      }
    } catch {
      place = null;
    }
    if (!place) return;
    // The home's group, then the role chats the caller may ask: every one at
    // call start (the talker's list), the asked one at a submit.
    const chats = new Set(isPrivateChat(place.chatId) ? [] : [String(place.chatId)]);
    const wanted = role == null || role === '' ? null : String(role).trim().toLowerCase();
    if (callId === undefined || wanted) {
      for (const r of roleList()) {
        if (wanted && r.name !== wanted) continue;
        if (!isPrivateChat(r.target.chatId)) chats.add(String(r.target.chatId));
      }
    }
    await Promise.all([...chats].map((chatId) => membership.refresh(chatId, place.userId)));
  }

  return {
    isEnabled,
    offeredIn,
    isTalkCommand,
    createStartLink,
    prepare,
    validate,
    submit: callTasks.submit,
    status: callTasks.status,
    end: callEnd.end,
    observeDispatch: callTasks.observeDispatch,
    onFinalReplyDelivered: callTasks.onFinalReplyDelivered,
    noteAutosteer: callTasks.noteAutosteer,
    noteActivity: callTasks.noteActivity,
    meet,
  };
}

module.exports = { createVoiceCallService };
