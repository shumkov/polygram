/**
 * Live voice calls: the daemon side of the entry check.
 *
 * A call is opened in two steps. `/talk` in a chat or topic with
 * `voiceCall: true` gives the operator a Mini App link carrying a start token
 * for that chat/topic (createStartLink). The Mini App then sends Telegram's
 * initData and the token to the talk service, which asks the daemon over IPC
 * (`call_validate`, validate below): the daemon alone holds the bot token, so
 * it alone can tell that initData is Telegram's and the user is the operator.
 * An accepted call gets a random callId and a `voice_calls` row. The start
 * token is single-use: its hash is stored with the call, so a replayed link
 * opens nothing.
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

const { resolveBoolOverride } = require('../config-override');
const { createExternalJobTargetResolver, isForumChat } = require('../external-jobs/runtime');
const { getTopicName } = require('../session-key');
const { createStartToken, verifyStartToken, loadOrCreateKey } = require('./start-token');
const { verifyInitData } = require('./init-data');
const { buildCallContext } = require('./context');
const { resolveCallEngine, resolveSilenceEnd, DEFAULT_SILENCE_END_S } = require('./engine');
const { callKeyOf } = require('./request-ids');
const { createVoiceCallTasks } = require('./tasks');
const { createVoiceCallEnd } = require('./transcript');

// BotFather short names: 3–30 letters, digits and underscores.
const APP_NAME = /^[A-Za-z0-9_]{3,30}$/;
const BOT_USERNAME = /^[A-Za-z0-9_]{5,32}$/;
const CALL_ID_BYTES = 16;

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
 * @param {() => number} [opts.now]
 * @param {Function} [opts.logEvent]
 * @param {object} [opts.logger]
 */
function createVoiceCallService({
  config, db, getSessionKey, resolveBackend,
  getBotUsername = () => null, getJobs = () => null,
  // The daemon's Telegram sender (tg(bot, method, params, meta)), for the
  // one line a call that ended for silence leaves in its chat.
  tg = null, bot = null, botName = null,
  now = Date.now, logEvent = () => {}, logger = console,
}) {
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

  function isEnabled(chatId, threadId = null) {
    return resolveBoolOverride(config, 'voiceCall', chatId, threadId);
  }

  // The same operator predicate the automation controls use:
  // operatorUserId, else a private adminChatId (a user id).
  function isOperator(userId) {
    const operator = Number(config.bot?.operatorUserId ?? config.bot?.adminChatId);
    return Number.isSafeInteger(operator) && operator > 0 && String(userId) === String(operator);
  }

  function chatLabel(chat, threadId) {
    const name = typeof chat.name === 'string' && chat.name ? chat.name : 'Chat';
    const topic = threadId == null ? null : getTopicName(chat, threadId);
    return topic ? `${name} · ${topic}` : name;
  }

  /**
   * The session a call in this chat/topic would talk to, or a refusal.
   * @returns {{ chatId: string, threadId: ?string, sessionKey: string, label: string }}
   */
  function resolvePlace(chatId, threadId = null) {
    const id = String(chatId);
    const chat = Object.hasOwn(config.chats || {}, id) ? config.chats[id] : null;
    const thread = threadId == null ? null : String(threadId);
    // Only a private chat with the bot, whatever the config says: no
    // tool-level gate covers a call's tasks yet (a Claude CLI session runs in
    // bypass, Codex never asks), so the framing is the only barrier, and a
    // call must not be opened where other people talk to the agent. A
    // private chat's id is its user's id, positive; groups, supergroups and
    // channels are negative. Lifted when the tool gate lands (#173).
    if (!/^[1-9]\d*$/.test(id) || thread != null) {
      throw refusal('VOICE_CALL_PRIVATE_ONLY', 'Voice calls work only in a private chat with the bot for now');
    }
    if (!chat || !isEnabled(id, thread)) {
      throw refusal('VOICE_CALL_NOT_ENABLED', 'Voice calls are not enabled in this chat');
    }
    if (config.bot?.externalJobs?.enabled !== true) {
      throw refusal('VOICE_CALL_UNAVAILABLE', 'Voice calls need external jobs enabled for this bot');
    }
    const route = thread != null ? { chatId: id, threadId: thread }
      : isForumChat(chat) ? { chatId: id, general: true } : { chatId: id };
    let target;
    try { target = resolveTarget(route); } catch (err) {
      throw refusal('VOICE_CALL_UNAVAILABLE', `Voice calls are unavailable here: ${err.message}`);
    }
    return { ...target, label: chatLabel(chat, thread) };
  }

  // A call row's place, checked again: config can change during a call.
  const resolveCallPlace = (call) => resolvePlace(call.chat_id, call.thread_id);
  const callTasks = createVoiceCallTasks({ db, getJobs, resolveCallPlace, now, logEvent, logger });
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
  const callEnd = createVoiceCallEnd({ db, getJobs, resolveCallPlace, onSilenceEnd: postSilenceLine, now, logEvent, logger });

  /**
   * The Mini App direct link for a call in this chat/topic.
   * @returns {{ url: string, expiresAt: number, label: string }}
   */
  function createStartLink({ chatId, threadId = null, userId }) {
    try {
      if (!isOperator(userId)) throw refusal('VOICE_CALL_NOT_OPERATOR', 'Voice calls are only for the bot operator');
      const place = resolvePlace(chatId, threadId);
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
      const { token, expiresAt } = createStartToken({ key: readKey(), chatId: place.chatId, threadId: place.threadId, userId, now: now() });
      logEvent('voice-call-link', { chat_id: place.chatId, thread_id: place.threadId, user_id: String(userId) });
      return { url: `https://t.me/${botUsername}/${appName}?startapp=${token}`, expiresAt, label: place.label };
    } catch (err) {
      logEvent('voice-call-link-refused', { chat_id: String(chatId), thread_id: threadId == null ? null : String(threadId), error_code: typeof err?.code === 'string' ? err.code : 'VOICE_CALL_FAILED' });
      throw err;
    }
  }

  /**
   * IPC `call_validate`. Checks, in order: initData, the start token, that
   * initData's start_param is present and is that token, the operator, the
   * chat requirements, that the token has not opened a call before; then
   * records the call.
   *
   * The row is keyed by the call key, never the callId (request-ids.js).
   * `context` is the chat's recent text for the talker (context.js), fixed
   * for the call; `superseded` are the call keys of the caller's earlier
   * calls this one ended, which the talk service then finalizes; `engine`
   * (and `openai`, its settings) is the voice engine (engine.js);
   * `silenceEndS` how long the call may be silent before it ends.
   * @returns {{ callId: string, chatLabel: string, callerName: ?string, context: string, superseded: string[],
   *   silenceEndS: number, engine: 'elevenlabs'|'openai', openai?: { voice: string, idleTimeoutS: number } }}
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
      if (!isOperator(auth.userId)) throw refusal('VOICE_CALL_NOT_OPERATOR', 'Voice calls are only for the bot operator');
      const place = resolvePlace(target.chatId, target.threadId);
      // Before the row: a misconfigured setting must not use up the token.
      const engine = resolveCallEngine(config, place.chatId);
      const silenceEndS = resolveSilenceEnd(config, place.chatId);
      const callId = crypto.randomBytes(CALL_ID_BYTES).toString('base64url');
      const started = db.startVoiceCall({
        call_id: callKeyOf(callId), chat_id: place.chatId, thread_id: place.threadId, user_id: auth.userId, started_at: ts,
        start_token_hash: crypto.createHash('sha256').update(startToken).digest('hex'),
      });
      if (started.tokenUsed) throw refusal('VOICE_CALL_TOKEN_USED', 'This start token has already opened a call');
      logEvent('voice-call-started', { chat_id: place.chatId, thread_id: place.threadId, user_id: auth.userId, count: started.superseded, provider: engine.engine });
      let context = '';
      try { context = buildCallContext(db, place); } catch (err) {
        // The call works without it; the talker then knows only the call.
        logger.warn?.(`[voice-call] chat context unavailable: ${err?.code || err?.name || 'Error'}`);
      }
      return { callId, chatLabel: place.label, callerName: auth.firstName, context, superseded: started.supersededCallIds, silenceEndS, ...engine };
    } catch (err) {
      logEvent('voice-call-refused', { error_code: typeof err?.code === 'string' ? err.code : 'VOICE_CALL_FAILED' });
      throw err;
    }
  }

  return {
    isEnabled,
    createStartLink,
    validate,
    submit: callTasks.submit,
    status: callTasks.status,
    end: callEnd.end,
    observeDispatch: callTasks.observeDispatch,
    onFinalReplyDelivered: callTasks.onFinalReplyDelivered,
    noteAutosteer: callTasks.noteAutosteer,
    noteActivity: callTasks.noteActivity,
  };
}

module.exports = { createVoiceCallService };
