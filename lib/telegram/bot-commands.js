/**
 * The bot's "/" command menu (Telegram setMyCommands).
 *
 * Polygram owns the bot's command lists and reconciles them with Telegram
 * from its config. The commands that change a session (/new, /model,
 * /compact, ...) do not check who sends them, so they are offered only where
 * that is the sender's own business: private chats and group admins. In a
 * group everyone else sees the minimal list (/stop). Where a live voice call
 * is on for a chat or any of its topics (topics cannot have a list of their
 * own), the chat's lists add /talk.
 *
 * Telegram shows the most specific list that is set and never merges lists:
 * in a group, a chat's own list outranks the all-admins list, so a /talk
 * group gets a list for its admins too. When provider fallback is enabled and
 * a positive operator id (operatorUserId or adminChatId) is configured, /fallback
 * is added to the operator's own private chat and chat_member scopes in
 * configured groups so only the operator sees it. Only commands polygram
 * itself handles are listed: no synonyms and no commands that require an
 * argument to do anything. Design: docs/bot-commands-spec.md.
 *
 * A sync reads each scope's list and writes only what differs, one call at a
 * time, so a boot with an unchanged config makes no writes. Lists for a
 * language_code are not managed: the API cannot enumerate them. Failures are
 * logged per scope and never thrown: the menu is a convenience, and the
 * commands work without it.
 */

'use strict';

const { voiceCallOffered } = require('../voice-call/flags');
const { resolveFallbackConfig } = require('../ops/provider-fallback');
const { isRateLimitError } = require('./format');

const STOP = { command: 'stop', description: 'Stop the current reply' };
const TALK = { command: 'talk', description: 'Start a live voice call' };
const NEW = { command: 'new', description: 'Start a fresh session' };
const FALLBACK = { command: 'fallback', description: 'Show or control provider fallback' };
// Commands gated on the bot's allowConfigCommands.
const CONFIG_COMMANDS = [
  { command: 'config', description: 'Show the model, effort and settings' },
  { command: 'model', description: 'Switch the model' },
  { command: 'effort', description: 'Switch the reasoning effort' },
  { command: 'context', description: 'Show how full the context window is' },
  { command: 'compact', description: 'Compact the conversation to free context' },
  { command: 'reload', description: 'Restart the session, keeping the conversation' },
];
// What anyone in any chat may be offered.
const MINIMAL = [STOP];

const CHAT_ID_RE = /^-?[1-9]\d*$/;

/** The full list, for private chats and group admins. */
function fullCommands(config) {
  return config?.bot?.allowConfigCommands === true ? [NEW, STOP, ...CONFIG_COMMANDS] : MINIMAL;
}

/** Whether /talk is on for the chat itself or for any of its topics. */
function talkAvailable(config, chatId) {
  return voiceCallOffered(config, chatId);
}

/** Resolve the positive Telegram user/DM id for the bot operator, if any. */
function resolveOperatorId(config) {
  const raw = config?.bot?.operatorUserId ?? config?.bot?.adminChatId;
  if (raw == null || raw === '') return null;
  const str = String(raw);
  if (!CHAT_ID_RE.test(str)) return null;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * Every scope polygram manages, with the list it wants there; `want: null`
 * means no list of its own (Telegram falls back to a broader scope).
 */
function planCommandMenus(config) {
  const full = fullCommands(config);
  const operatorId = resolveOperatorId(config);
  const fallback = resolveFallbackConfig(config).enabled === true;
  const manageOperatorFallback = operatorId !== null && (fallback || Boolean(config?.codex) || Boolean(config?.agy));
  let operatorPrivateCovered = false;
  // A broad list equal to the default one adds nothing.
  const beyondDefault = (list) => (list === MINIMAL ? null : list);
  const scopes = [
    { name: 'default', scope: { type: 'default' }, want: MINIMAL },
    { name: 'private chats', scope: { type: 'all_private_chats' }, want: beyondDefault(full) },
    // Group members get the default list; a list here would outrank it.
    { name: 'group chats', scope: { type: 'all_group_chats' }, want: null },
    { name: 'group admins', scope: { type: 'all_chat_administrators' }, want: beyondDefault(full) },
  ];
  for (const chatId of Object.keys(config?.chats || {})) {
    if (!CHAT_ID_RE.test(chatId)) continue;
    const talk = talkAvailable(config, chatId);
    const chat_id = Number(chatId);
    // Telegram gives private chats (users) positive ids and groups negative
    // ones. A private chat has one member, who gets the full list.
    if (chat_id > 0) {
      if (operatorId !== null && chat_id === operatorId) {
        operatorPrivateCovered = true;
        const list = [...(talk ? [TALK] : []), ...full, ...(fallback ? [FALLBACK] : [])];
        scopes.push({ name: `chat ${chatId}`, scope: { type: 'chat', chat_id }, want: (talk || fallback) ? list : null });
      } else {
        scopes.push({ name: `chat ${chatId}`, scope: { type: 'chat', chat_id }, want: talk ? [TALK, ...full] : null });
      }
      continue;
    }
    scopes.push({ name: `chat ${chatId}`, scope: { type: 'chat', chat_id }, want: talk ? [TALK, ...MINIMAL] : null });
    scopes.push({
      name: `admins of chat ${chatId}`,
      scope: { type: 'chat_administrators', chat_id },
      want: talk && full !== MINIMAL ? [TALK, ...full] : null,
    });
    if (manageOperatorFallback) {
      scopes.push({
        name: `operator in chat ${chatId}`,
        scope: { type: 'chat_member', chat_id, user_id: operatorId },
        want: fallback ? [...(talk ? [TALK] : []), ...full, FALLBACK] : null,
      });
    }
  }
  if (manageOperatorFallback && !operatorPrivateCovered) {
    scopes.push({
      name: `chat ${operatorId}`,
      scope: { type: 'chat', chat_id: operatorId },
      want: fallback ? [...full, FALLBACK] : null,
    });
  }
  return scopes;
}

function sameCommands(a, b) {
  const list = (x) => (Array.isArray(x) ? x : []).map((c) => `${c.command}\n${c.description}`);
  const left = list(a);
  const right = list(b);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

function describeError(err) {
  return String(err?.description || err?.message || err || 'unknown').slice(0, 200);
}

/**
 * @param {object} opts
 * @param {() => object} opts.getApi  grammy's bot.api (setMyCommands,
 *   getMyCommands, deleteMyCommands)
 * @param {object} opts.config        the runtime config (config.bot is the active bot)
 * @param {string} [opts.label]       log prefix (the bot name)
 * @returns {{ sync: () => Promise<{ written: number, unchanged: number, failed: number, stopped: boolean }> }}
 */
function createCommandMenu({ getApi, config, label = 'polygram', logger = console }) {
  let chain = Promise.resolve();

  async function reconcile() {
    const api = getApi();
    const scopes = planCommandMenus(config);
    const result = { written: 0, unchanged: 0, failed: 0, stopped: false };
    for (const { name, scope, want } of scopes) {
      try {
        const have = await api.getMyCommands({ scope });
        if (want ? sameCommands(have, want) : !have?.length) { result.unchanged += 1; continue; }
        if (want) await api.setMyCommands(want, { scope });
        else await api.deleteMyCommands({ scope });
        result.written += 1;
        logger.log?.(`[${label}] command menu: ${want ? `set ${want.length} commands` : 'removed the list'} for ${name}`);
      } catch (err) {
        result.failed += 1;
        if (isRateLimitError(err)) {
          result.stopped = true;
          logger.error?.(`[${label}] command menu: rate limited at ${name}; the rest waits for the next sync: ${describeError(err)}`);
          break;
        }
        logger.error?.(`[${label}] command menu: ${name} failed: ${describeError(err)}`);
      }
    }
    return result;
  }

  // Syncs run one after another, so two never interleave their writes. A
  // sync resolves even when the config or the API cannot be read at all.
  function sync() {
    const run = chain.then(reconcile).catch((err) => {
      logger.error?.(`[${label}] command menu: sync failed: ${describeError(err)}`);
      return { written: 0, unchanged: 0, failed: 1, stopped: true };
    });
    chain = run;
    return run;
  }

  return { sync };
}

module.exports = { createCommandMenu, planCommandMenus };
