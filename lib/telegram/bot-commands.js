/**
 * The bot's "/" command menu (Telegram setMyCommands).
 *
 * Polygram owns the bot's command lists and reconciles them with Telegram
 * from its config: a default list of the general commands, and a per-chat
 * list that adds /talk where a live voice call is on for the chat or any of
 * its topics (topics cannot have a list of their own). Telegram shows the
 * most specific list that is set and never merges lists, so a chat's list
 * repeats the general commands. Only commands polygram itself handles for
 * everyone in the chat are listed: no synonyms, no commands that need an
 * argument, no operator-only ones. Design: docs/bot-commands-spec.md.
 *
 * A sync reads each scope's list and writes only what differs, one call at a
 * time, so a boot with an unchanged config makes no writes. Failures are
 * logged per scope and never thrown: the menu is a convenience, and the
 * commands work without it.
 */

'use strict';

const { resolveBoolOverride } = require('../config-override');
const { isRateLimitError } = require('./format');

const STOP = { command: 'stop', description: 'Stop the current reply' };
const TALK = { command: 'talk', description: 'Start a live voice call' };
// Commands gated on the bot's allowConfigCommands.
const CONFIG_COMMANDS = [
  { command: 'config', description: 'Show the model, effort and settings' },
  { command: 'model', description: 'Switch the model' },
  { command: 'effort', description: 'Switch the reasoning effort' },
  { command: 'context', description: 'Show how full the context window is' },
  { command: 'compact', description: 'Compact the conversation to free context' },
  { command: 'reload', description: 'Restart the session, keeping the conversation' },
];
const NEW = { command: 'new', description: 'Start a fresh session' };

const CHAT_ID_RE = /^-?[1-9]\d*$/;

/** The general list: what works in every chat of this bot. */
function generalCommands(config) {
  if (config?.bot?.allowConfigCommands !== true) return [STOP];
  return [NEW, STOP, ...CONFIG_COMMANDS];
}

/** Whether /talk is on for the chat itself or for any of its topics. */
function talkAvailable(config, chatId) {
  if (resolveBoolOverride(config, 'voiceCall', chatId, null)) return true;
  const topics = config?.chats?.[chatId]?.topics || {};
  return Object.keys(topics).some((threadId) => resolveBoolOverride(config, 'voiceCall', chatId, threadId));
}

/**
 * The lists polygram wants: `general` for the default scope, and for every
 * configured chat either its own list or null (no chat scope).
 */
function planCommandMenus(config) {
  const general = generalCommands(config);
  const chats = new Map();
  for (const chatId of Object.keys(config?.chats || {})) {
    if (!CHAT_ID_RE.test(chatId)) continue;
    chats.set(chatId, talkAvailable(config, chatId) ? [TALK, ...general] : null);
  }
  return { general, chats };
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
    const { general, chats } = planCommandMenus(config);
    const scopes = [{ name: 'default', scope: { type: 'default' }, want: general }];
    for (const [chatId, want] of chats) {
      scopes.push({ name: `chat ${chatId}`, scope: { type: 'chat', chat_id: Number(chatId) }, want });
    }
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

module.exports = { createCommandMenu, planCommandMenus, generalCommands };
