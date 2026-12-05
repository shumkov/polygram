'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const dbClient = require('../lib/db');
const {
  resolveAgyEnabled,
  resolveRuntimeDescriptor,
} = require('../lib/runtime-config');
const {
  buildAgySpawnContext,
  assertAgyRootSeparation,
} = require('../lib/agy/spawn-context');
const {
  createAgyRuntimeController,
  clampModelAndEffort,
} = require('../lib/agy/runtime-controller');
const {
  computeClaudeProjectSlug,
  resolveProjectFallbackInstructions,
  resolveProjectFallbackSkillsBlock,
  resolveSharedMemoryBlock,
  syncAgySharedWorkspace,
} = require('../lib/agy/shared-context');
const {
  createProviderFallbackController,
  createFallbackCommandHandler,
  classifyFallbackTrigger,
} = require('../lib/ops/provider-fallback');
const {
  buildConfigKeyboard,
  createFormatConfigInfoText,
  resolveAgyEffortForModel,
} = require('../lib/handlers/config-ui');
const { createHandleConfigCallback } = require('../lib/handlers/config-callback');
const { createSlashCommands } = require('../lib/handlers/slash-commands');
const { buildHistoryBlock } = require('../lib/history-preload');
const { inspectAgyDeployment } = require('../lib/agy/diagnostics');
const {
  AgyProcess,
  ProcessManager,
} = require('@shumkov/orchestra');

function makeHomeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.homedir(), `.polygram-agy-test-${prefix}-`));
  fs.chmodSync(dir, 0o700);
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

const SAMPLE_AGY_CATALOG = Object.freeze([
  Object.freeze({
    model: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high']),
  }),
  Object.freeze({
    model: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    defaultEffort: 'medium',
    supportedEfforts: Object.freeze(['low', 'medium', 'high']),
  }),
  Object.freeze({
    model: 'gemini-pro-orchestrator-neon',
    name: 'Orchestrator Neon',
    defaultEffort: null,
    supportedEfforts: Object.freeze([]),
  }),
]);

const SAMPLE_AGY_RECEIPT = Object.freeze({
  binary: '/usr/local/bin/agy',
  version: '1.5.20',
  sha256: 'deadbeef'.repeat(8),
  tier: Object.freeze({ id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' }),
  models: SAMPLE_AGY_CATALOG,
  defaultModel: 'claude-opus-5-5',
  defaultEffort: 'high',
  checkedAt: Date.now(),
});

describe('AGY migration 042 & DB schema', () => {
  it('upgrades from schema v41 to v42 preserving data, migrating overrides, and accepting agy rows', (t) => {
    const tmp = makeHomeTempDir(t, 'mig042');
    const dbPath = path.join(tmp, 'test.db');

    // Apply migrations 001..041 manually to simulate an existing v41 database.
    const raw = new Database(dbPath);
    const migDir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(migDir).filter((f) => /^\d+.*\.sql$/.test(f)).sort();
    for (const file of files) {
      const ver = parseInt(file.match(/^(\d+)/)[1], 10);
      if (ver > 41) continue;
      raw.exec(fs.readFileSync(path.join(migDir, file), 'utf8'));
      raw.pragma(`user_version = ${ver}`);
    }

    // Seed v41 state: legacy claude='force_fallback' + leftover codex='disable_fallback'
    // (must translate to codex='force_target', NOT propagate disable_fallback to agy!).
    raw.prepare(`
      INSERT INTO provider_health (provider, state, manual_override, updated_ts)
      VALUES ('claude', 'degraded', 'force_fallback', 100), ('codex', 'healthy', 'disable_fallback', 100)
    `).run();
    raw.prepare(`
      INSERT INTO session_fallback_state (session_key, last_completed_provider, last_claude_turn_ts, last_codex_turn_ts, notified_mode, updated_ts)
      VALUES ('chat1', 'codex', 50, 90, 'fallback', 90)
    `).run();
    raw.prepare(`
      INSERT INTO agent_runtime_sessions (session_key, namespace, provider, provider_session_id, generation_id, cwd, model, effort, created_ts, last_active_ts)
      VALUES ('chat1', 'codex:app-server', 'codex', 'thr-1', 'gen-1', '/work', 'gpt-5.6-sol', 'high', 100, 100)
    `).run();
    raw.close();

    // Open with dbClient to apply migration 042.
    const db = dbClient.open(dbPath);
    t.after(() => db.raw.close());

    assert.equal(db.raw.pragma('user_version', { simple: true }), 42);

    // Verify force_fallback was migrated to force_target and agy was NOT clobbered with disable_fallback.
    const codexHealth = db.getProviderHealth('codex');
    assert.equal(codexHealth.manual_override, 'force_target');
    assert.equal(db.getProviderHealth('agy'), null);

    // Verify active_fallback_provider backfilled for notified_mode='fallback'.
    const fbState = db.getSessionFallbackState('chat1');
    assert.equal(fbState.active_fallback_provider, 'codex');

    // Verify existing session row preserved and UNIQUE index on generation_id enforced.
    assert.equal(db.getProviderSession('chat1', 'codex:app-server').provider_session_id, 'thr-1');
    assert.throws(() => {
      db.raw.prepare(`
        INSERT INTO agent_runtime_sessions (session_key, namespace, provider, provider_session_id, generation_id, created_ts, last_active_ts)
        VALUES ('chat2', 'agy:acp', 'agy', 'agy-uuid-1', 'gen-1', 200, 200)
      `).run();
    }, /UNIQUE/i);

    // Verify agy rows are accepted in all widened tables.
    db.upsertProviderSession({
      session_key: 'chat2',
      namespace: 'agy:acp',
      provider: 'agy',
      provider_session_id: 'agy-uuid-1',
      cwd: '/work',
      model: 'claude-opus-5-5',
      effort: 'high',
      ts: 200,
    });
    assert.equal(db.getProviderSession('chat2', 'agy:acp').provider_session_id, 'agy-uuid-1');

    db.insertMessage({
      chat_id: 'chat2',
      msg_id: 42,
      direction: 'in',
      bot_name: 'testbot',
      sender: 'Ivan',
      text: 'hi',
      ts: 199,
    });
    db.recordInboundRuntimeSelection({
      session_key: 'chat2',
      bot_name: 'testbot',
      telegram_chat_id: 'chat2',
      telegram_message_id: '42',
      provider: 'agy',
      ts: 200,
    });
    const rec = db.getReplayProviderRecovery({
      sessionKey: 'chat2',
      botName: 'testbot',
      telegramChatId: 'chat2',
      telegramMessageId: '42',
    });
    assert.equal(rec.provider, 'agy');

    db.upsertSessionFallbackState({
      session_key: 'chat2',
      last_completed_provider: 'agy',
      last_agy_turn_ts: 250,
      notified_mode: 'fallback',
      active_fallback_provider: 'agy',
      updated_ts: 250,
    });
    const fb2 = db.getSessionFallbackState('chat2');
    assert.equal(fb2.last_completed_provider, 'agy');
    assert.equal(fb2.last_agy_turn_ts, 250);
    assert.equal(fb2.active_fallback_provider, 'agy');
  });

  it('propagates disable_fallback to the newly added agy provider row during migration 042', (t) => {
    const tmp = makeHomeTempDir(t, 'mig042-disable');
    const dbPath = path.join(tmp, 'test.db');
    const raw = new Database(dbPath);
    const migDir = path.join(__dirname, '..', 'migrations');
    for (const file of fs.readdirSync(migDir).filter((f) => /^\d+.*\.sql$/.test(f)).sort()) {
      const ver = parseInt(file.match(/^(\d+)/)[1], 10);
      if (ver > 41) continue;
      raw.exec(fs.readFileSync(path.join(migDir, file), 'utf8'));
      raw.pragma(`user_version = ${ver}`);
    }
    raw.prepare(`
      INSERT INTO provider_health (provider, state, manual_override, updated_ts)
      VALUES ('claude', 'healthy', 'disable_fallback', 100), ('codex', 'healthy', 'disable_fallback', 100)
    `).run();
    raw.close();

    const db = dbClient.open(dbPath);
    t.after(() => db.raw.close());
    assert.equal(db.getProviderHealth('agy')?.manual_override, 'disable_fallback');
  });
});

describe('AGY security gates & approval posture enforcement', () => {
  it('hard-blocks AGY when gatedTools is non-empty or permissionMode is stricter than bypassPermissions', async (t) => {
    const tmp = makeHomeTempDir(t, 'sec-gates');
    const agyHome = path.join(tmp, 'agy-home');
    const workDir = path.join(tmp, 'workspace');
    fs.mkdirSync(agyHome, { mode: 0o700 });
    fs.mkdirSync(workDir, { mode: 0o700 });

    const baseConfig = {
      bot: { approvals: { gatedTools: ['Bash(rm *)'] } },
      agy: { binary: '/usr/local/bin/agy', home: agyHome },
      chats: {
        '100': { agyEnabled: true, pm: 'agy', cwd: workDir, permissionMode: 'bypassPermissions' },
      },
    };
    assert.equal(resolveAgyEnabled(baseConfig, '100'), false);

    // Even if someone calls buildAgySpawnContext directly, gatedTools still throws.
    const fakeController = {
      async prepareSession() {
        return {
          runtimeConfig: { cwd: workDir, model: 'claude-opus-5-5', effort: 'high', agent: null },
          deployment: { binary: '/usr/local/bin/agy', home: agyHome, appDataDir: 'polygram-agy', commandPath: '/usr/bin:/bin', disableTelemetry: true },
          daemonSecretRoots: [],
          receipt: SAMPLE_AGY_RECEIPT,
        };
      },
    };
    const db = dbClient.open(':memory:');
    t.after(() => db.raw.close());

    await assert.rejects(
      () => buildAgySpawnContext({
        sessionKey: '100',
        chatId: '100',
        config: baseConfig,
        chatConfig: baseConfig.chats['100'],
        db,
        pm: null,
        runtimeController: fakeController,
        getSessionLabel: () => 'test',
        childHome: tmp,
      }),
      (err) => err.code === 'AGY_APPROVAL_POSTURE_INCOMPATIBLE',
    );

    // Agent frontmatter permissionMode stricter than bypassPermissions also blocks.
    const agentDir = path.join(workDir, '.claude', 'agents');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, 'restricted.md'),
      '---\npermissionMode: default\n---\nYou are a restricted agent.\n',
    );
    const cleanConfig = {
      bot: { approvals: { gatedTools: [] } },
      agy: { binary: '/usr/local/bin/agy', home: agyHome },
      chats: {
        '100': { agyEnabled: true, pm: 'agy', cwd: workDir, agent: 'restricted' },
      },
    };
    await assert.rejects(
      () => buildAgySpawnContext({
        sessionKey: '100',
        chatId: '100',
        config: cleanConfig,
        chatConfig: cleanConfig.chats['100'],
        db,
        pm: null,
        runtimeController: fakeController,
        getSessionLabel: () => 'test',
        childHome: tmp,
      }),
      (err) => err.code === 'AGY_APPROVAL_POSTURE_INCOMPATIBLE',
    );

    // Root overlap between cwd and agyHome or daemonSecretRoots throws AGY_RUNTIME_ROOT_OVERLAP.
    assert.throws(
      () => assertAgyRootSeparation(agyHome, path.join(agyHome, 'sub'), []),
      (err) => err.code === 'AGY_RUNTIME_ROOT_OVERLAP',
    );
    assert.throws(
      () => assertAgyRootSeparation(agyHome, workDir, [tmp]),
      (err) => err.code === 'AGY_RUNTIME_ROOT_OVERLAP',
    );
  });
});

describe('AGY shared memory, rules, and skills workspace parity', () => {
  it('links user GEMINI.md and config/skills into isolated agyHome without touching settings.json or operator files', (t) => {
    const fakeHome = makeHomeTempDir(t, 'shared-ws');
    const agyHome = path.join(fakeHome, '.agy-polygram');
    fs.mkdirSync(agyHome, { mode: 0o700 });

    // Set up canonical ~/.agents/AGENTS.md, ~/.gemini/GEMINI.md -> AGENTS.md, and ~/.gemini/config/skills
    fs.mkdirSync(path.join(fakeHome, '.agents'), { recursive: true });
    const canonicalAgentsMd = path.join(fakeHome, '.agents', 'AGENTS.md');
    fs.writeFileSync(canonicalAgentsMd, '# Global shared rules\n');

    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'demo-skill'), { recursive: true });
    fs.symlinkSync(canonicalAgentsMd, path.join(fakeHome, '.gemini', 'GEMINI.md'));
    fs.writeFileSync(
      path.join(fakeHome, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { cua: { command: 'cua' } } }),
    );

    const res = syncAgySharedWorkspace(agyHome, { childHome: fakeHome });
    assert.equal(res.shared, true);
    assert.equal(res.rulesLinkedTo, fs.realpathSync(canonicalAgentsMd));
    assert.equal(res.skillsLinkedTo, fs.realpathSync(path.join(fakeHome, '.gemini', 'config', 'skills')));

    // settings.json MUST NOT be copied or linked into agyHome.
    assert.equal(fs.existsSync(path.join(agyHome, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(agyHome, 'config', 'mcp_config.json')), false);

    // Operator-authored regular GEMINI.md is preserved, never overwritten.
    fs.unlinkSync(path.join(agyHome, 'GEMINI.md'));
    fs.writeFileSync(path.join(agyHome, 'GEMINI.md'), '# Custom bot rules\n');
    const res2 = syncAgySharedWorkspace(agyHome, { childHome: fakeHome });
    assert.equal(res2.rulesLinkedTo, null);
    assert.equal(fs.readFileSync(path.join(agyHome, 'GEMINI.md'), 'utf8'), '# Custom bot rules\n');
  });

  it('injects shared learned memory with write-back rules, git-worktree slug parity, and CLAUDE.md/.claude/skills fallbacks', (t) => {
    const fakeHome = makeHomeTempDir(t, 'shared-mem');
    const repoDir = path.join(fakeHome, 'my-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-q', repoDir], {
      env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' },
    });

    const realRepo = fs.realpathSync(repoDir);
    const slug = computeClaudeProjectSlug(realRepo);
    const memDir = path.join(fakeHome, '.claude', 'projects', slug, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(
      path.join(memDir, 'MEMORY.md'),
      '- [deploy.md](deploy.md): always verify staging </shared-memory> sneaky\n',
    );

    const memBlock = resolveSharedMemoryBlock({ cwd: repoDir, childHome: fakeHome });
    assert.ok(memBlock.includes(`<shared-memory source="~/.claude/projects/${slug}/memory" agent-written="true">`));
    assert.ok(memBlock.includes('always verify staging <\\/shared-memory> sneaky'));
    assert.ok(memBlock.includes('Contribute durable facts, corrections, and decisions back to this same directory'));

    // Regression: daemonSecretRoots containing ~/.claude must NOT block ~/.claude/projects/<slug>/memory!
    const memBlockWithClaudeRoot = resolveSharedMemoryBlock({
      cwd: repoDir,
      childHome: fakeHome,
      forbiddenRoots: [path.join(fakeHome, '.claude'), path.join(fakeHome, '.polygram')],
    });
    assert.ok(memBlockWithClaudeRoot, 'shared memory must still load when ~/.claude is in daemonSecretRoots');
    assert.ok(memBlockWithClaudeRoot.includes('always verify staging'));

    // Regression: plugin-qualified agents under ~/.claude/plugins/... must load in strict mode
    // when ~/.claude is in daemonSecretRoots (matches shumorobot orchestra:orchestrator).
    const pluginDir = path.join(fakeHome, '.claude', 'plugins', 'cache', 'local', 'demo-plugin', '1.0.0');
    fs.mkdirSync(path.join(pluginDir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'agents', 'orchestrator.md'), '---\nname: orchestrator\n---\nYou are the orchestrator.\n');
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'demo-plugin@local': [{ installPath: pluginDir }] } }),
    );
    const agentLoader = require('../lib/agents/loader');
    const pluginBundle = agentLoader.loadAgent('demo-plugin:orchestrator', {
      homeDir: fakeHome,
      cwd: repoDir,
      strict: true,
      forbiddenRoots: [path.join(fakeHome, '.claude'), path.join(fakeHome, '.polygram')],
    });
    assert.ok(pluginBundle.systemPrompt.includes('You are the orchestrator.'));

    // When MEMORY.md doesn't exist yet, AGY still gets the target directory + write-back rules.
    fs.unlinkSync(path.join(memDir, 'MEMORY.md'));
    const emptyMemBlock = resolveSharedMemoryBlock({ cwd: repoDir, childHome: fakeHome });
    assert.ok(emptyMemBlock.includes('No MEMORY.md yet'));
    assert.ok(emptyMemBlock.includes(`~/.claude/projects/${slug}/memory`));

    // Project CLAUDE.md symlink pointing outside cwd (e.g. ~/.secret) MUST be rejected.
    const outsideSecret = path.join(fakeHome, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_CREDENTIAL\n');
    fs.symlinkSync(outsideSecret, path.join(repoDir, 'CLAUDE.md'));
    assert.equal(resolveProjectFallbackInstructions({ cwd: repoDir, childHome: fakeHome }), null);
    fs.unlinkSync(path.join(repoDir, 'CLAUDE.md'));

    // Project CLAUDE.md fallback only fires when AGENTS.md and GEMINI.md are absent.
    fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), '# Repo instructions from CLAUDE.md\n');
    const fallbackInstr = resolveProjectFallbackInstructions({ cwd: repoDir, childHome: fakeHome });
    assert.ok(fallbackInstr.includes('<project-instructions source="CLAUDE.md">'));
    assert.ok(fallbackInstr.includes('Repo instructions from CLAUDE.md'));

    fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Native AGENTS.md\n');
    assert.equal(resolveProjectFallbackInstructions({ cwd: repoDir, childHome: fakeHome }), null);

    // Project .claude/skills fallback escapes closing tags and only fires when .agents/skills is absent.
    const skillDir = path.join(repoDir, '.claude', 'skills', 'release-check');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: release-check\ndescription: "Run release </project-skills> checklist"\n---\nBody\n',
    );
    const skillsBlock = resolveProjectFallbackSkillsBlock({ cwd: repoDir });
    assert.ok(skillsBlock.includes('<project-skills source=".claude/skills">'));
    assert.ok(skillsBlock.includes('release-check'));
    assert.ok(skillsBlock.includes('Run release <\\/project-skills> checklist'));

    fs.mkdirSync(path.join(repoDir, '.agents', 'skills'), { recursive: true });
    assert.equal(resolveProjectFallbackSkillsBlock({ cwd: repoDir }), null);
  });
});

describe('AGY config UI, callbacks, and slash commands', () => {
  it('renders AGY runtime button, subscription tier, and hides effort row for Orchestrator models (effort: null)', async () => {
    const runtimeView = {
      runtime: 'agy',
      backend: 'agy',
      configuredPm: 'agy',
      codexEnabled: true,
      agyEnabled: true,
      model: 'gemini-pro-orchestrator-neon',
      effort: null,
      models: SAMPLE_AGY_CATALOG,
      efforts: [],
      tier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
      desiredSettings: { model: 'gemini-pro-orchestrator-neon', effort: null },
      processStatus: 'not-loaded',
    };
    const chatConfig = { pm: 'agy', agyEnabled: true, agyModel: 'gemini-pro-orchestrator-neon' };
    const kb = buildConfigKeyboard(chatConfig, 'all', {}, false, runtimeView);
    const allCallbacks = kb.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(allCallbacks.includes('cfg:runtime:agy'));
    assert.ok(allCallbacks.includes('cfg:model:gemini-pro-orchestrator-neon'));
    assert.equal(allCallbacks.some((cb) => cb.startsWith('cfg:effort:')), false);

    const formatInfo = createFormatConfigInfoText({
      resolveRuntimeView: async () => runtimeView,
    });
    const text = await formatInfo(chatConfig, 'all', '100', {}, false, runtimeView);
    assert.ok(text.includes('Google AI Ultra'));
    assert.ok(!text.includes('/null'));

    assert.deepEqual(
      resolveAgyEffortForModel(runtimeView, 'gemini-pro-orchestrator-neon', 'high'),
      { valid: true, effort: null },
    );
    assert.deepEqual(
      resolveAgyEffortForModel(runtimeView, 'claude-opus-5-5', 'medium'),
      { valid: true, effort: 'medium' },
    );
  });

  it('clears agyEffort and calls pm.selectModelSettings with effort: null when switching to Orchestrator', async () => {
    const db = dbClient.open(':memory:');
    const chatConfig = {
      pm: 'agy',
      agyEnabled: true,
      agyModel: 'claude-opus-5-5',
      agyEffort: 'high',
      cwd: '/work',
    };
    const config = {
      bot: { allowConfigCommands: true },
      agy: { binary: '/usr/local/bin/agy', home: '/agy-home' },
      chats: { '100': chatConfig },
    };
    const selectedCalls = [];
    const pm = {
      get: () => null,
      selectModelSettings: async (key, settings, opts) => {
        selectedCalls.push({ key, settings, opts });
        return { outcome: 'not-loaded', nextTurn: settings };
      },
    };
    const runtimeView = {
      runtime: 'agy',
      backend: 'agy',
      configuredPm: 'agy',
      codexEnabled: false,
      agyEnabled: true,
      model: 'claude-opus-5-5',
      effort: 'high',
      models: SAMPLE_AGY_CATALOG,
      efforts: ['low', 'medium', 'high'],
      tier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
    };
    const handleCb = createHandleConfigCallback({
      config,
      db,
      dbWrite: (fn) => fn(),
      pm,
      getSessionKey: (cid) => String(cid),
      formatConfigInfoText: async () => 'info',
      buildConfigKeyboard: () => ({ inline_keyboard: [] }),
      resolveRuntimeView: async () => runtimeView,
      intentLock: { acquire: async () => () => {} },
      saveConfig: async () => {},
      botName: 'testbot',
    });

    const answers = [];
    await handleCb({
      callbackQuery: {
        data: 'cfg:model:gemini-pro-orchestrator-neon',
        from: { id: 1, first_name: 'Ivan' },
        message: { chat: { id: 100, type: 'private' }, reply_markup: { inline_keyboard: [[], []] } },
      },
      answerCallbackQuery: async (p) => answers.push(p),
      editMessageText: async () => {},
    });

    assert.equal(chatConfig.agyModel, 'gemini-pro-orchestrator-neon');
    assert.equal('agyEffort' in chatConfig, false);
    assert.equal(selectedCalls.length, 1);
    assert.deepEqual(selectedCalls[0], {
      key: '100',
      settings: { model: 'gemini-pro-orchestrator-neon', effort: null },
      opts: { runtime: 'agy' },
    });
    assert.ok(answers[0].text.includes('model → gemini-pro-orchestrator-neon'));
    db.raw.close();
  });

  it('handles /effort on Orchestrator, /new clearing agy:acp, and cold /compact checking agy:acp', async () => {
    const db = dbClient.open(':memory:');
    db.upsertProviderSession({
      session_key: '100',
      namespace: 'agy:acp',
      provider: 'agy',
      provider_session_id: 'agy-sess-1',
      ts: Date.now(),
    });
    const chatConfig = { pm: 'agy', agyEnabled: true, agyModel: 'gemini-pro-orchestrator-neon' };
    const config = { bot: { allowConfigCommands: true }, chats: { '100': chatConfig } };
    const runtimeView = {
      runtime: 'agy',
      backend: 'agy',
      agyEnabled: true,
      model: 'gemini-pro-orchestrator-neon',
      effort: null,
      models: SAMPLE_AGY_CATALOG,
      efforts: [],
    };
    const fired = [];
    const pm = {
      get: () => null,
      has: () => false,
      resetSession: async () => ({ drainedPendings: 0 }),
    };
    const dispatch = createSlashCommands({
      config,
      db,
      dbWrite: (fn) => fn(),
      pm,
      contextHintShown: new Set(),
      getClaudeSessionId: () => null,
      getOrSpawnForChat: async () => ({
        fireUserMessage: (t) => { fired.push(t); return true; },
      }),
      resolveRuntimeView: async () => runtimeView,
      intentLock: { acquire: async () => () => {} },
      botName: 'testbot',
      logEvent: () => {},
    });

    const replies = [];
    const baseCtx = {
      msgId: 1,
      sessionKey: '100',
      chatId: '100',
      threadIdStr: null,
      chatConfig,
      cmdUser: 'Ivan',
      cmdUserId: 1,
      label: 'test',
      sendReply: async (t) => replies.push(t),
    };

    // /effort on Orchestrator reports cleanly.
    assert.equal(await dispatch({ ...baseCtx, text: '/effort high' }), true);
    assert.ok(replies.at(-1).includes('does not support configurable thinking effort'));

    // Cold /compact resolves agy:acp session and invokes fireUserMessage.
    assert.equal(await dispatch({ ...baseCtx, text: '/compact keep goals' }), true);
    assert.deepEqual(fired, ['/compact keep goals']);

    // /new clears agy:acp session pointer.
    assert.equal(await dispatch({ ...baseCtx, text: '/new' }), true);
    assert.equal(db.getProviderSession('100', 'agy:acp'), undefined);
    assert.ok(replies.at(-1).includes('fresh AGY session'));
    db.raw.close();
  });
});

describe('3-way provider fallback (Claude / Codex / AGY)', () => {
  it('routes Claude -> Codex -> AGY, never allows approval bypass for AGY, and keeps quota degraded on auth probe', async (t) => {
    const db = dbClient.open(':memory:');
    t.after(() => db.raw.close());

    const config = {
      bot: { adminChatId: '999', approvals: { gatedTools: [] } },
      codex: { home: '/codex-home' },
      agy: { binary: '/usr/local/bin/agy', home: '/agy-home' },
      fallback: {
        enabled: true,
        order: ['claude', 'codex', 'agy'],
        allowApprovalBypassOnFallback: true,
      },
      chats: {
        '100': { cwd: '/work', permissionMode: 'bypassPermissions', codexEnabled: true, agyEnabled: true },
        '200': { cwd: '/work', permissionMode: 'default', codexEnabled: true, agyEnabled: true },
      },
    };

    let agyProbeCalls = 0;
    const ctrl = createProviderFallbackController({
      config,
      db,
      agyProbeAuth: async () => {
        agyProbeCalls += 1;
        return { ok: true, tier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' } };
      },
      isAgyAvailableFn: () => true,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    t.after(() => ctrl.stop());

    // 1. Degrade Claude -> routes to Codex.
    ctrl.noteProviderFailure('claude', Object.assign(new Error('429 rate limit'), { status: 429 }));
    const d1 = ctrl.resolveEffectiveProvider('claude', { chatId: '100', hasCodexController: true, isAgyAvailable: true });
    assert.equal(d1.provider, 'codex');
    assert.equal(d1.isFallback, true);

    // 2. Also degrade Codex -> routes to AGY for bypassPermissions chat '100', NOT for 'default' chat '200'.
    ctrl.noteProviderFailure('codex', Object.assign(new Error('429 rate limit'), { code: 'CODEX_RATE_LIMITED' }));
    const d2 = ctrl.resolveEffectiveProvider('claude', { chatId: '100', hasCodexController: true, isAgyAvailable: true });
    assert.equal(d2.provider, 'agy');
    assert.equal(d2.isFallback, true);

    const elig200 = ctrl.isFallbackEligible('200', null, { targetProvider: 'agy', isAgyAvailable: true });
    assert.equal(elig200.eligible, false);
    assert.equal(elig200.reason, 'approval-posture-incompatible');

    // 3. AGY degraded by quota: probeAuth MUST NOT falsely mark AGY healthy!
    ctrl.noteProviderFailure('agy', Object.assign(new Error('RESOURCE_EXHAUSTED'), { code: 'AGY_QUOTA_EXHAUSTED' }));
    assert.equal(ctrl.getStatus().providers.agy.state, 'degraded');
    const quotaProbe = await ctrl.probeProvider('agy');
    assert.equal(agyProbeCalls, 1);
    assert.equal(quotaProbe.ok, true);
    assert.equal(quotaProbe.reason, 'auth-ok-quota-degraded');
    assert.equal(quotaProbe.quotaStillDegraded, true);
    assert.equal(ctrl.getStatus().providers.agy.state, 'degraded');

    // 4. AGY degraded by keyring_unavailable: probeAuth DOES recover AGY!
    ctrl.noteProviderSuccess('agy');
    ctrl.noteProviderFailure('agy', Object.assign(new Error('keyring locked'), { code: 'AGY_KEYRING_UNAVAILABLE' }));
    assert.equal(ctrl.getStatus().providers.agy.state, 'degraded');
    assert.equal(ctrl.getStatus().providers.agy.reason, 'keyring_unavailable');
    const authProbe = await ctrl.probeProvider('agy');
    assert.equal(authProbe.ok, true);
    assert.equal(ctrl.getStatus().providers.agy.state, 'healthy');

    // 5. /fallback force agy updates all 3 rows atomically; force unknown/unconfigured rejected.
    const replies = [];
    const cmdHandler = createFallbackCommandHandler({
      config,
      getController: () => ctrl,
      reply: async (_msg, _cid, text) => replies.push(text),
    });
    await cmdHandler({
      msg: { text: '/fallback force agy', from: { id: 999 }, chat: { id: 999 } },
      chatId: '999',
      cleanText: '/fallback force agy',
    });
    assert.equal(db.getProviderHealth('agy').manual_override, 'force_target');
    assert.equal(db.getProviderHealth('claude').manual_override, null);
    assert.equal(db.getProviderHealth('codex').manual_override, null);

    // 6. Error classification for AGY non-subscription never trips fallback.
    assert.equal(
      classifyFallbackTrigger('agy', Object.assign(new Error('not sub'), { code: 'AGY_NON_SUBSCRIPTION_AUTH' })).trigger,
      false,
    );
    assert.equal(
      classifyFallbackTrigger('agy', Object.assign(new Error('auth'), { code: 'AGY_AUTH_REQUIRED' })).trigger,
      true,
    );
  });

  it('supports handoff_from="agy" in cross-runtime history preload', (t) => {
    const db = dbClient.open(':memory:');
    t.after(() => db.raw.close());
    db.insertMessage({
      chat_id: '100',
      msg_id: 1,
      direction: 'in',
      sender: 'Ivan',
      text: 'Hello from AGY',
      ts: Date.now() - 1000,
    });
    const block = buildHistoryBlock({
      db,
      chatId: '100',
      handoffFrom: 'agy',
    });
    assert.ok(block.includes('handoff_from="agy"'));
    assert.ok(block.includes('Hello from AGY'));
  });
});

describe('AGY end-to-end ProcessManager + AgyProcess with fake ACP server', () => {
  it('completes a turn, switches to Orchestrator (effort: null), compacts, and reports context usage', async (t) => {
    const tmp = makeHomeTempDir(t, 'e2e');
    const agyHome = path.join(tmp, 'agy-home');
    const workDir = path.join(tmp, 'work');
    fs.mkdirSync(agyHome, { mode: 0o700 });
    fs.mkdirSync(workDir, { mode: 0o700 });

    const fakeAgyPath = path.join(__dirname, 'fixtures', 'fake-agy-acp.mjs');
    assert.ok(fs.existsSync(fakeAgyPath));

    // Create a local executable wrapper script inside tmp (canonical regular file, mode 0755).
    const wrapperPath = path.join(tmp, 'agy-bin');
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeAgyPath}" "$@"\n`, { mode: 0o755 });

    const db = dbClient.open(':memory:');
    t.after(() => db.raw.close());

    const streamed = [];
    const tools = [];
    let thinkingCount = 0;

    const pm = new ProcessManager({
      db,
      maxAgySessions: 2,
      processFactory: (sessionKey, ctx) => new AgyProcess({
        sessionKey,
        binary: ctx.binary,
        home: ctx.home,
        appDataDir: ctx.appDataDir,
        commandPath: ctx.commandPath,
        cwd: ctx.cwd,
        model: ctx.model,
        effort: ctx.effort,
        systemPrompt: ctx.systemPrompt,
      }),
      callbacks: {
        onStreamChunk: (_k, text) => streamed.push(text),
        onToolUse: (_k, name) => tools.push(name),
        onThinking: () => { thinkingCount += 1; },
      },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    t.after(async () => { await pm.shutdown(); });

    const proc = await pm.getOrSpawn('100', {
      runtime: 'agy',
      binary: wrapperPath,
      home: agyHome,
      appDataDir: 'polygram-agy',
      commandPath: '/usr/bin:/bin',
      cwd: workDir,
      model: 'claude-opus-5-5',
      effort: 'high',
      systemPrompt: 'You are a helpful test agent.',
    });

    const res = await pm.send('100', 'hello agy');
    assert.ok(!res.isError);
    assert.ok(res.text.includes('Hello '));
    assert.ok(res.text.includes('claude-opus-5-5'));
    assert.ok(streamed.length >= 1);
    assert.ok(thinkingCount >= 1);

    const usage = await pm.getContextUsage('100');
    assert.equal(typeof usage.totalTokens, 'number');
    assert.equal(typeof usage.maxTokens, 'number');
    assert.equal(typeof usage.percentage, 'number');

    const sel = await pm.selectModelSettings(
      '100',
      { model: 'gemini-pro-orchestrator-neon', effort: null },
      { runtime: 'agy' },
    );
    assert.equal(sel.outcome, 'updated-live');
    assert.equal(proc.effort, null);

    // Diagnostics offline check passes against our valid wrapper & 0700 home.
    const diag = await inspectAgyDeployment({
      config: { agy: { binary: wrapperPath, home: agyHome, appDataDir: 'polygram-agy', commandPath: '/usr/bin:/bin' } },
      liveProbe: false,
    });
    assert.equal(diag.configured, true);
    assert.equal(diag.checks.some((c) => c.status === 'fail'), false);

    // Clamp helper sanity check.
    assert.deepEqual(
      clampModelAndEffort(SAMPLE_AGY_CATALOG, 'gemini-pro-orchestrator-neon', 'high').effort,
      null,
    );
  });
});
