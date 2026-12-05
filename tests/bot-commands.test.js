'use strict';

// Telegram's "/" menu shows only what the bot registers with
// setMyCommands. The menu must offer only commands polygram really
// handles, put /talk exactly where a voice call is on, and leave Telegram
// alone when it already has the right lists (a write per boot per chat
// would spend the bot's rate limit for nothing). The session commands
// (/new, /model, ...) do not check the sender, so in a group only admins
// may be offered them: the menu must not invite any member to reset a
// shared session. The menu is a convenience: a failure logs and never
// reaches boot.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCommandMenu, planCommandMenus } = require('../lib/telegram/bot-commands');
const { ADMIN_CMD_RE } = require('../lib/handlers/gate-inbound');
const { isAbortRequest } = require('../lib/abort-detector');

const FULL = ['new', 'stop', 'config', 'model', 'effort', 'context', 'compact', 'reload'];
const names = (list) => (list ? list.map((c) => c.command) : null);
const scopeKey = (scope) => {
  if (scope.type === 'chat_member') return `${scope.type}:${scope.chat_id}:${scope.user_id}`;
  return scope.chat_id != null ? `${scope.type}:${scope.chat_id}` : scope.type;
};

function config({ commands = true, chats = {}, bot = {}, defaults = {}, codex = undefined, agy = undefined, fallback = undefined } = {}) {
  return {
    bot: { allowConfigCommands: commands, ...bot },
    defaults,
    chats,
    ...(codex !== undefined ? { codex } : {}),
    ...(agy !== undefined ? { agy } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
  };
}

/** The wanted command names per scope key; absent keys are not managed. */
function plan(cfg) {
  return Object.fromEntries(planCommandMenus(cfg).map(({ scope, want }) => [scopeKey(scope), names(want)]));
}

/** A Bot API holding command lists per scope; `fail` makes a scope's calls throw. */
function fakeApi(initial = {}, { fail = {} } = {}) {
  const lists = new Map(Object.entries(initial));
  const calls = [];
  const check = (method, scope) => {
    calls.push(`${method} ${scopeKey(scope)}`);
    const err = fail[scopeKey(scope)];
    if (err) throw err;
  };
  return {
    lists,
    calls,
    writes: () => calls.filter((c) => !c.startsWith('getMyCommands')),
    async getMyCommands({ scope }) { check('getMyCommands', scope); return (lists.get(scopeKey(scope)) || []).map((c) => ({ ...c })); },
    async setMyCommands(commands, { scope }) { check('setMyCommands', scope); lists.set(scopeKey(scope), commands.map((c) => ({ ...c }))); return true; },
    async deleteMyCommands({ scope }) { check('deleteMyCommands', scope); lists.delete(scopeKey(scope)); return true; },
  };
}

function quietLogger() {
  const lines = { log: [], error: [] };
  return { lines, log: (m) => lines.log.push(m), error: (m) => lines.error.push(m) };
}

describe('command lists', () => {
  test('everyone sees /stop; the session commands go to private chats and group admins only', () => {
    const p = plan(config());
    assert.deepEqual(p.default, ['stop']);
    assert.deepEqual(p.all_private_chats, FULL);
    assert.deepEqual(p.all_chat_administrators, FULL);
    // A list for all group chats would outrank the minimal default.
    assert.equal(p.all_group_chats, null);
  });

  test('a bot without allowConfigCommands never lists the session commands', () => {
    const p = plan(config({ commands: false, chats: { 5: { voiceCall: true }, '-100': { voiceCall: true } } }));
    assert.deepEqual(p.default, ['stop']);
    assert.equal(p.all_private_chats, null);
    assert.equal(p.all_chat_administrators, null);
    assert.deepEqual(p['chat:5'], ['talk', 'stop']);
    assert.deepEqual(p['chat:-100'], ['talk', 'stop']);
    assert.equal(p['chat_administrators:-100'], null);
  });

  test('a group with a voice call: members get /talk and /stop, its admins /talk and the full list', () => {
    const p = plan(config({ chats: { '-100': { voiceCall: true }, '-200': {}, '-300': { voiceCall: false } } }));
    assert.deepEqual(p['chat:-100'], ['talk', 'stop']);
    // A chat's own list outranks the all-admins list, so its admins need one too.
    assert.deepEqual(p['chat_administrators:-100'], ['talk', ...FULL]);
    for (const id of ['-200', '-300']) {
      assert.equal(p[`chat:${id}`], null);
      assert.equal(p[`chat_administrators:${id}`], null);
    }
  });

  test('a private chat with a voice call gets /talk and the full list, and no admins scope', () => {
    const p = plan(config({ chats: { 5: { voiceCall: true }, 6: {} } }));
    assert.deepEqual(p['chat:5'], ['talk', ...FULL]);
    assert.equal(p['chat:6'], null);
    assert.ok(!('chat_administrators:5' in p));
  });

  test('a forum chat with a voice call in one topic gets /talk chat-wide: topics have no list of their own', () => {
    const p = plan(config({ chats: { '-1001': { isolateTopics: true, topics: { 7: { name: 'Calls', voiceCall: true }, 8: { name: 'Other' } } } } }));
    assert.deepEqual(p['chat:-1001'], ['talk', 'stop']);
  });

  test('/meet needs a Meet link, so no list offers it, even where the Meet bot is on', () => {
    const p = plan(config({ chats: { 5: { meet: true, voiceCall: true }, '-100': { meet: true } } }));
    for (const list of Object.values(p)) assert.ok(!(list || []).includes('meet'));
    assert.deepEqual(p['chat:5'], ['talk', ...FULL]);
    assert.equal(p['chat:-100'], null, '`meet` alone adds no list');
  });

  test('a bot-level or default voiceCall turns /talk on nowhere: only a chat or topic does', () => {
    const p = plan(config({ bot: { voiceCall: true }, chats: { '-1': {}, '-2': { voiceCall: false }, '-3': { voiceCall: true } } }));
    assert.equal(p['chat:-1'], null);
    assert.equal(p['chat:-2'], null);
    assert.deepEqual(p['chat:-3'], ['talk', 'stop']);
  });

  test('config keys that are not chat ids get no scope', () => {
    const p = plan(config({ chats: { 100: { voiceCall: true }, oops: { voiceCall: true } } }));
    assert.deepEqual(Object.keys(p).filter((k) => k.includes(':')), ['chat:100']);
  });

  const everyList = () => planCommandMenus(config({
    bot: { adminChatId: '777' },
    codex: { home: '/codex' },
    chats: { 5: { voiceCall: true }, 777: { voiceCall: true }, '-100': { voiceCall: true } },
  })).map((s) => s.want).filter(Boolean);

  test('operator sees /fallback in their DM and configured groups when fallback is enabled, and nobody else does', () => {
    const p = plan(config({
      bot: { adminChatId: '777' },
      codex: { home: '/codex' },
      chats: { 5: {}, '-100': { voiceCall: true }, '-200': {} },
    }));
    assert.deepEqual(p.default, ['stop']);
    assert.deepEqual(p.all_private_chats, FULL);
    assert.deepEqual(p.all_chat_administrators, FULL);
    assert.equal(p['chat:5'], null);
    assert.deepEqual(p['chat:-100'], ['talk', 'stop']);
    assert.deepEqual(p['chat_administrators:-100'], ['talk', ...FULL]);
    assert.deepEqual(p['chat:777'], [...FULL, 'fallback']);
    assert.deepEqual(p['chat_member:-100:777'], ['talk', ...FULL, 'fallback']);
    assert.deepEqual(p['chat_member:-200:777'], [...FULL, 'fallback']);

    // When operator DM is already in config.chats with voiceCall, scopes do not duplicate
    const merged = planCommandMenus(config({
      bot: { operatorUserId: '777' },
      codex: { home: '/codex' },
      chats: { 777: { voiceCall: true } },
    }));
    const dmScopes = merged.filter((s) => s.scope.type === 'chat' && s.scope.chat_id === 777);
    assert.equal(dmScopes.length, 1);
    assert.deepEqual(names(dmScopes[0].want), ['talk', ...FULL, 'fallback']);

    // Top-level `agy` alone also enables operator /fallback command menu
    const agyPlan = plan(config({
      bot: { adminChatId: '777' },
      agy: { binary: '/usr/local/bin/agy', home: '/agy-polygram' },
      chats: { 5: {}, '-200': {} },
    }));
    assert.deepEqual(agyPlan['chat:777'], [...FULL, 'fallback']);
    assert.deepEqual(agyPlan['chat_member:-200:777'], [...FULL, 'fallback']);

    // Even with allowConfigCommands=false, operator still gets /fallback
    const noCfg = plan(config({
      commands: false,
      bot: { adminChatId: '777' },
      codex: { home: '/codex' },
      chats: { '-100': {} },
    }));
    assert.deepEqual(noCfg['chat:777'], ['stop', 'fallback']);
    assert.deepEqual(noCfg['chat_member:-100:777'], ['stop', 'fallback']);

    // Disabling fallback cleans up stale operator scopes
    const disabled = plan(config({
      bot: { adminChatId: '777' },
      codex: { home: '/codex' },
      fallback: { enabled: false },
      chats: { '-100': {} },
    }));
    assert.equal(disabled['chat:777'], null);
    assert.equal(disabled['chat_member:-100:777'], null);
  });

  test('every listed command is a valid Telegram command name with a description', () => {
    for (const list of everyList()) {
      assert.ok(list.length <= 100);
      for (const { command, description } of list) {
        assert.match(command, /^[a-z0-9_]{1,32}$/, command);
        assert.ok(description.length >= 1 && description.length <= 256, command);
      }
    }
  });

  test('every listed command is one polygram handles', () => {
    const slash = fs.readFileSync(path.join(__dirname, '..', 'lib', 'handlers', 'slash-commands.js'), 'utf8');
    const polygram = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');
    // /talk (and /talk@<bot>) is recognised by the voice call service.
    const voiceCall = fs.readFileSync(path.join(__dirname, '..', 'lib', 'voice-call', 'service.js'), 'utf8');
    // /fallback is recognised by the provider fallback handler.
    const fallbackHandler = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ops', 'provider-fallback.js'), 'utf8');
    const handled = (command) => {
      const text = `/${command}`;
      return isAbortRequest(text)
        || ADMIN_CMD_RE.test(text)
        || slash.includes(`text === '${text}'`)
        || polygram.includes(`text === '${text}'`)
        || voiceCall.includes(`text === '${text}'`)
        || fallbackHandler.includes(`\\/${command}`);
    };
    for (const list of everyList()) {
      for (const { command } of list) assert.ok(handled(command), `/${command} is in the menu but no handler recognises it`);
    }
  });
});

describe('sync with Telegram', () => {
  const cfg = () => config({ chats: { '-100': { voiceCall: true }, '-200': {}, 5: {} } });
  const ALL_SCOPES = [
    'default', 'all_private_chats', 'all_group_chats', 'all_chat_administrators',
    'chat:5', 'chat:-100', 'chat_administrators:-100', 'chat:-200', 'chat_administrators:-200',
  ];

  test('a first sync sets the default, private, admins and voice-call group lists', async () => {
    const api = fakeApi();
    const logger = quietLogger();
    const out = await createCommandMenu({ getApi: () => api, config: cfg(), label: 'b', logger }).sync();
    assert.deepEqual(api.writes(), [
      'setMyCommands default',
      'setMyCommands all_private_chats',
      'setMyCommands all_chat_administrators',
      'setMyCommands chat:-100',
      'setMyCommands chat_administrators:-100',
    ]);
    assert.deepEqual(names(api.lists.get('default')), ['stop']);
    assert.deepEqual(names(api.lists.get('chat:-100')), ['talk', 'stop']);
    assert.deepEqual(out, { written: 5, unchanged: 4, failed: 0, stopped: false });
    assert.deepEqual(logger.lines.error, []);
  });

  test('when Telegram already has the lists, a sync reads each scope once and writes nothing', async () => {
    const api = fakeApi();
    const menu = createCommandMenu({ getApi: () => api, config: cfg(), logger: quietLogger() });
    await menu.sync();
    api.calls.length = 0;
    const out = await menu.sync();
    assert.deepEqual(api.calls, ALL_SCOPES.map((k) => `getMyCommands ${k}`));
    assert.equal(out.written, 0);
  });

  test('a changed description is written again', async () => {
    const api = fakeApi({ default: [{ command: 'stop', description: 'old text' }] });
    await createCommandMenu({ getApi: () => api, config: config({ commands: false }), logger: quietLogger() }).sync();
    assert.deepEqual(api.writes(), ['setMyCommands default']);
  });

  test('lists polygram no longer wants are removed', async () => {
    const talk = [{ command: 'talk', description: 'Start a live voice call' }];
    const full = FULL.map((command) => ({ command, description: 'x' }));
    const api = fakeApi({
      'chat:-200': talk,
      'chat_administrators:-200': talk,
      // Left from a time when the bot allowed config commands.
      all_private_chats: full,
      all_chat_administrators: full,
      // Set by hand or by another tool: it would hide the default list from
      // every group member.
      all_group_chats: full,
    });
    await createCommandMenu({ getApi: () => api, config: config({ commands: false, chats: { '-200': {} } }), logger: quietLogger() }).sync();
    for (const key of ['chat:-200', 'chat_administrators:-200', 'all_private_chats', 'all_group_chats', 'all_chat_administrators']) {
      assert.ok(api.writes().includes(`deleteMyCommands ${key}`), key);
      assert.equal(api.lists.has(key), false, key);
    }
  });

  test('a chat the bot has left fails alone: the other scopes still sync and nothing throws', async () => {
    const api = fakeApi({}, { fail: { 'chat:-100': Object.assign(new Error("Call to 'getMyCommands' failed! (400: Bad Request: chat not found)"), { description: 'Bad Request: chat not found' }) } });
    const logger = quietLogger();
    const out = await createCommandMenu({ getApi: () => api, config: config({ chats: { '-100': { voiceCall: true }, '-300': { voiceCall: true } } }), label: 'b', logger }).sync();
    assert.ok(api.writes().includes('setMyCommands chat:-300'));
    assert.ok(api.writes().includes('setMyCommands chat_administrators:-100'));
    assert.equal(out.failed, 1);
    assert.equal(logger.lines.error.length, 1);
    assert.match(logger.lines.error[0], /chat -100 failed: Bad Request: chat not found/);
  });

  test('a rate limit stops the sync instead of pushing on', async () => {
    const tooMany = Object.assign(new Error("Call to 'setMyCommands' failed! (429: Too Many Requests: retry after 5)"), { error_code: 429, parameters: { retry_after: 5 } });
    const api = fakeApi({}, { fail: { default: tooMany } });
    const logger = quietLogger();
    const out = await createCommandMenu({ getApi: () => api, config: cfg(), logger }).sync();
    assert.deepEqual(api.calls, ['getMyCommands default']);
    assert.equal(out.stopped, true);
    assert.match(logger.lines.error[0], /rate limited at default/);
  });

  test('a sync that cannot even reach the API resolves and logs', async () => {
    const logger = quietLogger();
    const out = await createCommandMenu({ getApi: () => { throw new Error('no bot yet'); }, config: cfg(), logger }).sync();
    assert.equal(out.failed, 1);
    assert.match(logger.lines.error[0], /sync failed: no bot yet/);
  });

  test('overlapping syncs run one after the other', async () => {
    const api = fakeApi();
    let inFlight = 0;
    let maxInFlight = 0;
    const slowApi = {
      ...api,
      async getMyCommands(args) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return api.getMyCommands(args);
      },
    };
    const menu = createCommandMenu({ getApi: () => slowApi, config: cfg(), logger: quietLogger() });
    await Promise.all([menu.sync(), menu.sync()]);
    assert.equal(maxInFlight, 1);
  });
});

describe('boot wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');

  test('boot starts the sync without waiting for it, before polling', () => {
    const start = src.indexOf('commandMenu = createCommandMenu(');
    const poll = src.indexOf('const pollPromise = pollBot(bot)');
    assert.ok(start > 0 && poll > start, 'the menu is created before polling starts');
    assert.match(src.slice(start, poll), /\n {2}commandMenu\.sync\(\);\n/);
    assert.doesNotMatch(src, /await commandMenu/);
  });

  test('a chat migration syncs again: the new chat id needs its list', () => {
    const migration = src.slice(src.indexOf('config.chats[newChatId] = { ...config.chats[oldChatId] };'));
    assert.match(migration.slice(0, 400), /saveConfig\(\);\n\s+\/\/[^\n]*\n\s+commandMenu\?\.sync\(\);/);
  });
});
