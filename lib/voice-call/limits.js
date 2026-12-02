/**
 * How much call time is left: a daily cap per chat or topic and a monthly
 * total per bot.
 *
 *   voiceCallDailyMinutes       per place, read from the topic, then the
 *                               chat, then the bot, then `defaults`
 *                               (default 120): the place's calls over the
 *                               last 24 hours
 *   voiceCallApp.monthlyMinutes per bot (default 1600): all the bot's calls
 *                               in the current UTC month
 *
 * GPT-Live bills the OpenAI key per minute, and any member of a group with
 * calls on can start one; these caps are the explained limit, the OpenAI
 * project's spending limit the hard one.
 *
 * A call counts its wall-clock minutes, rounded up and at most 60 (a call
 * the talk service lost still ends by then); a live call counts until now;
 * a call that never started (`not-started`) counts none. Calls running at
 * the same time each get what was left when they started, so together
 * they can overrun a cap by up to one call each.
 */

'use strict';

const { getTopicConfig } = require('../session-key');

const DEFAULT_DAILY_MINUTES = 120;
const DEFAULT_MONTHLY_MINUTES = 1600;
const MAX_CALL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60_000;
// Less than this left refuses a new call rather than open one that ends at
// once.
const MIN_LEFT_MINUTES = 2;

function notConfigured(message) {
  return Object.assign(new Error(message), { code: 'VOICE_CALL_NOT_CONFIGURED' });
}

// A cap under MIN_LEFT_MINUTES would refuse every call.
function minutesSetting(value, name) {
  if (!Number.isInteger(value) || value < MIN_LEFT_MINUTES) throw notConfigured(`${name} must be a whole number of minutes, ${MIN_LEFT_MINUTES} or more`);
  return value;
}

/** The daily cap of a chat or topic: topic, chat, bot, `defaults`, first set wins. */
function resolveDailyMinutes(config, chatId, threadId = null) {
  const chat = config?.chats?.[String(chatId)] || null;
  const topic = chat && threadId != null ? getTopicConfig(chat, String(threadId)) : null;
  const value = [topic, chat, config?.bot, config?.defaults]
    .map((tier) => (tier && typeof tier === 'object' ? tier.voiceCallDailyMinutes : undefined))
    .find((v) => v !== undefined);
  return value === undefined ? DEFAULT_DAILY_MINUTES : minutesSetting(value, 'voiceCallDailyMinutes');
}

/** The bot's monthly total, `voiceCallApp.monthlyMinutes`. */
function resolveMonthlyMinutes(config) {
  const value = config?.bot?.voiceCallApp?.monthlyMinutes;
  return value === undefined ? DEFAULT_MONTHLY_MINUTES : minutesSetting(value, 'voiceCallApp.monthlyMinutes');
}

/** A call row's minutes. */
function minutesOf(row, now) {
  // A Meet request not yet claimed has not started.
  if (row.end_reason === 'not-started' || row.status === 'requested') return 0;
  const end = Math.min(row.ended_at ?? now, row.started_at + MAX_CALL_MS);
  return Math.max(0, Math.ceil((end - row.started_at) / MIN_MS));
}

function monthStart(now) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/**
 * @param {object} opts
 * @param {object} opts.config
 * @param {{ listVoiceCallsSince: (since: number) => object[] }} opts.db
 * @param {string} opts.chatId
 * @param {?string} opts.threadId
 * @param {number} opts.now
 * @returns {{ daily: number, monthly: number, dailyUsed: number, monthlyUsed: number,
 *   minutesLeft: number, reached: null|'daily'|'monthly' }}  `reached` names the
 *   cap that leaves less than MIN_LEFT_MINUTES, the daily one first
 * @throws VOICE_CALL_NOT_CONFIGURED for a cap that is set but invalid
 */
function callTimeLeft({ config, db, chatId, threadId = null, now }) {
  const daily = resolveDailyMinutes(config, chatId, threadId);
  const monthly = resolveMonthlyMinutes(config);
  const dayFrom = now - DAY_MS;
  const monthFrom = monthStart(now);
  const thread = threadId == null ? null : String(threadId);
  let dailyUsed = 0;
  let monthlyUsed = 0;
  for (const row of db.listVoiceCallsSince(Math.min(dayFrom, monthFrom))) {
    const minutes = minutesOf(row, now);
    if (row.started_at >= monthFrom) monthlyUsed += minutes;
    if (row.started_at >= dayFrom && String(row.chat_id) === String(chatId) && (row.thread_id ?? null) === thread) dailyUsed += minutes;
  }
  const dailyLeft = Math.max(0, daily - dailyUsed);
  const monthlyLeft = Math.max(0, monthly - monthlyUsed);
  const reached = dailyLeft < MIN_LEFT_MINUTES ? 'daily' : monthlyLeft < MIN_LEFT_MINUTES ? 'monthly' : null;
  return { daily, monthly, dailyUsed, monthlyUsed, minutesLeft: Math.min(dailyLeft, monthlyLeft), reached };
}

module.exports = {
  resolveDailyMinutes, resolveMonthlyMinutes, minutesOf, callTimeLeft,
  DEFAULT_DAILY_MINUTES, DEFAULT_MONTHLY_MINUTES, MAX_CALL_MS,
};
