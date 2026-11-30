'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseAutoCompactWindow, parsePromptCacheTtl,
  validateClaudeSessionTuningConfig, resolveClaudeSessionTuning,
} = require('../lib/claude-session-tuning');

test('window spellings normalize to integer tokens, including rounded and boundary values', () => {
  for (const [raw, expected] of [
    [undefined, undefined], [null, undefined], [' Auto ', null],
    [100_000, 100_000], [200000, 200000], [1_000_000, 1_000_000],
    ['200000', 200000], ['200k', 200000], [' 350 K ', 350000],
    ['0.5m', 500000], ['1M', 1_000_000], ['100000.5', 100001],
  ]) {
    assert.equal(parseAutoCompactWindow(raw, 'window'), expected);
  }
  for (const raw of ['200', 50000, 2_000_000, '1000.001k', 250000.5,
    '2h', '200kk', '.5m', '2e5', '', NaN, Infinity, true, {}, []]) {
    assert.throws(() => parseAutoCompactWindow(raw, 'scope.window'), /scope\.window.*tokens/);
  }
});

test('cache TTL accepts only the two durations or an inheritance choice', () => {
  for (const [raw, expected] of [
    [undefined, undefined], [null, undefined], [' AUTO ', null], ['5m', '5m'], [' 1H ', '1h'],
  ]) {
    assert.equal(parsePromptCacheTtl(raw, 'ttl'), expected);
  }
  for (const raw of ['2h', '60m', 300, true, {}, '', NaN]) {
    assert.throws(() => parsePromptCacheTtl(raw, 'scope.ttl'), /scope\.ttl.*5m.*1h/);
  }
});

test('boot validates every active scope, including a masked bot field and shared-session topics', () => {
  function fixture() {
    return {
      defaults: {}, bot: {}, bots: { primary: { promptCacheTtl: '5m' }, other: { promptCacheTtl: 'bad' } },
      chats: {
        42: { bot: 'primary', topics: { 7: {}, 100: 'Orders' } },
        43: { bot: 'other', autoCompactWindow: 'bad' },
      },
    };
  }
  validateClaudeSessionTuningConfig(fixture(), 'primary');
  for (const path of ['defaults', 'bot', 'bots.primary', 'chats.42', 'chats.42.topics.7']) {
    for (const key of ['autoCompactWindow', 'promptCacheTtl']) {
      const config = fixture();
      const scope = path.split('.').reduce((obj, part) => obj[part], config);
      scope[key] = 'invalid';
      assert.throws(() => validateClaudeSessionTuningConfig(config, 'primary'),
        (error) => error instanceof TypeError && error.message.startsWith(`${path}.${key} `));
    }
  }
});

test('each setting resolves independently at the nearest scope, with auto terminating lookup', () => {
  const topic = { autoCompactWindow: '350k', promptCacheTtl: '1h' };
  const chat = { autoCompactWindow: '250k', promptCacheTtl: '5m', isolateTopics: true, topics: { 7: topic, 9: 'Orders' } };
  const config = {
    defaults: { autoCompactWindow: '1m', promptCacheTtl: '5m' },
    bot: { autoCompactWindow: '200k', promptCacheTtl: '1h' },
    chats: { 42: chat },
  };
  const check = (threadId, autoCompactWindow, promptCacheTtl) => {
    assert.deepEqual(resolveClaudeSessionTuning(config, { chatId: 42, threadId }), { autoCompactWindow, promptCacheTtl });
  };
  check(7, 350000, '1h');
  check(null, 250000, '5m');
  check(9, 250000, '5m');
  chat.isolateTopics = false;
  check(7, 250000, '5m');
  chat.isolateTopics = true;
  topic.autoCompactWindow = 'auto';
  topic.promptCacheTtl = null;
  check(7, null, '5m');
  chat.promptCacheTtl = 'auto';
  check(7, null, null);
  delete chat.autoCompactWindow;
  delete chat.promptCacheTtl;
  check(null, 200000, '1h');
  config.bot = {};
  check(null, 1000000, '5m');
  config.defaults = {};
  check(null, null, null);
});

test('prototype properties cannot supply a topic or tuning values', () => {
  const proto = { autoCompactWindow: 200000, promptCacheTtl: '1h' };
  const topics = Object.assign(Object.create({ 1: proto }), { 2: Object.create(proto) });
  const config = { chats: { 42: { isolateTopics: true, topics } } };
  for (const threadId of [1, 2]) {
    assert.deepEqual(resolveClaudeSessionTuning(config, { chatId: 42, threadId }),
      { autoCompactWindow: null, promptCacheTtl: null });
  }
});
