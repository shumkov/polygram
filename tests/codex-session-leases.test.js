'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const Database = require('better-sqlite3');

const dbClient = require('../lib/db');
const { createSlashCommands } = require('../lib/handlers/slash-commands');
const { createCodexRuntimeProfileBuilder } = require('../lib/codex/runtime-profile');
const protocolSchema = require('@shumkov/orchestra/lib/codex/protocol-schema.json');

function makeTmpDir(t, prefix = 'polygram-codex-leases-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedPre035Db(dbPath) {
  const raw = new Database(dbPath);
  const migrationsDir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  let version = 0;
  for (const file of files) {
    if (file >= '035-') break;
    raw.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    version = Number(file.split('-')[0]);
  }
  raw.pragma(`user_version = ${version}`);
  return raw;
}

describe('Phase 1: per-session Codex leases & multi-row recovery', () => {
  test('migration 035 preserves active codex_daemon_lease under its generation session_key', (t) => {
    const dir = makeTmpDir(t);
    const dbPath = path.join(dir, 'mig.db');
    const raw = seedPre035Db(dbPath);
    raw.prepare(`
      INSERT INTO codex_runtime_identity (singleton, stable_host_id, last_boot_session_id, established_ts, updated_ts)
      VALUES (1, 'host-1', 'boot-1', 1000, 1000)
    `).run();
    raw.prepare(`
      INSERT INTO codex_generations (
        generation_id, session_key, thread_id, app_server_session_id,
        stable_host_id, boot_session_id, state, created_ts, updated_ts
      ) VALUES ('gen-1', 'chat-1:topic-2', 'thread-1', NULL, 'host-1', 'boot-1', 'active', 1000, 1000)
    `).run();
    raw.prepare(`
      INSERT INTO codex_daemon_lease (
        singleton, generation_id, stable_host_id, boot_session_id,
        status, quarantine_reason, acquired_ts, updated_ts, released_ts
      ) VALUES (1, 'gen-1', 'host-1', 'boot-1', 'active', NULL, 1000, 1000, NULL)
    `).run();
    raw.close();

    const db = dbClient.open(dbPath);
    t.after(() => db.raw.close());
    const lease = db.getCodexLease('chat-1:topic-2');
    assert.equal(lease.generation_id, 'gen-1');
    assert.equal(lease.status, 'active');
    assert.equal(
      db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='codex_daemon_lease'").get(),
      undefined,
    );
  });

  test('migration 035 fails closed when an active codex_daemon_lease row is orphaned', (t) => {
    const dir = makeTmpDir(t);
    const dbPath = path.join(dir, 'orphan.db');
    const raw = seedPre035Db(dbPath);
    raw.prepare(`
      INSERT INTO codex_daemon_lease (
        singleton, generation_id, stable_host_id, boot_session_id,
        status, quarantine_reason, acquired_ts, updated_ts, released_ts
      ) VALUES (1, NULL, 'host-1', 'boot-1', 'quarantined', 'orphaned', 1000, 1000, NULL)
    `).run();
    raw.close();

    assert.throws(() => dbClient.open(dbPath), /NOT NULL constraint failed: codex_session_leases\.session_key/);
  });

  test('multi-row boot reconciliation settles two surviving leases and advances boot identity once', (t) => {
    const dir = makeTmpDir(t);
    const db = dbClient.open(path.join(dir, 'multi-boot.db'));
    t.after(() => db.raw.close());

    const bootA = { stable_host_id: 'host-a', boot_session_id: 'boot-a' };
    db.createCodexGeneration({
      generation_id: 'gen-a',
      session_key: 'chat-a',
      thread_id: 'thread-a',
      ...bootA,
      ts: 1000,
    });
    db.createCodexGeneration({
      generation_id: 'gen-b',
      session_key: 'chat-b',
      thread_id: 'thread-b',
      ...bootA,
      ts: 1001,
    });
    db.acquireCodexLease({ generation_id: 'gen-a', ...bootA, ts: 1010 });
    db.acquireCodexLease({ generation_id: 'gen-b', ...bootA, ts: 1011 });

    assert.equal(db.listCodexLeases({ activeOnly: true }).length, 2);

    const blocked = db.reconstructCodexRecovery({
      stable_host_id: 'host-a',
      boot_session_id: 'boot-b',
      now: 2000,
    });
    assert.equal(blocked.status, 'recovery-blocked');
    assert.equal(blocked.leases.length, 2);

    const recovered = db.reconstructCodexRecovery({
      stable_host_id: 'host-a',
      boot_session_id: 'boot-b',
      startup_recovery: {
        exclusive_daemon_ownership: true,
        supervisor_grace_elapsed: true,
      },
      now: 2100,
    });
    assert.equal(recovered.status, 'clear');
    assert.equal(recovered.containmentReleased, true);
    assert.equal(db.listCodexLeases({ activeOnly: true }).length, 0);
    assert.equal(db.getCodexLease('chat-a').status, 'clear');
    assert.equal(db.getCodexLease('chat-b').status, 'clear');
    assert.equal(
      db.raw.prepare('SELECT last_boot_session_id FROM codex_runtime_identity WHERE singleton = 1').get().last_boot_session_id,
      'boot-b',
    );
  });

  test('/new resets session A while session B holds an active Codex lease', async (t) => {
    const dir = makeTmpDir(t);
    const db = dbClient.open(path.join(dir, 'slash-reset.db'));
    t.after(() => db.raw.close());

    const boot = { stable_host_id: 'host-a', boot_session_id: 'boot-a' };
    db.createCodexGeneration({
      generation_id: 'gen-b',
      session_key: 'chat-b',
      thread_id: 'thread-b',
      ...boot,
      ts: 1000,
    });
    db.acquireCodexLease({ generation_id: 'gen-b', ...boot, ts: 1010 });

    const replies = [];
    const handleSlashCommand = createSlashCommands({
      config: { bot: { allowConfigCommands: true }, chats: { 'chat-a': { pm: 'codex' } } },
      db,
      dbWrite: (fn) => fn(),
      pm: {
        get: () => null,
        resetSession: async () => ({ drainedPendings: 0 }),
        getModelSettingsStatus: async () => ({ outcome: 'daemon-busy' }),
      },
      pairings: null,
      parsePairingTtl: () => 0,
      contextHintShown: new Set(),
      formatContextReply: () => '',
      getClaudeSessionId: () => null,
      getOrSpawnForChat: async () => null,
      parsePairCodeArgs: () => null,
      modelVersionsDesc: {},
      resolveRuntimeView: async () => ({ runtime: 'codex', backend: 'codex' }),
      intentLock: { acquire: async () => () => {} },
      releaseSessionPassive: () => {},
      saveConfig: () => {},
      botName: 'testbot',
      logEvent: () => {},
      logger: { error: () => {}, warn: () => {}, log: () => {} },
    });

    const handled = await handleSlashCommand({
      text: '/new',
      chatId: 'chat-a',
      threadIdStr: null,
      sessionKey: 'chat-a',
      chatConfig: { pm: 'codex' },
      cmdUser: 'ivan',
      cmdUserId: 1,
      label: 'chat-a',
      sendReply: async (msg) => replies.push(msg),
    });

    assert.equal(handled, true);
    assert.match(replies[0], /Started a fresh Codex thread/);
    assert.equal(db.getCodexLease('chat-b').status, 'active');
  });

  test('runtimeProfileBuilder handles concurrent provisioning of the same workspace idempotently', async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.polygram-lease-test-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'ws-')));
    const codexHome = path.join(dir, 'codex-home');
    const keyFile = path.join(dir, 'proxy.key');
    const binaryPath = path.join(dir, 'codex-bin');
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Shared Workspace\n', { mode: 0o644 });
    fs.writeFileSync(keyFile, 'sk-test-proxy-key\n', { mode: 0o600 });
    fs.writeFileSync(binaryPath, '#!/bin/sh\n', { mode: 0o755 });

    const schema = protocolSchema;
    const target = process.platform === 'darwin' ? 'aarch64-apple-darwin' : 'x86_64-unknown-linux-musl';
    const sentinel = new Error('stop-after-provisioning');
    let characterizationCalls = 0;
    const builder = createCodexRuntimeProfileBuilder({
      clientFactory: () => {
        characterizationCalls += 1;
        throw sentinel;
      },
    });
    const binaryReceipt = Object.freeze({
      path: binaryPath,
      target,
      version: schema.cliVersion,
      sha256: schema.binarySha256ByTarget[target],
      protocolSchema: schema,
    });
    const secretRoot = path.join(dir, 'secrets');
    const tmpDir = path.join(dir, 'tmp');
    fs.mkdirSync(secretRoot, { mode: 0o700 });
    fs.mkdirSync(tmpDir, { mode: 0o700 });
    fs.mkdirSync(codexHome, { mode: 0o700 });
    const common = {
      binaryReceipt,
      codexHome,
      workspace,
      daemonSecretRoots: [secretRoot],
      model: 'gpt-5.6-sol',
      effort: 'high',
      processEnv: { HOME: dir, TMPDIR: tmpDir },
      access: { mode: 'trusted', commandPath: '/usr/bin:/bin' },
      proxy: { baseUrl: 'http://127.0.0.1:8318/v1', clientKeyFile: keyFile },
    };

    const results = await Promise.allSettled([
      builder.prepare(common),
      builder.prepare(common),
    ]);
    assert.equal(characterizationCalls, 2, 'both concurrent callers completed filesystem provisioning without EEXIST failure');
    for (const r of results) {
      assert.equal(r.status, 'rejected');
      assert.equal(r.reason, sentinel);
    }
  });
});
