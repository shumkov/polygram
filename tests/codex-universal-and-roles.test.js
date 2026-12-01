'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');

const dbClient = require('../lib/db');
const { loadAgent, clearCache } = require('../lib/agents/loader');
const {
  resolveCodexEnabled,
  resolveCodexRuntimeCandidate,
  resolveRuntimeDescriptor,
} = require('../lib/runtime-config');
const { buildCodexSpawnContext } = require('../lib/codex/spawn-context');
const { createHandleConfigCallback } = require('../lib/handlers/config-callback');
const { buildConfigKeyboard } = require('../lib/handlers/config-ui');
const { buildHistoryBlock } = require('../lib/history-preload');

function makeTmpDir(t, prefix = 'polygram-p2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Phase 2: universal Codex enablement & mapped defaults', () => {
  test('Codex is enabled everywhere by default when config.codex is configured, and respects opt-out', () => {
    const config = {
      codex: { home: '/codex', binary: '/bin/codex' },
      chats: {
        '-1004292131077': {
          model: 'opus',
          effort: 'high',
          cwd: '/home/shumabit/shumabit-claude',
          topics: { '142': {}, '999': { codexEnabled: false } },
        },
      },
    };
    assert.equal(resolveCodexEnabled(config, '-1004292131077', '142'), true);
    assert.equal(resolveCodexEnabled(config, '-1004292131077', '999'), false);
    assert.equal(resolveCodexEnabled({ chats: config.chats }, '-1004292131077', '142'), false);
    // Default-on Codex stays disabled on approval-gated chats unless explicitly opted in
    assert.equal(resolveCodexEnabled({
      codex: config.codex,
      bot: { approvals: { gatedTools: ['Bash(rm *)'] } },
      chats: { '10': { cwd: '/work' }, '11': { cwd: '/work', codexEnabled: true } },
    }, '10'), false);
    assert.equal(resolveCodexEnabled({
      codex: config.codex,
      bot: { approvals: { gatedTools: ['Bash(rm *)'] } },
      chats: { '10': { cwd: '/work' }, '11': { cwd: '/work', codexEnabled: true } },
    }, '11'), true);
    assert.equal(resolveCodexEnabled({
      codex: config.codex,
      chats: { '12': { cwd: '/work', permissionMode: 'default' } },
    }, '12'), false);
  });

  test('prices-style chat with no codexModel/codexEffort resolves mapped defaults and renders Codex button', () => {
    const config = {
      codex: { home: '/codex', binary: '/bin/codex' },
      chats: {
        '-1004292131077': {
          model: 'opus',
          effort: 'max',
          cwd: '/home/shumabit/shumabit-claude',
          topics: { '142': {} },
        },
      },
    };
    const candidate = resolveCodexRuntimeCandidate({
      config,
      chatId: '-1004292131077',
      threadId: '142',
    });
    assert.equal(candidate.model, 'gpt-5.6-sol');
    assert.equal(candidate.effort, 'xhigh');
    assert.equal(candidate.cwd, '/home/shumabit/shumabit-claude');

    const sonnetCandidate = resolveCodexRuntimeCandidate({
      config: {
        codex: config.codex,
        chats: { '200': { model: 'sonnet', effort: 'medium', cwd: '/home/shumabit/shumabit-claude' } },
      },
      chatId: '200',
    });
    assert.equal(sonnetCandidate.model, 'gpt-5.6-luna');
    assert.equal(sonnetCandidate.effort, 'medium');

    const desc = resolveRuntimeDescriptor({ config, chatId: '-1004292131077', threadId: '142', defaultPm: 'cli' });
    assert.equal(desc.codexEnabled, true);
    const kb = buildConfigKeyboard(config.chats['-1004292131077'], 'all', {}, true, desc);
    const runtimeButtons = kb.inline_keyboard[0].map((b) => b.callback_data);
    assert.deepEqual(runtimeButtons, ['cfg:runtime:cli', 'cfg:runtime:codex']);
  });

  test('missing cwd still fails closed with CODEX_RUNTIME_SELECTION_INCOMPLETE', () => {
    const config = {
      codex: { home: '/codex', binary: '/bin/codex' },
      chats: { '100': { model: 'sonnet' } },
    };
    assert.throws(
      () => resolveCodexRuntimeCandidate({ config, chatId: '100' }),
      (err) => err.code === 'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    );
  });
});

describe('Phase 2: group-admin / operator auth on cfg:runtime:*', () => {
  function makeGroupCallback(from, chatType = 'supergroup') {
    const acks = [];
    return {
      callbackQuery: {
        data: 'cfg:runtime:codex',
        from,
        message: { chat: { id: -100123, type: chatType } },
      },
      answerCallbackQuery: async (args) => acks.push(args),
      editMessageText: async () => {},
      _acks: acks,
    };
  }

  test('rejects non-admin group member and allows verified group admin or operator', async () => {
    const config = {
      bot: { allowConfigCommands: true, adminChatId: '777' },
      codex: { home: '/codex', binary: '/bin/codex' },
      chats: { '-100123': { pm: 'cli', cwd: '/work' } },
    };
    let prepareCalls = 0;
    const makeHandler = (getChatMember) => createHandleConfigCallback({
      config,
      db: { logConfigChange: () => {} },
      dbWrite: (fn) => fn(),
      pm: { get: () => null, replaceRuntime: async () => {} },
      getSessionKey: (cid) => cid,
      formatConfigInfoText: async () => 'info',
      buildConfigKeyboard: () => ({ inline_keyboard: [] }),
      prepareRuntimeSelection: async () => { prepareCalls += 1; return { runtime: 'codex', backend: 'codex', models: [], efforts: [] }; },
      discardRuntimeSelection: () => {},
      buildSpawnContext: async () => ({ runtime: 'codex' }),
      getChatMember,
      intentLock: { acquire: async () => () => {} },
      saveConfig: async () => {},
      botName: 'testbot',
      logger: { error: () => {}, warn: () => {}, log: () => {} },
    });

    const memberCtx = makeGroupCallback({ id: 555, first_name: 'Member' });
    await makeHandler(async () => ({ status: 'member' }))(memberCtx);
    assert.equal(prepareCalls, 0);
    assert.match(memberCtx._acks[0].text, /Only group admins or the bot operator/);

    const botCtx = makeGroupCallback({ id: 777, is_bot: true, first_name: 'FakeBot' });
    await makeHandler(async () => ({ status: 'administrator' }))(botCtx);
    assert.equal(prepareCalls, 0);

    const privateBotCtx = makeGroupCallback({ id: 777, is_bot: true, first_name: 'FakeBot' }, 'private');
    await makeHandler(async () => ({ status: 'administrator' }))(privateBotCtx);
    assert.equal(prepareCalls, 0);

    const switchedCalls = [];
    const handlerWithSwitchHook = createHandleConfigCallback({
      config,
      db: { logConfigChange: () => {} },
      dbWrite: (fn) => fn(),
      pm: { get: () => null, replaceRuntime: async () => {} },
      getSessionKey: (cid) => cid,
      formatConfigInfoText: async () => 'info',
      buildConfigKeyboard: () => ({ inline_keyboard: [] }),
      prepareRuntimeSelection: async () => { prepareCalls += 1; return { runtime: 'codex', backend: 'codex', models: [], efforts: [] }; },
      discardRuntimeSelection: () => {},
      buildSpawnContext: async () => ({ runtime: 'codex' }),
      getChatMember: async () => ({ status: 'administrator' }),
      onManualRuntimeSwitch: (sessionKey, target) => switchedCalls.push({ sessionKey, target }),
      intentLock: { acquire: async () => () => {} },
      saveConfig: async () => {},
      botName: 'testbot',
      logger: { error: () => {}, warn: () => {}, log: () => {} },
    });
    const adminCtx = makeGroupCallback({ id: 555, first_name: 'Admin' });
    await handlerWithSwitchHook(adminCtx);
    assert.equal(prepareCalls, 1);
    assert.deepEqual(switchedCalls, [{ sessionKey: '-100123', target: 'codex' }]);

    config.chats['-100123'].pm = 'cli';
    const opCtx = makeGroupCallback({ id: 777, first_name: 'Operator' });
    await makeHandler(async () => { throw new Error('should not even need API lookup for operator'); })(opCtx);
    assert.equal(prepareCalls, 2);
  });
});

describe('Phase 2: hardened agent loader & Codex developerInstructions', () => {
  test('strict loadAgent rejects absolute @-imports, escapes, symlinks, forbidden roots, and oversized prompts', (t) => {
    clearCache();
    const dir = fs.realpathSync(makeTmpDir(t));
    const cwd = path.join(dir, 'ws');
    const homeDir = path.join(dir, 'home');
    const secrets = path.join(dir, 'secrets');
    fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude', 'agents'), { recursive: true });
    fs.mkdirSync(secrets, { recursive: true });
    fs.writeFileSync(path.join(secrets, 'secret.txt'), 'TOPSECRET');

    fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'abs.md'), `@${path.join(secrets, 'secret.txt')}\n`);
    assert.throws(
      () => loadAgent('abs', { homeDir, cwd, strict: true, forbiddenRoots: [secrets] }),
      (err) => err.code === 'AGENT_IMPORT_FORBIDDEN',
    );

    fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'escape.md'), '@../../../secrets/secret.txt\n');
    assert.throws(
      () => loadAgent('escape', { homeDir, cwd, strict: true, forbiddenRoots: [secrets] }),
      (err) => err.code === 'AGENT_IMPORT_FORBIDDEN',
    );

    fs.symlinkSync(path.join(secrets, 'secret.txt'), path.join(cwd, '.claude', 'agents', 'link.md'));
    assert.throws(
      () => loadAgent('link', { homeDir, cwd, strict: true, forbiddenRoots: [secrets] }),
      (err) => err.code === 'AGENT_IMPORT_FORBIDDEN',
    );

    fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'huge.md'), 'A'.repeat(70 * 1024));
    assert.throws(
      () => loadAgent('huge', { homeDir, cwd, strict: true, forbiddenRoots: [secrets] }),
      (err) => err.code === 'AGENT_PROMPT_TOO_LARGE',
    );

    fs.writeFileSync(path.join(cwd, '.claude', 'agents', '_base.md'), 'Base role rules.');
    fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'good.md'), '---\nname: good\n---\n@_base.md\nExtra rules.');
    const ok = loadAgent('good', { homeDir, cwd, strict: true, forbiddenRoots: [secrets] });
    assert.match(ok.systemPrompt, /Base role rules\.\nExtra rules\./);

    // Home-level ~/.claude/agents loads even when ~/.claude is in forbiddenRoots,
    // while @../.credentials.json inside ~/.claude is still blocked.
    fs.writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), '{"secret":"no"}');
    fs.writeFileSync(path.join(homeDir, '.claude', 'agents', 'home-good.md'), 'Home agent prompt.');
    fs.writeFileSync(path.join(homeDir, '.claude', 'agents', 'home-leak.md'), '@../.credentials.json\n');
    const claudeRoot = path.join(homeDir, '.claude');
    const homeOk = loadAgent('home-good', { homeDir, cwd, strict: true, forbiddenRoots: [claudeRoot] });
    assert.match(homeOk.systemPrompt, /Home agent prompt\./);
    assert.throws(
      () => loadAgent('home-leak', { homeDir, cwd, strict: true, forbiddenRoots: [claudeRoot] }),
      (err) => err.code === 'AGENT_IMPORT_FORBIDDEN',
    );
  });

  test('buildCodexSpawnContext passes developerInstructions on normal spawn & strictResume, fails closed on missing agent, and drifts on agent change/removal', async (t) => {
    clearCache();
    const dir = fs.realpathSync(makeTmpDir(t));
    const cwd = path.join(dir, 'ws');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'builder.md'), 'You are the UMI builder.');

    const db = dbClient.open(path.join(dir, 'spawn.db'));
    t.after(() => db.raw.close());

    const runtimeController = {
      prepareSession: async () => ({
        codexHome: path.join(dir, 'codex-home'),
        runtimeConfig: {
          cwd,
          model: 'gpt-5.6-sol',
          effort: 'high',
          spawnProfileId: 'profile-1',
          agent: 'builder',
        },
      }),
      processReplacementReason: () => null,
    };

    const ctx = await buildCodexSpawnContext({
      sessionKey: 'chat-1',
      chatId: 'chat-1',
      threadId: null,
      chatConfig: { agent: 'builder', cwd },
      db,
      pm: { get: () => null },
      runtimeController,
      getSessionLabel: () => 'chat-1',
      logEvent: () => {},
      childHome: homeDir,
      displayHint: () => 'Display rules for Telegram.',
      logger: { error: () => {}, warn: () => {}, log: () => {} },
    });
    assert.equal(ctx.agent, 'builder');
    assert.match(ctx.developerInstructions, /You are the UMI builder\./);
    assert.match(ctx.developerInstructions, /Display rules for Telegram\./);

    await assert.rejects(
      () => buildCodexSpawnContext({
        sessionKey: 'chat-2',
        chatId: 'chat-2',
        threadId: null,
        chatConfig: { agent: 'missing-role', cwd },
        db,
        pm: { get: () => null },
        runtimeController,
        getSessionLabel: () => 'chat-2',
        logEvent: () => {},
        childHome: homeDir,
        logger: { error: () => {}, warn: () => {}, log: () => {} },
      }),
      (err) => err.code === 'CODEX_AGENT_PROMPT_UNAVAILABLE',
    );

    db.upsertProviderSession({
      session_key: 'chat-1',
      namespace: 'codex:app-server',
      provider: 'codex',
      provider_session_id: 'thread-old',
      agent: 'builder',
      cwd,
      model: 'gpt-5.6-sol',
      effort: 'high',
      pm_backend: 'codex',
      ts: 1000,
    });
    const driftEvents = [];
    const ctxAfterRemoval = await buildCodexSpawnContext({
      sessionKey: 'chat-1',
      chatId: 'chat-1',
      threadId: null,
      chatConfig: { cwd },
      db,
      pm: { get: () => null },
      runtimeController: {
        prepareSession: async () => ({
          codexHome: path.join(dir, 'codex-home'),
          runtimeConfig: { cwd, model: 'gpt-5.6-sol', effort: 'high', spawnProfileId: 'profile-1', agent: null },
        }),
        processReplacementReason: () => null,
      },
      getSessionLabel: () => 'chat-1',
      logEvent: (kind, detail) => driftEvents.push({ kind, detail }),
      childHome: homeDir,
      logger: { error: () => {}, warn: () => {}, log: () => {} },
    });
    assert.equal(ctxAfterRemoval.existingSessionId, null);
    assert.ok(driftEvents.some((e) => e.kind === 'session-config-drift' && e.detail.fields.includes('agent')));

    // Fallback to Codex blocks when agent frontmatter requires a stricter permissionMode
    fs.writeFileSync(
      path.join(cwd, '.claude', 'agents', 'strict-role.md'),
      '---\nname: strict-role\npermissionMode: default\n---\nStrict approval role.',
    );
    await assert.rejects(
      () => buildCodexSpawnContext({
        sessionKey: 'chat-3',
        chatId: 'chat-3',
        threadId: null,
        chatConfig: { agent: 'strict-role', cwd },
        db,
        pm: { get: () => null },
        runtimeController,
        getSessionLabel: () => 'chat-3',
        logEvent: () => {},
        isFallback: true,
        allowApprovalBypassOnFallback: false,
        childHome: homeDir,
        logger: { error: () => {}, warn: () => {}, log: () => {} },
      }),
      (err) => err.code === 'CODEX_APPROVAL_POSTURE_INCOMPATIBLE',
    );
  });
});

describe('Phase 2: cross-runtime delta history preload', () => {
  test('buildHistoryBlock filters by afterTs and emits handoff_from attribute with topic isolation', (t) => {
    const dir = makeTmpDir(t);
    const db = dbClient.open(path.join(dir, 'hist.db'));
    t.after(() => db.raw.close());

    const baseTs = Date.now() - 60_000;
    db.insertMessage({ chat_id: '-100', thread_id: '142', msg_id: 1, direction: 'in', user: 'Ivan', text: 'old claude msg', ts: baseTs, bot_name: 'shumabit' });
    db.insertMessage({ chat_id: '-100', thread_id: '142', msg_id: 2, direction: 'in', user: 'Ivan', text: 'codex turn msg', ts: baseTs + 10_000, bot_name: 'shumabit' });
    db.insertMessage({ chat_id: '-100', thread_id: '142', msg_id: 3, direction: 'out', user: 'shumabit', text: 'codex reply <script>', ts: baseTs + 15_000, bot_name: 'shumabit' });
    db.insertMessage({ chat_id: '-100', thread_id: '999', msg_id: 4, direction: 'in', user: 'Ivan', text: 'other topic leak', ts: baseTs + 12_000, bot_name: 'shumabit' });

    const block = buildHistoryBlock({
      db,
      chatId: '-100',
      threadId: '142',
      isolateTopics: true,
      afterTs: baseTs + 5_000,
      handoffFrom: 'codex',
    });
    assert.match(block, /handoff_from="codex"/);
    assert.match(block, /codex turn msg/);
    assert.match(block, /codex reply &lt;script&gt;/);
    assert.doesNotMatch(block, /old claude msg/);
    assert.doesNotMatch(block, /other topic leak/);
  });
});
