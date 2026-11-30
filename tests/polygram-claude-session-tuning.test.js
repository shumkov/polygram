'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { parseExpressionAt } = require('acorn');
const { pickBackend } = require('@shumkov/orchestra');
const { buildCodexSpawnContext } = require('../lib/codex/spawn-context');
const { resolveClaudeSessionTuning } = require('../lib/claude-session-tuning');
const { resolvePromptBackend } = require('../lib/prompt');
const { resolveRuntimeDescriptor, processMatchesRuntime } = require('../lib/runtime-config');
const { resolveFileCaps, resolveMaxFileOverride } = require('../lib/attachments');
const { resolveSessionForSpawn } = require('../lib/db/sessions');
const { getChatIdFromKey, getTopicConfig } = require('../lib/session-key');

const entry = require.resolve('../polygram.js');
const source = fs.readFileSync(entry, 'utf8');

test('daemon rejects a bad shared bot setting even when the selected bot overrides it', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'polygram-tuning-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({
    bot: { promptCacheTtl: '2h' },
    bots: { primary: { promptCacheTtl: '1h', claudeCliAuthSource: 'invalid' } },
    chats: { 42: { bot: 'primary' } },
  }));
  const result = spawnSync(process.execPath, [entry, '--bot', 'primary'], {
    cwd, env: { HOME: cwd, PATH: process.env.PATH }, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /\[fatal\] bot\.promptCacheTtl/);
});

// Exercise the daemon's closures without starting polling or a provider.
function expressionAt(marker, prefix = '') {
  const start = source.indexOf(prefix + marker);
  assert.notEqual(start, -1, marker);
  return parseExpressionAt(source, start + prefix.length, { ecmaVersion: 'latest' });
}
function evaluate(node, context) {
  return vm.runInNewContext(`(${source.slice(node.start, node.end)})`, context);
}

test('Claude spawn, Orchestra factory fallbacks and settings card resolve the same scope', async () => {
  const chat = { pm: 'cli', isolateTopics: true, topics: { 7: { autoCompactWindow: '350k', promptCacheTtl: 'auto' } } };
  const config = { bot: { autoCompactWindow: '200k', promptCacheTtl: '1h' }, chats: { 42: chat } };
  const context = {
    config, resolveClaudeSessionTuning, resolvePromptBackend, resolveRuntimeDescriptor,
    resolveFileCaps, resolveMaxFileOverride, pickBackend, processMatchesRuntime, resolveSessionForSpawn,
    getChatIdFromKey, getTopicConfig, getSessionLabel: () => 'Orders', sessionDisplayHint: () => '',
    pm: null, db: { getSession: () => ({ claude_session_id: 'existing', pm_backend: 'cli' }) },
  };
  const spawn = evaluate(expressionAt('async function buildSpawnContext('), context);
  const view = evaluate(expressionAt('async function resolveSessionRuntimeView('), context);
  const factoryCall = expressionAt('createProcessFactory({', 'const orchestraProcessFactory = ');
  const resolver = (key) => evaluate(factoryCall.arguments[0].properties.find(p => p.key.name === key).value, context);
  const window = resolver('autoCompactWindow');
  const ttl = resolver('promptCacheTtl');
  for (const [sessionKey, expectedWindow, expectedTtl] of [
    ['42:7', 350000, null], ['42', 200000, '1h'],
  ]) {
    const ctx = await spawn(sessionKey);
    assert.equal(ctx.existingSessionId, 'existing');
    assert.equal(ctx.autoCompactWindow, expectedWindow);
    assert.equal(ctx.promptCacheTtl, expectedTtl);
    assert.equal(window(ctx.chatId, ctx.threadId, chat), expectedWindow);
    assert.equal(ttl(ctx.chatId, ctx.threadId, chat), expectedTtl);
    const runtime = await view({ sessionKey, chatId: ctx.chatId, threadId: ctx.threadId });
    assert.equal(runtime.autoCompactWindow, expectedWindow);
    assert.equal(runtime.promptCacheTtl, expectedTtl);
  }
  chat.topics[7] = { autoCompactWindow: 'auto', promptCacheTtl: '5m' };
  const resumed = await spawn('42:7');
  assert.equal(resumed.existingSessionId, 'existing');
  assert.equal(resumed.autoCompactWindow, null);
  assert.equal(window('42', '7', chat), null);
  assert.equal(resumed.promptCacheTtl, '5m');
  assert.equal(ttl('42', '7', chat), '5m');
});

test('Codex spawn contexts omit both Claude options even with inherited bot tuning', async () => {
  const config = { bot: { autoCompactWindow: '250k', promptCacheTtl: '1h' }, chats: { 42: { pm: 'codex', codexEnabled: true } } };
  const spawn = evaluate(expressionAt('async function buildSpawnContext('), {
    config, getChatIdFromKey, resolvePromptBackend, buildCodexSpawnContext,
    db: null, pm: null, getSessionLabel: () => 'Orders', logEvent() {},
    codexRuntimeController: { prepareSession: async () => ({ runtimeConfig: { spawnProfileId: 'profile' } }) },
  });
  const ctx = await spawn('42');
  assert.equal(ctx.runtime, 'codex');
  assert.equal(Object.hasOwn(ctx, 'autoCompactWindow'), false);
  assert.equal(Object.hasOwn(ctx, 'promptCacheTtl'), false);
});
