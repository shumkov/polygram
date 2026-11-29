'use strict';

// Telegram's "/" menu shows only what the bot registers with
// setMyCommands. The menu must offer only commands polygram really
// handles, put /talk exactly where a voice call is on, and leave Telegram
// alone when it already has the right lists (a write per boot per chat
// would spend the bot's rate limit for nothing). The menu is a
// convenience: a failure logs and never reaches boot.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCommandMenu, planCommandMenus, generalCommands } = require('../lib/telegram/bot-commands');
const { ADMIN_CMD_RE } = require('../lib/handlers/gate-inbound');
const { isAbortRequest } = require('../lib/abort-detector');

const names = (list) => list.map((c) => c.command);
const scopeKey = (scope) => (scope.type === 'chat' ? `chat:${scope.chat_id}` : scope.type);

function config({ commands = true, chats = {}, bot = {}, defaults = {} } = {}) {
  return { bot: { allowConfigCommands: commands, ...bot }, defaults, chats };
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
  test('the general list follows allowConfigCommands; /stop works on every bot', () => {
    assert.deepEqual(names(generalCommands(config())), ['new', 'stop', 'config', 'model', 'effort', 'context', 'compact', 'reload']);
    assert.deepEqual(names(generalCommands(config({ commands: false }))), ['stop']);
  });

  test('/talk is listed for a chat where a voice call is on, first, and nowhere else', () => {
    const plan = planCommandMenus(config({ chats: { 100: { voiceCall: true }, 200: {}, 300: { voiceCall: false } } }));
    assert.deepEqual(names(plan.general), ['new', 'stop', 'config', 'model', 'effort', 'context', 'compact', 'reload']);
    assert.deepEqual(names(plan.chats.get('100')), ['talk', ...names(plan.general)]);
    assert.equal(plan.chats.get('200'), null);
    assert.equal(plan.chats.get('300'), null);
  });

  test('a forum chat with a voice call in one topic gets /talk chat-wide: topics have no list of their own', () => {
    const plan = planCommandMenus(config({ chats: { '-1001': { isolateTopics: true, topics: { 7: { name: 'Calls', voiceCall: true }, 8: { name: 'Other' } } } } }));
    assert.equal(plan.chats.get('-1001')[0].command, 'talk');
  });

  test('a bot-level voiceCall reaches every chat except one that turns it off', () => {
    const plan = planCommandMenus(config({ bot: { voiceCall: true }, chats: { 1: {}, 2: { voiceCall: false } } }));
    assert.equal(plan.chats.get('1')[0].command, 'talk');
    assert.equal(plan.chats.get('2'), null);
  });

  test('config keys that are not chat ids get no scope', () => {
    const plan = planCommandMenus(config({ chats: { 100: { voiceCall: true }, oops: { voiceCall: true } } }));
    assert.deepEqual([...plan.chats.keys()], ['100']);
  });

  test('every listed command is a valid Telegram command name with a description', () => {
    const plan = planCommandMenus(config({ chats: { 100: { voiceCall: true } } }));
    const list = plan.chats.get('100');
    assert.ok(list.length <= 100);
    for (const { command, description } of list) {
      assert.match(command, /^[a-z0-9_]{1,32}$/, command);
      assert.ok(description.length >= 1 && description.length <= 256, command);
    }
  });

  test('every listed command is one polygram handles', () => {
    const slash = fs.readFileSync(path.join(__dirname, '..', 'lib', 'handlers', 'slash-commands.js'), 'utf8');
    const polygram = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');
    const handled = (command) => {
      const text = `/${command}`;
      return isAbortRequest(text)
        || ADMIN_CMD_RE.test(text)
        || slash.includes(`text === '${text}'`)
        || polygram.includes(`text === '${text}'`);
    };
    for (const { command } of planCommandMenus(config({ chats: { 100: { voiceCall: true } } })).chats.get('100')) {
      assert.ok(handled(command), `/${command} is in the menu but no handler recognises it`);
    }
  });
});

describe('sync with Telegram', () => {
  const cfg = () => config({ chats: { 100: { voiceCall: true }, 200: {} } });

  test('a first sync sets the default list and the voice-call chat list', async () => {
    const api = fakeApi();
    const logger = quietLogger();
    const out = await createCommandMenu({ getApi: () => api, config: cfg(), label: 'b', logger }).sync();
    assert.deepEqual(api.writes(), ['setMyCommands default', 'setMyCommands chat:100']);
    assert.deepEqual(names(api.lists.get('default')), names(generalCommands(cfg())));
    assert.equal(api.lists.get('chat:100')[0].command, 'talk');
    assert.deepEqual(out, { written: 2, unchanged: 1, failed: 0, stopped: false });
    assert.deepEqual(logger.lines.error, []);
  });

  test('when Telegram already has the lists, a sync reads each scope once and writes nothing', async () => {
    const api = fakeApi();
    const menu = createCommandMenu({ getApi: () => api, config: cfg(), logger: quietLogger() });
    await menu.sync();
    api.calls.length = 0;
    const out = await menu.sync();
    assert.deepEqual(api.calls, ['getMyCommands default', 'getMyCommands chat:100', 'getMyCommands chat:200']);
    assert.equal(out.written, 0);
  });

  test('a changed description is written again', async () => {
    const stale = names(generalCommands(cfg())).map((command) => ({ command, description: 'old text' }));
    const api = fakeApi({ default: stale });
    await createCommandMenu({ getApi: () => api, config: config(), logger: quietLogger() }).sync();
    assert.deepEqual(api.writes(), ['setMyCommands default']);
  });

  test('a chat whose voice call was turned off loses its own list', async () => {
    const api = fakeApi({ 'chat:200': [{ command: 'talk', description: 'Start a live voice call' }] });
    await createCommandMenu({ getApi: () => api, config: cfg(), logger: quietLogger() }).sync();
    assert.ok(api.writes().includes('deleteMyCommands chat:200'));
    assert.equal(api.lists.has('chat:200'), false);
  });

  test('a chat the bot has left fails alone: the other scopes still sync and nothing throws', async () => {
    const api = fakeApi({}, { fail: { 'chat:100': Object.assign(new Error("Call to 'getMyCommands' failed! (400: Bad Request: chat not found)"), { description: 'Bad Request: chat not found' }) } });
    const logger = quietLogger();
    const out = await createCommandMenu({ getApi: () => api, config: config({ chats: { 100: { voiceCall: true }, 300: { voiceCall: true } } }), label: 'b', logger }).sync();
    assert.deepEqual(api.writes(), ['setMyCommands default', 'setMyCommands chat:300']);
    assert.equal(out.failed, 1);
    assert.equal(logger.lines.error.length, 1);
    assert.match(logger.lines.error[0], /chat 100 failed: Bad Request: chat not found/);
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
