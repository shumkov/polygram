'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');

const { open, SCHEMA_VERSION } = require('../lib/db');
const { enforceEventDetailSchema } = require('../lib/db/event-detail-schema');
const { createHeartbeat } = require('../lib/ops/heartbeat');
const { createAuthDisabledGate } = require('../lib/ops/auth-disabled-gate');
const { createGateInbound } = require('../lib/handlers/gate-inbound');
const { createFormatConfigInfoText } = require('../lib/handlers/config-ui');
const { createDispatcher } = require('../lib/handlers/dispatcher');
const { createExternalJobStore } = require('../lib/external-jobs/store');
const { createExternalJobService } = require('../lib/external-jobs/service');
const { createExternalJobRuntime } = require('../lib/external-jobs/runtime');
const {
  createProviderFallbackController,
  createFallbackCommandHandler,
  resolveFallbackConfig,
  classifyFallbackTrigger,
  parseRetryAfterMs,
  readValidatedClaudeProxyConfig,
  isFallbackEligible,
} = require('../lib/ops/provider-fallback');
const { freshDb, cleanupDb, insertInbound } = require('./helpers/db-fixture');

function makeSecureTempDir(t) {
  // Place inside homedir (0700) so parent-chain writability check passes cleanly
  // (system /tmp has 01777 world-writable bits which proxy-config validation rejects).
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.polygram-fb-test-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Phase 3: fallback config, classification, and Retry-After', () => {
  test('defaults to enabled=true and bidirectional direction when config.codex is present', () => {
    const cfg = resolveFallbackConfig({ codex: { home: '/codex' } });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.direction, 'both');
    assert.equal(cfg.probeIntervalMs, 180_000);
    assert.equal(cfg.maxProbeIntervalMs, 900_000);

    const noCodex = resolveFallbackConfig({});
    assert.equal(noCodex.enabled, false);
  });

  test('classifies hard exhaustion, transient outages, and never-fallback errors accurately', () => {
    assert.deepEqual(
      classifyFallbackTrigger('claude', Object.assign(new Error('429'), { code: 'CLAUDE_API_ERROR', apiError: 'rate_limit' })),
      { trigger: true, severity: 'hard', reason: 'rate_limit' },
    );
    assert.deepEqual(
      classifyFallbackTrigger('claude', Object.assign(new Error('billing'), { code: 'CLAUDE_API_ERROR', apiError: 'billing_error' })),
      { trigger: true, severity: 'hard', reason: 'billing_error' },
    );
    assert.deepEqual(
      classifyFallbackTrigger('claude', Object.assign(new Error('disabled'), { code: 'AUTH_DISABLED' })),
      { trigger: true, severity: 'hard', reason: 'auth_disabled' },
    );
    assert.deepEqual(
      classifyFallbackTrigger('claude', Object.assign(new Error('overloaded'), { code: 'CLAUDE_API_ERROR', apiError: 'overloaded' })),
      { trigger: true, severity: 'transient', reason: 'overloaded' },
    );
    assert.equal(
      classifyFallbackTrigger('claude', Object.assign(new Error('bad req'), { code: 'CLAUDE_API_ERROR', apiError: 'invalid_request' })).trigger,
      false,
    );
    assert.equal(
      classifyFallbackTrigger('claude', new Error('prompt is too long')).trigger,
      false,
    );
    assert.equal(
      classifyFallbackTrigger('claude', Object.assign(new Error('stopped'), { code: 'INTERRUPTED' })).trigger,
      false,
    );
    assert.deepEqual(
      classifyFallbackTrigger('codex', Object.assign(new Error('quota'), { providerErrorCode: 'UsageLimitExceeded' })),
      { trigger: true, severity: 'hard', reason: 'rate_limit' },
    );
    assert.deepEqual(
      classifyFallbackTrigger('codex', Object.assign(new Error('rpc 429'), { code: 'CODEX_RPC_ERROR', rpcCode: 429 })),
      { trigger: true, severity: 'hard', reason: 'rate_limit' },
    );
    assert.equal(
      classifyFallbackTrigger('codex', Object.assign(new Error('durability'), { code: 'CODEX_DURABILITY_FAILED' })).trigger,
      false,
    );
  });

  test('parseRetryAfterMs handles valid seconds, HTTP-date, NaN, oversized, and negative values safely', () => {
    const nowMs = 1_800_000_000_000;
    assert.equal(parseRetryAfterMs('120', nowMs), 120_000);
    assert.equal(parseRetryAfterMs('0', nowMs), 0);
    assert.equal(parseRetryAfterMs('999999', nowMs), null);
    assert.equal(parseRetryAfterMs('not-a-date', nowMs), null);
    assert.equal(parseRetryAfterMs('x'.repeat(65), nowMs), null);
    const futureDate = new Date(nowMs + 45_000).toUTCString();
    assert.equal(parseRetryAfterMs(futureDate, nowMs), 45_000);
    const pastDate = new Date(nowMs - 10_000).toUTCString();
    assert.equal(parseRetryAfterMs(pastDate, nowMs), 0);
  });

  test('readValidatedClaudeProxyConfig enforces file permissions, symlinks, and loopback HTTP', (t) => {
    const dir = makeSecureTempDir(t);
    const goodFile = path.join(dir, 'claude-proxy.json');
    fs.writeFileSync(goodFile, JSON.stringify({
      enabled: true,
      base_url: 'http://127.0.0.1:8318',
      client_key: 'sk-test-valid-123',
    }), { mode: 0o640 });
    const good = readValidatedClaudeProxyConfig(goodFile);
    assert.equal(good.ok, true);
    assert.equal(good.baseUrl, 'http://127.0.0.1:8318');

    const symlinkFile = path.join(dir, 'link.json');
    fs.symlinkSync(goodFile, symlinkFile);
    assert.equal(readValidatedClaudeProxyConfig(symlinkFile).reason, 'symlink-rejected');

    const writableFile = path.join(dir, 'writable.json');
    fs.writeFileSync(writableFile, JSON.stringify({
      enabled: true, base_url: 'http://127.0.0.1:8318', client_key: 'sk-x',
    }), { mode: 0o666 });
    fs.chmodSync(writableFile, 0o666);
    assert.equal(readValidatedClaudeProxyConfig(writableFile).reason, 'permissions-rejected');

    const remoteFile = path.join(dir, 'remote.json');
    fs.writeFileSync(remoteFile, JSON.stringify({
      enabled: true, base_url: 'https://evil.example.com', client_key: 'sk-x',
    }), { mode: 0o600 });
    assert.equal(readValidatedClaudeProxyConfig(remoteFile).ok, false);
  });
});

describe('Phase 3: state machine, proxy probing, backoff, and eligibility', () => {
  test('proxy probe validates 200 JSON, rejects 3xx redirect, respects Retry-After, coalesces single-flight, and backs off on flap', async (t) => {
    const dir = makeSecureTempDir(t);
    const proxyFile = path.join(dir, 'claude-proxy.json');
    fs.writeFileSync(proxyFile, JSON.stringify({
      enabled: true, base_url: 'http://127.0.0.1:8318', client_key: 'sk-probe-secret',
    }), { mode: 0o640 });
    const { db, dbPath } = freshDb('fb-probe');
    t.after(() => cleanupDb(dbPath, db));

    let clock = 1_800_000_000_000;
    const events = [];
    const adminNotices = [];
    let bodyCancelled = 0;
    let fetchCalls = 0;
    let nextResponse = { status: 429, contentType: 'application/json', retryAfter: '300' };

    const fetchImpl = async (url, opts) => {
      fetchCalls += 1;
      assert.equal(url, 'http://127.0.0.1:8318/v1/messages');
      assert.equal(opts.redirect, 'manual');
      const r = nextResponse;
      return {
        status: r.status,
        headers: {
          get: (k) => {
            const lower = k.toLowerCase();
            if (lower === 'content-type') return r.contentType || '';
            if (lower === 'retry-after') return r.retryAfter ?? null;
            return null;
          },
        },
        body: { cancel: async () => { bodyCancelled += 1; } },
      };
    };

    const controller = createProviderFallbackController({
      config: {
        codex: { home: '/codex' },
        fallback: {
          claudeProxyConfigFile: proxyFile,
          probeIntervalMs: 180_000,
          maxProbeIntervalMs: 900_000,
          flapWindowMs: 600_000,
        },
      },
      db,
      logEvent: (kind, detail) => {
        const checked = enforceEventDetailSchema(detail);
        assert.equal(checked.droppedCount, 0, `unexpected dropped telemetry field in ${kind}: ${JSON.stringify(detail)}`);
        events.push({ kind, detail: checked.detail });
      },
      notifyAdmin: (text) => adminNotices.push(text),
      fetchImpl,
      now: () => clock,
    });

    // Hard failure trips immediately
    const res1 = controller.noteProviderFailure('claude', Object.assign(new Error('rate'), { code: 'CLAUDE_API_ERROR', apiError: 'rate_limit' }));
    assert.equal(res1.degraded, true);
    assert.equal(controller.resolveEffectiveProvider('claude').provider, 'codex');
    assert.equal(adminNotices.length, 1);

    // Concurrent probes coalesce single-flight
    const [p1, p2] = await Promise.all([
      controller.probeProvider('claude'),
      controller.probeProvider('claude'),
    ]);
    assert.equal(fetchCalls, 1);
    assert.equal(bodyCancelled, 1);
    assert.equal(p1.ok, false);
    assert.equal(p2.ok, false);
    assert.equal(p1.nextProbeAt, clock + 300_000);

    // 3xx redirect counts as failure
    nextResponse = { status: 302, contentType: 'application/json' };
    const p3 = await controller.probeProvider('claude');
    assert.equal(p3.ok, false);
    assert.equal(p3.reason, 'unexpected-redirect');

    // 200 non-JSON counts as failure
    nextResponse = { status: 200, contentType: 'text/html' };
    const p4 = await controller.probeProvider('claude');
    assert.equal(p4.ok, false);
    assert.equal(p4.reason, 'non-json-response');

    // 200 application/json recovers
    clock += 60_000;
    nextResponse = { status: 200, contentType: 'application/json; charset=utf-8' };
    const p5 = await controller.probeProvider('claude');
    assert.equal(p5.ok, true);
    assert.equal(controller.resolveEffectiveProvider('claude').provider, 'claude');
    assert.equal(adminNotices.length, 2);

    // Re-degrading within flapWindowMs doubles probeIntervalMs (180s -> 360s)
    clock += 60_000;
    controller.noteProviderFailure('claude', Object.assign(new Error('rate'), { code: 'CLAUDE_API_ERROR', apiError: 'rate_limit' }));
    assert.equal(controller.getStatus().providers.claude.probe_interval_ms, 360_000);

    // Both-degraded guard: stay on configured provider when Codex also degrades
    controller.noteProviderFailure('codex', Object.assign(new Error('quota'), { providerErrorCode: 'UsageLimitExceeded' }));
    const both = controller.resolveEffectiveProvider('claude');
    assert.equal(both.provider, 'claude');
    assert.equal(both.isFallback, false);
    assert.equal(both.reason, 'both-degraded');
    controller.stop();
  });

  test('half-open single-flight canary works when no proxy config is configured', (t) => {
    let clock = 1_800_000_000_000;
    const controller = createProviderFallbackController({
      config: { codex: { home: '/codex' }, fallback: { probeIntervalMs: 60_000 } },
      now: () => clock,
    });
    t.after(() => controller.stop());
    controller.noteProviderFailure('claude', Object.assign(new Error('429'), { code: 'CLAUDE_API_ERROR', apiError: 'rate_limit' }));
    assert.equal(controller.resolveEffectiveProvider('claude', { allowHalfOpenCanary: true }).provider, 'codex');

    clock += 60_000;
    const canary = controller.resolveEffectiveProvider('claude', { allowHalfOpenCanary: true });
    assert.equal(canary.provider, 'claude');
    assert.equal(canary.isHalfOpenCanary, true);

    // Concurrent turn while canary is in flight stays on Codex
    const concurrent = controller.resolveEffectiveProvider('claude', { allowHalfOpenCanary: true });
    assert.equal(concurrent.provider, 'codex');
    assert.equal(concurrent.isFallback, true);

    // Canary succeeds -> recovers to healthy
    controller.noteProviderSuccess('claude');
    assert.equal(controller.getStatus().providers.claude.state, 'healthy');
  });

  test('isFallbackEligible rejects approval-gated chats unless explicitly opted in', () => {
    const config = {
      codex: { home: '/codex' },
      bot: { approvals: { gatedTools: ['Bash(rm *)'] } },
      chats: {
        '1': { permissionMode: 'bypassPermissions', cwd: '/work' },
        '2': { permissionMode: 'default', cwd: '/work' },
        '3': { permissionMode: 'bypassPermissions' },
      },
    };
    assert.equal(isFallbackEligible(config, '1', null, { targetProvider: 'codex' }).reason, 'gated-tools-configured');
    const noGated = { codex: { home: '/codex' }, chats: config.chats };
    assert.equal(isFallbackEligible(noGated, '1', null, { targetProvider: 'codex' }).eligible, true);
    assert.equal(isFallbackEligible(noGated, '2', null, { targetProvider: 'codex' }).reason, 'approval-posture-incompatible');
    assert.equal(isFallbackEligible(noGated, '3', null, { targetProvider: 'codex' }).reason, 'codex-cwd-missing');
  });

  test('review regressions: disable_fallback clears active state, non-trigger error returns triggered=false, canary releases cleanly, and proxy file rejects unnormalized paths', (t) => {
    const dir = makeSecureTempDir(t);
    const proxyFile = path.join(dir, 'claude-proxy.json');
    fs.writeFileSync(proxyFile, JSON.stringify({
      enabled: true, base_url: 'http://127.0.0.1:8318', client_key: 'sk-valid-key',
    }), { mode: 0o640 });
    assert.equal(
      readValidatedClaudeProxyConfig(`${dir}/sub/../claude-proxy.json`).reason,
      'invalid-path',
    );

    let clock = 1_800_000_000_000;
    const controller = createProviderFallbackController({
      config: { codex: { home: '/codex' }, fallback: { probeIntervalMs: 60_000 } },
      now: () => clock,
    });
    t.after(() => controller.stop());

    // Trigger degradation, then confirm a non-trigger error returns triggered=false
    const tripped = controller.noteProviderFailure('claude', Object.assign(new Error('429'), { code: 'CLAUDE_API_ERROR', apiError: 'rate_limit' }));
    assert.equal(tripped.triggered, true);
    assert.equal(tripped.degraded, true);
    const nonTrigger = controller.noteProviderFailure('claude', Object.assign(new Error('bad req'), { code: 'CLAUDE_API_ERROR', apiError: 'invalid_request' }));
    assert.equal(nonTrigger.triggered, false);

    // Half-open canary can be released on setup failure without leaving canary stuck
    clock += 60_000;
    const canary = controller.resolveEffectiveProvider('claude', { allowHalfOpenCanary: true });
    assert.equal(canary.isHalfOpenCanary, true);
    controller.releaseHalfOpenCanary('claude');
    const secondCanary = controller.resolveEffectiveProvider('claude', { allowHalfOpenCanary: true });
    assert.equal(secondCanary.isHalfOpenCanary, true);
    controller.releaseHalfOpenCanary('claude');

    // disable_fallback ('off') makes fallbackActive false and routes back to configured provider
    controller.setManualOverride('off');
    assert.equal(controller.getStatus().fallbackActive, false);
    assert.equal(controller.resolveEffectiveProvider('claude').provider, 'claude');
    assert.equal(controller.resolveEffectiveProvider('claude').isFallback, false);
  });

  test('heartbeat includes fallbackActive and degradedProviders', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polygram-hb-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const controller = createProviderFallbackController({ config: { codex: { home: '/codex' } } });
    t.after(() => controller.stop());
    const hb = createHeartbeat({
      dataDir: dir,
      botName: 'testbot',
      authDisabledGate: createAuthDisabledGate(),
      fallbackController: controller,
    });
    assert.equal(hb.snapshot().fallbackActive, false);
    assert.deepEqual(hb.snapshot().degradedProviders, []);
    controller.noteProviderFailure('claude', Object.assign(new Error('429'), { code: 'CLAUDE_API_ERROR', apiError: 'rate_limit' }));
    assert.equal(hb.snapshot().fallbackActive, true);
    assert.deepEqual(hb.snapshot().degradedProviders, ['claude']);
  });

  test('/config card displays active fallback banner when runtimeView.isFallbackActive is true', () => {
    const format = createFormatConfigInfoText();
    const text = format({ model: 'opus', effort: 'high' }, 'all', '100', null, true, {
      runtime: 'claude',
      backend: 'cli',
      isFallbackActive: true,
      effectiveProvider: 'codex',
      configuredProvider: 'claude',
    });
    assert.match(text, /⚡ Active via fallback: Codex \(configured: Claude\)/);
  });
});

describe('Phase 3: DB migration 037, inbound fallback transition, /fallback gate, dispatcher replay, and external jobs', () => {
  test('migration 037 transitions inbound selection at most once and enforces Codex side-effect safety', (t) => {
    const { db, dbPath } = freshDb('fb-db');
    t.after(() => cleanupDb(dbPath, db));
    assert.equal(db.raw.pragma('user_version', { simple: true }), SCHEMA_VERSION);

    insertInbound(db, { chat_id: '100', msg_id: 10, bot_name: 'bot' });
    db.recordInboundRuntimeSelection({
      session_key: '100',
      bot_name: 'bot',
      telegram_chat_id: '100',
      telegram_message_id: '10',
      provider: 'claude',
      ts: 1000,
    });
    const transitioned = db.transitionInboundRuntimeSelectionForFallback({
      session_key: '100',
      bot_name: 'bot',
      telegram_chat_id: '100',
      telegram_message_id: '10',
      from_provider: 'claude',
      to_provider: 'codex',
      ts: 2000,
    });
    assert.equal(transitioned.selection.provider, 'codex');
    assert.equal(transitioned.selection.fallback_from_provider, 'claude');

    // Second transition is rejected (hard max 1)
    assert.throws(
      () => db.transitionInboundRuntimeSelectionForFallback({
        session_key: '100',
        bot_name: 'bot',
        telegram_chat_id: '100',
        telegram_message_id: '10',
        from_provider: 'codex',
        to_provider: 'claude',
        ts: 3000,
      }),
      (err) => err.code === 'INBOUND_RUNTIME_SELECTION_FALLBACK_CONFLICT',
    );
  });

  test('/fallback command is operator-only, fresh-only, and works even when allowConfigCommands=false', async (t) => {
    const replies = [];
    const controller = createProviderFallbackController({ config: { codex: { home: '/codex' } } });
    t.after(() => controller.stop());
    const config = {
      bot: { allowConfigCommands: false, adminChatId: '777' },
      codex: { home: '/codex' },
      chats: { '-100': { pm: 'cli' } },
    };
    const handleFallbackCommand = createFallbackCommandHandler({
      config,
      getController: () => controller,
      reply: async (msg, chatId, text) => replies.push({ chatId, text }),
    });
    const gate = createGateInbound({
      config,
      getBotUsername: () => 'bot',
      getMentionRe: () => null,
      isAbortRequest: () => false,
      handleAbortIfRequested: async () => false,
      handleFallbackCommand,
      shouldHandle: () => true,
      getSessionKey: (cid) => cid,
      dispatchHandleMessage: () => { throw new Error('must never reach LLM'); },
      bot: {},
      botName: 'bot',
    });

    // Non-operator blocked/refused at gate
    const nonOp = await gate({ chat: { id: -100 }, message_id: 1, text: '/fallback force codex', from: { id: 555 } }, { tier: 'fresh' });
    assert.equal(nonOp.action, 'handled');
    assert.match(replies[0].text, /Only the bot operator/);
    assert.equal(controller.getStatus().fallbackActive, false);

    // Edit/redelivery rejected even for operator
    const edited = await gate({ chat: { id: -100 }, message_id: 2, text: '/fallback force codex', from: { id: 777 } }, { tier: 'edit' });
    assert.equal(edited.action, 'blocked');
    assert.equal(edited.stage, 'fallback');

    // Fresh operator force codex + auto
    const forced = await gate({ chat: { id: -100 }, message_id: 3, text: '/fallback force codex', from: { id: 777 } }, { tier: 'fresh' });
    assert.equal(forced.action, 'handled');
    assert.equal(controller.resolveEffectiveProvider('claude').provider, 'codex');

    await gate({ chat: { id: -100 }, message_id: 4, text: '/fallback auto', from: { id: 777 } }, { tier: 'fresh' });
    assert.equal(controller.resolveEffectiveProvider('claude').provider, 'claude');
  });

  test('dispatcher auto-replays replaySafe Claude rate_limit onto Codex seamlessly, and skips replay when replaySafe=false', async (t) => {
    const { db, dbPath } = freshDb('fb-dispatch');
    t.after(() => cleanupDb(dbPath, db));
    insertInbound(db, { chat_id: '100', msg_id: 50, bot_name: 'bot' });
    insertInbound(db, { chat_id: '100', msg_id: 51, bot_name: 'bot' });
    db.recordInboundRuntimeSelection({
      session_key: '100', bot_name: 'bot', telegram_chat_id: '100', telegram_message_id: '50', provider: 'claude', ts: 1000,
    });
    db.recordInboundRuntimeSelection({
      session_key: '100', bot_name: 'bot', telegram_chat_id: '100', telegram_message_id: '51', provider: 'claude', ts: 1000,
    });

    const config = {
      bot: { adminChatId: '777' },
      codex: { home: '/codex' },
      chats: { '100': { pm: 'cli', cwd: '/work' } },
    };
    const controller = createProviderFallbackController({ config, db });
    t.after(() => controller.stop());
    t.after(() => controller.stop());
    const sentMessages = [];
    const attempts = [];
    let cleanedBubble = 0;

    const dispatcher = createDispatcher({
      config,
      db,
      dbWrite: (fn) => fn(),
      tg: async (_bot, method, params) => sentMessages.push({ method, params }),
      botName: 'bot',
      logEvent: () => {},
      handleMessage: async (_sk, _cid, msg) => {
        attempts.push({ id: msg.message_id, replayed: Boolean(msg._fallbackReplayed) });
        if (msg.message_id === 50 && !msg._fallbackReplayed) {
          const err = new Error('rate limit');
          err.code = 'CLAUDE_API_ERROR';
          err.apiError = 'rate_limit';
          err.replaySafe = true;
          err._attemptedProvider = 'claude';
          err._configuredProvider = 'claude';
          err._hasDeliveredReplies = false;
          err._cleanupComposingBubble = async () => { cleanedBubble += 1; };
          throw err;
        }
        if (msg.message_id === 51) {
          const err = new Error('rate limit mid-turn');
          err.code = 'CLAUDE_API_ERROR';
          err.apiError = 'rate_limit';
          err.replaySafe = false;
          err._attemptedProvider = 'claude';
          err._configuredProvider = 'claude';
          err._hasDeliveredReplies = false;
          throw err;
        }
      },
      sendToProcess: async () => ({}),
      classifyError: () => ({ kind: 'rateLimit', userMessage: 'Rate-limited by Anthropic', isTransient: true, autoRecover: null }),
      isAutoResumable: () => false,
      abortGrace: { isRecent: () => false },
      autoResumeTracker: { isInCooldown: () => false, markAttempt: () => {}, clear: () => {} },
      chunkMarkdownText: (s) => [s],
      deliverReplies: async () => {},
      fallbackController: controller,
      hasCodexController: () => true,
      getIsShuttingDown: () => false,
      logger: { error: () => {}, log: () => {} },
    });

    // Msg 50: replaySafe=true -> seamlessly replayed without sending Claude error copy
    await dispatcher.dispatchHandleMessage('100', '100', { message_id: 50, chat: { id: 100 } }, {});
    assert.deepEqual(attempts, [
      { id: 50, replayed: false },
      { id: 50, replayed: true },
    ]);
    assert.equal(cleanedBubble, 1);
    assert.equal(sentMessages.length, 0);
    assert.equal(
      db.raw.prepare("SELECT provider, fallback_from_provider FROM inbound_runtime_selections WHERE telegram_message_id = '50'").get().provider,
      'codex',
    );

    // Reset health so msg 51 tests replaySafe=false
    controller.setManualOverride('auto');
    controller.probeProvider = async () => ({ ok: true });
    // Force Claude healthy again cleanly for msg 51
    const controller2 = createProviderFallbackController({ config, db: null });
    t.after(() => controller2.stop());
    const sent2 = [];
    const dispatcher2 = createDispatcher({
      config, db, dbWrite: (fn) => fn(),
      tg: async (_bot, method, params) => sent2.push({ method, params }),
      botName: 'bot', logEvent: () => {},
      handleMessage: async () => {
        const err = new Error('rate limit mid-turn');
        err.code = 'CLAUDE_API_ERROR';
        err.apiError = 'rate_limit';
        err.replaySafe = false;
        err._attemptedProvider = 'claude';
        err._configuredProvider = 'claude';
        throw err;
      },
      sendToProcess: async () => ({}),
      classifyError: () => ({ kind: 'rateLimit', userMessage: 'Rate-limited by Anthropic' }),
      isAutoResumable: () => false,
      abortGrace: { isRecent: () => false },
      autoResumeTracker: { isInCooldown: () => false },
      chunkMarkdownText: (s) => [s],
      deliverReplies: async () => {},
      fallbackController: controller2,
      hasCodexController: () => true,
      getIsShuttingDown: () => false,
      logger: { error: () => {}, log: () => {} },
    });
    await dispatcher2.dispatchHandleMessage('100', '100', { message_id: 51, chat: { id: 100 } }, {});
    assert.equal(sent2.length, 1);
    assert.match(sent2[0].params.text, /didn't auto-replay it to avoid duplicate actions.*continue on Codex/);
  });

  test('external job hitting CLAUDE_API_ERROR (replaySafe=true) clears turnId, defers once, and switches warm idle CLI process to Codex', async (t) => {
    const { db, dbPath } = freshDb('fb-extjob');
    t.after(() => cleanupDb(dbPath, db));

    const config = {
      bot: {
        pm: 'cli',
        externalJobs: {
          enabled: true,
          routes: { r1: { chatId: '100' } },
        },
      },
      codex: { home: '/codex' },
      chats: { '100': { pm: 'cli', cwd: '/work' } },
    };
    const controller = createProviderFallbackController({ config, db });
    t.after(() => controller.stop());

    let currentProc = { backend: 'cli', closed: false, inFlight: false, probeBusyState: async () => ({ busy: false }) };
    const sends = [];

    const runtime = createExternalJobRuntime({
      config,
      pm: { get: () => currentProc },
      intentLock: { acquire: async () => () => {} },
      getSessionKey: (cid) => String(cid),
      resolveBackend: () => (controller.resolveEffectiveProvider('claude').provider === 'codex' ? 'codex' : 'cli'),
      isPaused: () => false,
      isShuttingDown: () => false,
      needsAuth: () => false,
      checkAuth: () => ({ state: 'ok' }),
      awaitSessionRecovery: async () => {},
      getOrSpawnForChat: async () => {
        const eff = controller.resolveEffectiveProvider('claude').provider;
        if (eff === 'codex' && currentProc.backend !== 'codex') {
          currentProc = {
            backend: 'codex',
            closed: false,
            inFlight: false,
            state: 'Idle',
            hasPendingDeliveryWork: () => false,
          };
        }
        return currentProc;
      },
      sendToProcess: async (_sk, _prompt, ctx, opts) => {
        opts.onDispatched?.();
        sends.push(opts.expectedProcess.backend);
        ctx.onTurnId?.(`turn-${sends.length}`);
        if (opts.expectedProcess.backend === 'cli') {
          const err = new Error('rate limit');
          err.code = 'CLAUDE_API_ERROR';
          err.apiError = 'rate_limit';
          err.replaySafe = true;
          throw err;
        }
        return { text: 'Completed on Codex', runtime: 'codex', backend: 'codex' };
      },
      onProviderFailure: ({ job, provider, error, replaySafe }) => {
        const fb = controller.noteProviderFailure(provider, error);
        return { shouldRetryOnFallback: fb.degraded && replaySafe === true && !job.fallbackReplayed };
      },
      onProviderSuccess: ({ provider }) => controller.noteProviderSuccess(provider),
      logger: { error: () => {}, warn: () => {} },
    });

    const delivered = [];
    const service = createExternalJobService({
      config,
      db,
      botName: 'bot',
      resolveTarget: () => ({ chatId: '100', threadId: null, sessionKey: '100' }),
      dispatch: (job, hooks) => runtime.dispatch(job, hooks),
      checkInactive: async () => true,
      deliverPart: async (_job, part) => { delivered.push(part.text); return { ok: true }; },
      logger: { error: () => {} },
    });
    service.start();
    t.after(() => service.stop());

    const sub = service.submit({ routeId: 'r1', requestId: 'req-1', task: 'Run report', payload: { x: 1 } });
    await service.tick();
    // Allow immediate retry tick scheduled by deferForFallback
    await new Promise((r) => setTimeout(r, 20));
    await service.tick();

    assert.deepEqual(sends, ['cli', 'codex']);
    assert.deepEqual(delivered, ['Completed on Codex']);
    const { job: finalJob } = service.get({ routeId: 'r1', requestId: 'req-1' });
    assert.equal(finalJob.state, 'succeeded');
    assert.equal(finalJob.fallbackReplayed, true);
  });
});
