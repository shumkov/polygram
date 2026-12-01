'use strict';

// GPT-Live bills Ivan's OpenAI key per minute, and with calls open to every
// member of a group someone must stop the meter: a daily cap per chat or
// topic and a monthly total per bot, counted from the calls the daemon
// recorded.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveDailyMinutes, resolveMonthlyMinutes, minutesOf, callTimeLeft,
  DEFAULT_DAILY_MINUTES, DEFAULT_MONTHLY_MINUTES,
} = require('../lib/voice-call/limits');

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

const config = (over = {}) => ({
  bot: { voiceCallApp: { appName: 'talk' }, ...over.bot },
  defaults: over.defaults || {},
  chats: {
    '-100': { name: 'Forum', voiceCallDailyMinutes: 30, topics: { 7: { name: 'Ads', voiceCallDailyMinutes: 10 }, 8: 'Plain' } },
    '-200': { name: 'Group' },
    ...over.chats,
  },
});

describe('voice call minute caps', () => {
  test('defaults: 120 minutes a day per place, 1600 a month per bot', () => {
    assert.equal(DEFAULT_DAILY_MINUTES, 120);
    assert.equal(DEFAULT_MONTHLY_MINUTES, 1600);
    assert.equal(resolveDailyMinutes(config(), '-200', null), 120);
    assert.equal(resolveMonthlyMinutes(config()), 1600);
  });

  test('the daily cap walks topic, chat, bot, defaults; a topic without its own takes the chat\'s', () => {
    const c = config({ bot: { voiceCallDailyMinutes: 50 }, defaults: { voiceCallDailyMinutes: 70 } });
    assert.equal(resolveDailyMinutes(c, '-100', '7'), 10);
    assert.equal(resolveDailyMinutes(c, '-100', '8'), 30);
    assert.equal(resolveDailyMinutes(c, '-100', null), 30);
    assert.equal(resolveDailyMinutes(c, '-200', null), 50);
    assert.equal(resolveDailyMinutes(config({ defaults: { voiceCallDailyMinutes: 70 } }), '-200', null), 70);
    assert.equal(resolveMonthlyMinutes(config({ bot: { voiceCallApp: { monthlyMinutes: 900 } } })), 900);
  });

  test('a cap that is set but not a whole number of minutes refuses, so a typo is not unlimited', () => {
    // Under 2 minutes left refuses a call, so a cap of 1 would refuse them all.
    for (const bad of [0, 1, -5, 1.5, '60', true]) {
      assert.throws(() => resolveDailyMinutes(config({ chats: { '-300': { voiceCallDailyMinutes: bad } } }), '-300', null),
        (err) => err.code === 'VOICE_CALL_NOT_CONFIGURED', String(bad));
      assert.throws(() => resolveMonthlyMinutes(config({ bot: { voiceCallApp: { monthlyMinutes: bad } } })),
        (err) => err.code === 'VOICE_CALL_NOT_CONFIGURED', String(bad));
    }
  });

  test('a call counts its wall-clock minutes, rounded up, at most 60; a live call counts until now; a call that never started counts none', () => {
    assert.equal(minutesOf({ started_at: NOW - 10 * MIN, ended_at: NOW - 5 * MIN + 1000 }, NOW), 6);
    assert.equal(minutesOf({ started_at: NOW - 3 * MIN - 1, ended_at: null }, NOW), 4);
    assert.equal(minutesOf({ started_at: NOW - 5 * 60 * MIN, ended_at: null }, NOW), 60);
    assert.equal(minutesOf({ started_at: NOW - 10 * MIN, ended_at: NOW, end_reason: 'not-started' }, NOW), 0);
  });

  test('time left: the place\'s calls over the last 24 hours and the bot\'s calls this UTC month', () => {
    const rows = [
      // This place, today: 6 + 4 minutes.
      { chat_id: '-100', thread_id: '7', started_at: NOW - 60 * MIN, ended_at: NOW - 54 * MIN },
      { chat_id: '-100', thread_id: '7', started_at: NOW - 4 * MIN, ended_at: null },
      // This place, more than 24 hours ago: only the month.
      { chat_id: '-100', thread_id: '7', started_at: NOW - 25 * 60 * MIN, ended_at: NOW - 25 * 60 * MIN + 20 * MIN },
      // Another topic of the same chat: only the month.
      { chat_id: '-100', thread_id: '8', started_at: NOW - 30 * MIN, ended_at: NOW - 15 * MIN },
      // Last month: nothing.
      { chat_id: '-100', thread_id: '7', started_at: Date.UTC(2026, 10, 30, 23, 0, 0), ended_at: Date.UTC(2026, 10, 30, 23, 30, 0) },
    ];
    const db = { listVoiceCallsSince: (since) => rows.filter((r) => r.started_at >= since) };
    const left = callTimeLeft({ config: config({ bot: { voiceCallApp: { monthlyMinutes: 50 } } }), db, chatId: '-100', threadId: '7', now: NOW });
    assert.deepEqual(left, { daily: 10, monthly: 50, dailyUsed: 10, monthlyUsed: 45, minutesLeft: 0, reached: 'daily' });
    const roomy = callTimeLeft({ config: config({ chats: { '-100': { name: 'Forum', topics: { 7: 'Ads' } } } }), db, chatId: '-100', threadId: '7', now: NOW });
    assert.equal(roomy.minutesLeft, 110);
    assert.equal(roomy.reached, null);
    const month = callTimeLeft({ config: config({ bot: { voiceCallApp: { monthlyMinutes: 46 } } }), db, chatId: '-200', threadId: null, now: NOW });
    assert.deepEqual([month.minutesLeft, month.reached], [1, 'monthly']);
  });
});
