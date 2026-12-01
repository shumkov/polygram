'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const history = require('./history');
const { getChatIdFromKey, getThreadIdFromKey } = require('./session-key');

const SCRIPT = path.resolve(__dirname, '../skills/history/scripts/query.js');
const SUBCOMMANDS = new Set(['recent', 'around', 'search', 'by-user', 'msg', 'stats']);
const FIELDS = ['sub', 'chatId', 'threadId', 'query', 'user', 'msgId', 'limit', 'since', 'days', 'before', 'after', 'includeOutbound'];
const MAX_TEXT = 500;
const INVALID_SCOPE = 'History scope is not valid; use the history command from your current turn';
const OTHER_CHAT = 'This session can read only its own chat';
const OTHER_TOPIC = 'This session can read only its own topic';
const NOT_BOT_CHAT = 'Not a chat of this bot';
// The admin's way to read every chat of the bot at once.
const ALL_CHATS = 'all';
const ONE_CHAT = new Set(['recent', 'around', 'msg']);
// How many earlier commands of a session still read. A turn overtaken by a
// queued prompt keeps its own command; anything older is refused, so a
// command copied into a shared file or handed to another session stops
// working after a few prompts.
const MAX_EARLIER_TOKENS = 4;
// Agent-supplied names echoed in an error (and so in the daemon log).
const shown = (value) => String(value).slice(0, 64);

function refuse(message) { return Object.assign(new Error(message), { code: 'HISTORY_SCOPE' }); }

function text(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw new Error(`Invalid history ${label}`);
  return value;
}
// A chat or thread id: a string or a finite number, nothing that only
// stringifies to one.
function ident(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return text(value, label);
}
function number(value, label) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid history ${label}`);
  return n;
}

// Transcript reads for agent sessions. Every prompt polygram sends a session
// carries a history command holding a fresh scope token; the daemon,
// never the agent, maps the token to the session and so to the one chat (and,
// for an isolated topic, the one topic) it may read. A chat or topic the
// agent names is only compared against that scope, never used to widen it.
// Tokens live in daemon memory, so a restart invalidates every command and
// the next prompt brings a new one. Only the operator's own private chat with
// the bot (the bot's adminChatId) may read other chats of the bot; every other
// session reads its own chat or topic, plus, for a person's assistant, the
// topic of a role its person may reach.
//
// `canReadTopic(sessionKey, { chatId, threadId })` answers that last case
// (the mailbox's membership-based canReadRoleTopic); `readsRoleTopics(key)`
// says whether a session is a person's assistant, for its instructions.
function createHistoryService({ config, db, botName, ipcDir = null, canReadTopic = () => false, readsRoleTopics = () => false }) {
  const sessions = new Map();
  const live = new Map();
  // An external job that the busy session defers is rebuilt on every retry;
  // it keeps one token, so retries cannot push a running turn's command out.
  const jobTokens = new Map();
  const jobOf = new Map();
  // Tokens that read only their own chat even in the admin chat: those minted
  // for a job (any same-user process can submit one, so a job turn is not the
  // operator asking), and every earlier token of a session once a job prompt
  // reaches it, since that turn still sees the older commands.
  const ownOnly = new Set();
  const usable = (sessionKey) => typeof sessionKey === 'string' && sessionKey !== '' && !!db?.raw;

  function forget(token) {
    sessions.delete(token);
    ownOnly.delete(token);
    const job = jobOf.get(token);
    if (job !== undefined) { jobOf.delete(token); jobTokens.delete(job); }
  }
  function mint(sessionKey) {
    const token = randomUUID();
    sessions.set(token, sessionKey);
    const tokens = [...(live.get(sessionKey) ?? []), token];
    while (tokens.length > MAX_EARLIER_TOKENS + 1) forget(tokens.shift());
    live.set(sessionKey, tokens);
    return token;
  }
  // A live voice call's task (its job carries the caller, set only by the
  // voice call service for a task on the call's own implicit route, which
  // no IPC client can submit to) is the caller's request in their chat: it
  // keeps one token per job like any job, but reads what a typed message in
  // that session reads.
  // Only a call task spoken by the caller keeps the caller's own history
  // reach; a companion or unknown speaker is narrowed to this chat only.
  const isCallTask = (job) => !!job?.voiceCallCaller && job.voiceCallCaller.isCaller !== false;
  function tokenFor(sessionKey, job) {
    if (!job) return mint(sessionKey);
    const key = `${job.routeId}\0${job.requestId}`;
    const kept = jobTokens.get(key);
    if (kept !== undefined && sessions.get(kept) === sessionKey) return kept;
    if (kept !== undefined) { jobTokens.delete(key); jobOf.delete(kept); }
    const token = mint(sessionKey);
    jobTokens.set(key, token);
    jobOf.set(token, key);
    if (!isCallTask(job)) ownOnly.add(token);
    return token;
  }
  // The session's newest token, minted when it has none.
  function scope(sessionKey) {
    if (!usable(sessionKey)) return null;
    return live.get(sessionKey)?.at(-1) ?? mint(sessionKey);
  }

  const botChats = () => Object.entries(config.chats || {})
    .filter(([, chat]) => chat && (!chat.bot || chat.bot === botName)).map(([id]) => id);

  // The chat and thread scope a session may read, re-derived from the live
  // config on every call, so a chat removed from the config stops being
  // readable at once. `admin` is decided here, from the session polygram
  // minted the token for, never from anything the agent sends. A group
  // admin chat grants nothing: every member of the group would share it.
  function scopeOf(sessionKey) {
    const chatId = getChatIdFromKey(sessionKey);
    const chat = config.chats?.[chatId];
    if (!chat || (chat.bot && chat.bot !== botName)) return null;
    const adminChatId = config.bot?.adminChatId;
    const admin = adminChatId !== undefined && adminChatId !== null && /^\d+$/.test(chatId) && chatId === String(adminChatId);
    const threadId = getThreadIdFromKey(sessionKey);
    // A topic session reads only its topic. The General topic of a chat with
    // isolated topics reads only rows without a thread. A chat-wide session
    // already sees every topic of its chat, so it reads all of them.
    if (threadId !== null) return { chatId, threadScope: threadId, admin };
    if (chat.isolateTopics === true) return { chatId, threadScope: null, admin };
    return { chatId, threadScope: undefined, admin };
  }
  function resolve(token) {
    const sessionKey = typeof token === 'string' ? sessions.get(token) : undefined;
    const own = sessionKey ? scopeOf(sessionKey) : null;
    if (!own) throw refuse(INVALID_SCOPE);
    // A job turn's token reads its own chat only: no admin reach, and no
    // role topics for a person's assistant either.
    return ownOnly.has(token) ? { ...own, admin: false, ownOnly: true, sessionKey } : { ...own, ownOnly: false, sessionKey };
  }

  // The command line appended to a prompt, with a token minted for it, or,
  // for an external job, the token its earlier attempts already carried.
  function instructions(sessionKey, job = null) {
    if (!usable(sessionKey)) return '';
    const token = tokenFor(sessionKey, job);
    const command = [...(ipcDir ? [`POLYGRAM_IPC_DIR=${JSON.stringify(ipcDir)}`] : []),
      ...[process.execPath, SCRIPT, botName, token].map((part) => JSON.stringify(part))].join(' ');
    const human = !job || isCallTask(job);
    const reach = human && scopeOf(sessionKey)?.admin
      ? ' It reads this conversation\'s own chat by default; as the operator\'s chat it may also read any chat of this bot with --chat <chat_id>, or --chat all with search, by-user and stats.'
      : human && readsRoleTopics(sessionKey)
        ? ' It reads this conversation\'s own chat by default; as a person\'s assistant it may also read the topic of a role your person can reach, with --chat <chat_id> --thread <topic_id> (no --thread for a role in a group\'s General). Other chats are not reachable.'
        : ' It reads only this conversation\'s own chat; other chats are not reachable.';
    return `\nOwn-chat history: run ${command} recent [--limit N] [--since 6h] | search <term> | by-user <name> | around --msg-id N | msg <msg_id> | stats [--days N]`
      + ` (add --format pretty for readable lines).${reach} Use the command from your current turn.\n`;
  }

  function query(token, input) {
    const own = resolve(token);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('History input object required');
    for (const key of Object.keys(input)) if (!FIELDS.includes(key)) throw new Error(`Unknown history field: ${shown(key)}`);
    if (!SUBCOMMANDS.has(input.sub)) throw new Error(`Unknown history subcommand: ${shown(input.sub)}`);
    const chatId = ident(input.chatId, 'chat');
    const threadId = ident(input.threadId, 'thread');
    let target = { chatIds: [own.chatId], chatId: own.chatId, threadScope: own.threadScope };
    if (chatId !== null && chatId !== own.chatId && !own.admin) {
      // A person's assistant reads exactly one role topic its person may
      // reach: that topic's rows, or a General's rows without a thread.
      if (own.ownOnly || chatId === ALL_CHATS || !botChats().includes(chatId) || !canReadTopic(own.sessionKey, { chatId, threadId })) throw refuse(OTHER_CHAT);
      target = { chatIds: [chatId], chatId, threadScope: threadId };
    } else if (chatId !== null && chatId !== own.chatId) {
      if (chatId === ALL_CHATS) {
        if (ONE_CHAT.has(input.sub)) throw new Error(`${input.sub}: name one chat; --chat all works with search, by-user and stats`);
        if (threadId !== null) throw new Error('--thread needs one chat, not --chat all');
        target = { chatIds: botChats(), chatId: null, threadScope: undefined };
      } else {
        if (!botChats().includes(chatId)) throw refuse(NOT_BOT_CHAT);
        target = { chatIds: [chatId], chatId, threadScope: undefined };
      }
    }
    let threadScope = target.threadScope;
    if (threadScope !== undefined) {
      if (threadId !== null && threadId !== threadScope) throw refuse(OTHER_TOPIC);
    } else if (threadId !== null) {
      threadScope = threadId;
    }
    const scoped = { allowedChatIds: target.chatIds, threadScope };
    const limit = number(input.limit, 'limit');
    const days = number(input.days, 'days');

    switch (input.sub) {
      case 'recent':
        return { rows: history.recent(db, {
          chatId: target.chatId,
          threadId: typeof threadScope === 'string' ? threadScope : null,
          scopeThread: threadScope === null,
          limit,
          since: text(input.since, 'since'),
          includeOutbound: input.includeOutbound !== false,
          allowedChatIds: scoped.allowedChatIds,
        }) };
      case 'around': {
        const msgId = number(input.msgId, 'message id');
        if (!msgId) throw new Error('around: --msg-id required');
        return { rows: history.around(db, { chatId: target.chatId, msgId, before: number(input.before, 'before') ?? 5, after: number(input.after, 'after') ?? 5, ...scoped }) };
      }
      case 'search': {
        const term = text(input.query, 'search term');
        if (!term) throw new Error('search: <term> required');
        return { rows: history.search(db, { query: term, user: text(input.user, 'user'), days: days ?? null, limit, ...scoped }) };
      }
      case 'by-user': {
        const user = text(input.user, 'user');
        if (!user) throw new Error('by-user: <user> required');
        return { rows: history.byUser(db, { user, days: days ?? 7, limit, ...scoped }) };
      }
      case 'msg': {
        const msgId = number(input.msgId, 'message id');
        if (!msgId) throw new Error('msg: <msg_id> required');
        const row = history.getMsg(db, { msgId, ...scoped });
        return { rows: row ? [row] : [] };
      }
      case 'stats':
        return { rows: history.stats(db, { days: days ?? 7, ...scoped }) };
      default:
        throw new Error(`Unknown history subcommand: ${shown(input.sub)}`);
    }
  }

  // Called when an external job's prompt is actually sent (not when a busy
  // session defers it): from then on the session's earlier commands read only
  // its own chat, until the next human prompt mints a fresh one.
  function noteJobSend(job) {
    for (const token of live.get(job?.target?.sessionKey) ?? []) ownOnly.add(token);
  }

  // A live voice call's task prompt was sent: like a typed message's, it
  // narrows nothing.
  function noteCallSend() {}

  return { scope, instructions, query, noteJobSend, noteCallSend };
}

module.exports = { createHistoryService };
