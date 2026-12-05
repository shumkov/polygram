'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { classify: classifyError } = require('../error/classify');
const { resolveBoolOverride } = require('../config-override');
const { resolveAgyEnabled, resolveCodexEnabled } = require('../runtime-config');
const { isAutomationOperator } = require('../external-jobs/runtime');

const ALL_PROVIDERS = Object.freeze(['claude', 'codex', 'agy']);
const ALL_PROVIDERS_SET = new Set(ALL_PROVIDERS);
const AUTH_DEGRADE_REASONS = new Set(['authentication_failed', 'keyring_unavailable']);

const DEFAULT_PROBE_INTERVAL_MS = 180_000;
const DEFAULT_MAX_PROBE_INTERVAL_MS = 900_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_TRANSIENT_THRESHOLD = 2;
const DEFAULT_TRANSIENT_WINDOW_MS = 120_000;
const DEFAULT_FLAP_WINDOW_MS = 600_000;
const DEFAULT_CLAUDE_PROBE_MODEL = 'claude-haiku-4-5';
const DEFAULT_CODEX_PROBE_MODEL = 'gpt-5.6-luna';
const MAX_PROXY_CONFIG_BYTES = 4096;
const MAX_RETRY_AFTER_HEADER_BYTES = 64;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const CLIENT_KEY_SHAPE = /^[A-Za-z0-9._:/+=-]{1,512}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const NEVER_FALLBACK_CODES = new Set([
  'INTERRUPTED',
  'CODEX_DURABILITY_FAILED',
  'CODEX_PROTOCOL_ERROR',
  'CODEX_THREAD_UNAVAILABLE',
  'CODEX_DAEMON_GENERATION_BUSY',
  'CODEX_RUNTIME_ROOT_OVERLAP',
  'CODEX_AGENT_PROMPT_UNAVAILABLE',
  'CODEX_SCOPE_DISABLED',
  'CODEX_RUNTIME_SELECTION_INCOMPLETE',
  'CODEX_MODEL_UNAVAILABLE',
  'CODEX_EFFORT_UNAVAILABLE',
  'CODEX_RUNTIME_UNAVAILABLE',
  'CODEX_APPROVAL_POSTURE_INCOMPATIBLE',
  'AGY_NON_SUBSCRIPTION_AUTH',
  'AGY_SESSION_CAP_REACHED',
  'AGY_PROTOCOL_ERROR',
  'AGY_CONTEXT_OVERFLOW',
  'AGY_MODEL_UNAVAILABLE',
  'AGY_EFFORT_UNAVAILABLE',
  'AGY_SCOPE_DISABLED',
  'AGY_AGENT_PROMPT_UNAVAILABLE',
  'AGY_APPROVAL_POSTURE_INCOMPATIBLE',
  'AGY_RUNTIME_ROOT_OVERLAP',
  'AGY_BACKEND_NOT_CONFIGURED',
  'AGY_BINARY_NOT_FOUND',
  'AGY_BINARY_INVALID',
]);

const CLAUDE_HARD_API_ERRORS = new Set([
  'rate_limit',
  'billing_error',
  'authentication_failed',
  'account_on_hold',
  'cloud_credential_error',
]);

const CLAUDE_TRANSIENT_API_ERRORS = new Set([
  'server_error',
  'overloaded',
]);

const CODEX_HARD_PROVIDER_ERRORS = new Map([
  ['UsageLimitExceeded', 'rate_limit'],
  ['RateLimitExceeded', 'rate_limit'],
  ['rate_limit', 'rate_limit'],
  ['rate_limit_exceeded', 'rate_limit'],
  ['insufficient_quota', 'billing_error'],
  ['Unauthorized', 'authentication_failed'],
]);

const CODEX_TRANSIENT_PROVIDER_ERRORS = new Set([
  'InternalServerError',
  'HttpConnectionFailed',
  'ResponseStreamConnectionFailed',
]);

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function resolveFallbackConfig(config = {}) {
  const top = config?.fallback && typeof config.fallback === 'object' ? config.fallback : {};
  const bot = config?.bot?.fallback && typeof config.bot.fallback === 'object' ? config.bot.fallback : {};
  const merged = { ...top, ...bot };
  const hasCodex = Boolean(config?.codex && typeof config.codex === 'object');
  const hasAgy = Boolean(config?.agy && typeof config.agy === 'object');
  const enabled = merged.enabled === undefined ? (hasCodex || hasAgy) : merged.enabled === true;
  const direction = ['claude-to-codex', 'codex-to-claude', 'both'].includes(merged.direction)
    ? merged.direction
    : 'both';
  const rawOrder = Array.isArray(merged.order) ? merged.order : null;
  const parsedOrder = rawOrder
    ? [...new Set(rawOrder.filter((p) => ALL_PROVIDERS_SET.has(p)))]
    : [];
  const hasExplicitOrder = parsedOrder.length > 0;
  const order = hasExplicitOrder
    ? Object.freeze(parsedOrder)
    : direction === 'claude-to-codex'
      ? Object.freeze(['claude', 'codex'])
      : direction === 'codex-to-claude'
        ? Object.freeze(['codex', 'claude'])
        : ALL_PROVIDERS;
  const probeIntervalMs = positiveInt(merged.probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
  const maxProbeIntervalMs = Math.max(
    probeIntervalMs,
    positiveInt(merged.maxProbeIntervalMs, DEFAULT_MAX_PROBE_INTERVAL_MS),
  );
  return Object.freeze({
    enabled,
    direction,
    order,
    hasExplicitOrder,
    claudeProxyConfigFile: typeof merged.claudeProxyConfigFile === 'string' && merged.claudeProxyConfigFile.trim()
      ? merged.claudeProxyConfigFile.trim()
      : null,
    claudeProbeModel: typeof merged.claudeProbeModel === 'string' && merged.claudeProbeModel.trim()
      ? merged.claudeProbeModel.trim()
      : DEFAULT_CLAUDE_PROBE_MODEL,
    codexProbeModel: typeof merged.codexProbeModel === 'string' && merged.codexProbeModel.trim()
      ? merged.codexProbeModel.trim()
      : DEFAULT_CODEX_PROBE_MODEL,
    probeIntervalMs,
    maxProbeIntervalMs,
    probeTimeoutMs: positiveInt(merged.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS),
    transientFailureThreshold: positiveInt(
      merged.transientFailureThreshold,
      DEFAULT_TRANSIENT_THRESHOLD,
    ),
    transientFailureWindowMs: positiveInt(
      merged.transientFailureWindowMs,
      DEFAULT_TRANSIENT_WINDOW_MS,
    ),
    flapWindowMs: positiveInt(merged.flapWindowMs, DEFAULT_FLAP_WINDOW_MS),
    fallbackOnAuthDisabled: merged.fallbackOnAuthDisabled !== false,
    allowApprovalBypassOnFallback: merged.allowApprovalBypassOnFallback === true,
  });
}

function otherProvider(provider) {
  return provider === 'claude' ? 'codex' : 'claude';
}

function providerLabel(provider) {
  if (provider === 'codex') return 'Codex';
  if (provider === 'agy') return 'AGY';
  return 'Claude';
}

function directionAllows(direction, fromProvider, hasExplicitOrder = false) {
  if (hasExplicitOrder || direction === 'both') return true;
  if (direction === 'claude-to-codex') return fromProvider === 'claude';
  if (direction === 'codex-to-claude') return fromProvider === 'codex';
  return false;
}

function humanizeReason(reason) {
  switch (reason) {
    case 'rate_limit': return 'rate limit';
    case 'billing_error': return 'billing or quota limit';
    case 'authentication_failed': return 'authentication error';
    case 'keyring_unavailable': return 'keyring unavailable';
    case 'account_on_hold': return 'account hold';
    case 'cloud_credential_error': return 'credential error';
    case 'auth_disabled': return 'access disabled';
    case 'server_error': return 'service outage';
    case 'overloaded': return 'service overloaded';
    case 'manual_override': return 'manual operator override';
    default: return 'provider error';
  }
}

function classifyFallbackTrigger(provider, err, { fallbackOnAuthDisabled = true } = {}) {
  if (!err || !ALL_PROVIDERS_SET.has(provider)) {
    return { trigger: false, severity: null, reason: null };
  }
  const code = typeof err === 'object' ? err.code : null;
  if (code && NEVER_FALLBACK_CODES.has(code)) {
    return { trigger: false, severity: null, reason: null };
  }

  if (provider === 'agy') {
    if (code === 'AGY_AUTH_REQUIRED') {
      return { trigger: true, severity: 'hard', reason: 'authentication_failed' };
    }
    if (code === 'AGY_KEYRING_UNAVAILABLE') {
      return { trigger: true, severity: 'hard', reason: 'keyring_unavailable' };
    }
    if (code === 'AGY_QUOTA_EXHAUSTED') {
      return { trigger: true, severity: 'hard', reason: 'rate_limit' };
    }
    if (code === 'AGY_PROVIDER_TRANSIENT') {
      return { trigger: true, severity: 'transient', reason: 'server_error' };
    }
    const providerErrorCode = typeof err === 'object' ? (err.providerErrorCode || null) : null;
    const msg = String(err?.message || err || '');
    if (providerErrorCode === 'KEYRING_UNAVAILABLE') {
      return { trigger: true, severity: 'hard', reason: 'keyring_unavailable' };
    }
    if (providerErrorCode === 'AUTH_REQUIRED' || err?.rpcCode === -32000 || /authentication required|unauthenticated/i.test(msg)) {
      return { trigger: true, severity: 'hard', reason: 'authentication_failed' };
    }
    if (
      providerErrorCode === 'RESOURCE_EXHAUSTED'
      || /resource_exhausted|\b429\b|quota[_ ]?exceeded|rate[_ ]?limit|usage[_ ]?limit|credits? exhausted/i.test(msg)
    ) {
      return { trigger: true, severity: 'hard', reason: 'rate_limit' };
    }
    if (
      providerErrorCode === 'UNAVAILABLE'
      || /\b5(00|02|03|04|29)\b|unavailable|overloaded|internal error|server error/i.test(msg)
    ) {
      return { trigger: true, severity: 'transient', reason: 'server_error' };
    }
    return { trigger: false, severity: null, reason: null };
  }

  if (provider === 'claude') {
    if (code === 'AUTH_DISABLED') {
      return fallbackOnAuthDisabled
        ? { trigger: true, severity: 'hard', reason: 'auth_disabled' }
        : { trigger: false, severity: null, reason: null };
    }
    const apiError = typeof err === 'object' && typeof err.apiError === 'string'
      ? err.apiError
      : null;
    if (code === 'CLAUDE_API_ERROR') {
      if (apiError && CLAUDE_HARD_API_ERRORS.has(apiError)) {
        return { trigger: true, severity: 'hard', reason: apiError };
      }
      if (apiError && CLAUDE_TRANSIENT_API_ERRORS.has(apiError)) {
        return { trigger: true, severity: 'transient', reason: apiError };
      }
      return { trigger: false, severity: null, reason: null };
    }
    const cls = classifyError(err);
    if (cls.kind === 'rateLimit') {
      return { trigger: true, severity: 'hard', reason: 'rate_limit' };
    }
    if (cls.kind === 'billing') {
      return { trigger: true, severity: 'hard', reason: 'billing_error' };
    }
    if (cls.kind === 'authExpired') {
      return { trigger: true, severity: 'hard', reason: 'authentication_failed' };
    }
    if (cls.kind === 'transient5xx') {
      return { trigger: true, severity: 'transient', reason: 'server_error' };
    }
    return { trigger: false, severity: null, reason: null };
  }

  if (code === 'CODEX_AUTH_UNAVAILABLE') {
    return { trigger: true, severity: 'hard', reason: 'authentication_failed' };
  }
  if (code === 'CODEX_RATE_LIMITED' || code === 'CODEX_RATE_LIMIT_EXCEEDED') {
    return { trigger: true, severity: 'hard', reason: 'rate_limit' };
  }
  const providerErrorCode = typeof err === 'object'
    ? (err.providerErrorCode || err.codexErrorInfo || null)
    : null;
  if (typeof providerErrorCode === 'string') {
    if (CODEX_HARD_PROVIDER_ERRORS.has(providerErrorCode)) {
      return {
        trigger: true,
        severity: 'hard',
        reason: CODEX_HARD_PROVIDER_ERRORS.get(providerErrorCode),
      };
    }
    if (CODEX_TRANSIENT_PROVIDER_ERRORS.has(providerErrorCode)) {
      return { trigger: true, severity: 'transient', reason: 'server_error' };
    }
  }
  if (code === 'CODEX_RPC_ERROR') {
    const rpcCode = Number(err.rpcCode);
    if (rpcCode === 429) {
      return { trigger: true, severity: 'hard', reason: 'rate_limit' };
    }
    if (Number.isInteger(rpcCode) && rpcCode >= 500 && rpcCode < 600) {
      return { trigger: true, severity: 'transient', reason: 'server_error' };
    }
  }
  return { trigger: false, severity: null, reason: null };
}

function parseRetryAfterMs(rawHeader, nowMs = Date.now()) {
  if (typeof rawHeader !== 'string') return null;
  const trimmed = rawHeader.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_RETRY_AFTER_HEADER_BYTES) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_RETRY_AFTER_SECONDS) {
      return null;
    }
    return seconds * 1000;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.min(MAX_RETRY_AFTER_SECONDS * 1000, parsed - nowMs));
}

function isOwnedOrRoot(uid) {
  if (uid === 0) return true;
  if (typeof process.getuid === 'function' && uid === process.getuid()) return true;
  return false;
}

function validateParentChain(filePath) {
  const dirPath = path.dirname(filePath);
  const parts = [];
  let cursor = dirPath;
  while (true) {
    parts.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const segment of parts) {
    let lst;
    try {
      lst = fs.lstatSync(segment);
    } catch {
      return { ok: false, reason: 'parent-stat-failed' };
    }
    if (lst.isSymbolicLink()) {
      // Allow only root-owned OS compatibility symlinks (e.g. macOS /etc -> private/etc).
      if (lst.uid !== 0) {
        return { ok: false, reason: 'parent-symlink-rejected' };
      }
      let resolved;
      try {
        resolved = fs.statSync(segment);
      } catch {
        return { ok: false, reason: 'parent-stat-failed' };
      }
      if (!resolved.isDirectory() || !isOwnedOrRoot(resolved.uid) || (resolved.mode & 0o022) !== 0) {
        return { ok: false, reason: 'parent-permissions-rejected' };
      }
      continue;
    }
    if (!lst.isDirectory()) {
      return { ok: false, reason: 'parent-not-directory' };
    }
    if (!isOwnedOrRoot(lst.uid)) {
      return { ok: false, reason: 'parent-owner-rejected' };
    }
    if ((lst.mode & 0o022) !== 0) {
      return { ok: false, reason: 'parent-writable-rejected' };
    }
  }
  return { ok: true };
}

function readPrivateTextFile(filePath, { allowGroupWorldRead = true } = {}) {
  if (
    typeof filePath !== 'string'
    || !path.isAbsolute(filePath)
    || filePath.includes('\0')
    || path.normalize(filePath) !== filePath
  ) {
    return { ok: false, reason: 'invalid-path' };
  }
  const parentCheck = validateParentChain(filePath);
  if (!parentCheck.ok) return parentCheck;

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    return { ok: false, reason: err?.code === 'ELOOP' ? 'symlink-rejected' : 'file-open-failed' };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (stat.nlink !== 1) return { ok: false, reason: 'hardlink-rejected' };
    if (!isOwnedOrRoot(stat.uid)) return { ok: false, reason: 'owner-rejected' };
    const forbiddenMask = allowGroupWorldRead ? 0o022 : 0o077;
    if ((stat.mode & forbiddenMask) !== 0) {
      return { ok: false, reason: 'permissions-rejected' };
    }
    if (stat.size <= 0 || stat.size > MAX_PROXY_CONFIG_BYTES) {
      return { ok: false, reason: 'size-rejected' };
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, content: buf.subarray(0, offset).toString('utf8') };
  } catch {
    return { ok: false, reason: 'file-read-failed' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function validateLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'invalid-base-url' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'invalid-base-url' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: 'non-http-base-url' };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    return { ok: false, reason: 'non-loopback-base-url' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, reason: 'invalid-base-url' };
  }
  return { ok: true, baseUrl: parsed.toString().replace(/\/+$/, '') };
}

function readValidatedClaudeProxyConfig(filePath) {
  const file = readPrivateTextFile(filePath, { allowGroupWorldRead: true });
  if (!file.ok) return file;
  let parsed;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid-json' };
  }
  if (parsed.enabled === false) {
    return { ok: false, reason: 'proxy-disabled' };
  }
  const urlCheck = validateLoopbackHttpUrl(parsed.base_url);
  if (!urlCheck.ok) return urlCheck;
  const clientKey = typeof parsed.client_key === 'string' ? parsed.client_key.trim() : '';
  if (!clientKey || !CLIENT_KEY_SHAPE.test(clientKey)) {
    return { ok: false, reason: 'invalid-client-key' };
  }
  return { ok: true, baseUrl: urlCheck.baseUrl, clientKey };
}

function readValidatedCodexProxyConfig(codexConfig) {
  const proxy = codexConfig?.proxy;
  if (!proxy || typeof proxy !== 'object') {
    return { ok: false, reason: 'proxy-not-configured' };
  }
  const urlCheck = validateLoopbackHttpUrl(proxy.baseUrl);
  if (!urlCheck.ok) return urlCheck;
  const file = readPrivateTextFile(proxy.clientKeyFile, { allowGroupWorldRead: false });
  if (!file.ok) return file;
  const clientKey = file.content.trim();
  if (!clientKey || !CLIENT_KEY_SHAPE.test(clientKey)) {
    return { ok: false, reason: 'invalid-client-key' };
  }
  return { ok: true, baseUrl: urlCheck.baseUrl, clientKey };
}

function resolveEffectivePermissionMode(config, chatId, threadId, agentPermissionMode = null) {
  const chat = config?.chats?.[String(chatId)] ?? null;
  const rawTopic = chat?.isolateTopics === true && threadId != null
    ? chat?.topics?.[String(threadId)]
    : null;
  const topic = rawTopic && typeof rawTopic === 'object' ? rawTopic : null;
  return (
    topic?.permissionMode
    ?? chat?.permissionMode
    ?? agentPermissionMode
    ?? config?.defaults?.permissionMode
    ?? 'bypassPermissions'
  );
}

function isFallbackEligible(config, chatId, threadId = null, {
  targetProvider = 'codex',
  hasCodexController = true,
  isAgyAvailable = true,
  agentPermissionMode = null,
} = {}) {
  const fb = resolveFallbackConfig(config);
  if (!fb.enabled) {
    return { eligible: false, reason: 'fallback-disabled' };
  }
  if (!resolveBoolOverride(config, 'fallbackEnabled', chatId, threadId, true)) {
    return { eligible: false, reason: 'scope-fallback-disabled' };
  }
  if (targetProvider === 'codex') {
    if (!hasCodexController) {
      return { eligible: false, reason: 'codex-controller-unavailable' };
    }
    if (!fb.allowApprovalBypassOnFallback) {
      const gatedTools = config?.bot?.approvals?.gatedTools;
      if (Array.isArray(gatedTools) && gatedTools.length > 0) {
        return { eligible: false, reason: 'gated-tools-configured' };
      }
      const permissionMode = resolveEffectivePermissionMode(
        config,
        chatId,
        threadId,
        agentPermissionMode,
      );
      if (permissionMode !== 'bypassPermissions') {
        return { eligible: false, reason: 'approval-posture-incompatible' };
      }
    }
    if (!resolveCodexEnabled(config, chatId, threadId)) {
      return { eligible: false, reason: 'codex-disabled' };
    }
    const chat = config?.chats?.[String(chatId)] ?? null;
    const rawTopic = chat?.isolateTopics === true && threadId != null
      ? chat?.topics?.[String(threadId)]
      : null;
    const topic = rawTopic && typeof rawTopic === 'object' ? rawTopic : null;
    const cwd = topic?.cwd || chat?.cwd || config?.bot?.cwd || config?.defaults?.cwd || null;
    if (chat && !cwd) {
      return { eligible: false, reason: 'codex-cwd-missing' };
    }
  } else if (targetProvider === 'agy') {
    if (!isAgyAvailable) {
      return { eligible: false, reason: 'agy-unavailable' };
    }
    // AGY never honors allowApprovalBypassOnFallback: strictly fail closed on gatedTools or non-bypass.
    const gatedTools = config?.bot?.approvals?.gatedTools;
    if (Array.isArray(gatedTools) && gatedTools.length > 0) {
      return { eligible: false, reason: 'gated-tools-configured' };
    }
    const permissionMode = resolveEffectivePermissionMode(
      config,
      chatId,
      threadId,
      agentPermissionMode,
    );
    if (permissionMode !== 'bypassPermissions') {
      return { eligible: false, reason: 'approval-posture-incompatible' };
    }
    if (!resolveAgyEnabled(config, chatId, threadId)) {
      return { eligible: false, reason: 'agy-disabled' };
    }
    const chat = config?.chats?.[String(chatId)] ?? null;
    const rawTopic = chat?.isolateTopics === true && threadId != null
      ? chat?.topics?.[String(threadId)]
      : null;
    const topic = rawTopic && typeof rawTopic === 'object' ? rawTopic : null;
    const cwd = topic?.cwd || chat?.cwd || config?.bot?.cwd || config?.defaults?.cwd || null;
    if (chat && !cwd) {
      return { eligible: false, reason: 'agy-cwd-missing' };
    }
  }
  return { eligible: true, reason: null };
}

function formatFallbackSwitchNotice({ fromProvider, toProvider, reason, model = null }) {
  const targetDetail = model ? `${providerLabel(toProvider)} (${model})` : providerLabel(toProvider);
  return `⚡ ${providerLabel(fromProvider)} is temporarily unavailable (${humanizeReason(reason)}) — switched this chat to ${targetDetail}.`;
}

function formatFallbackRecoveredNotice({ fromProvider, toProvider }) {
  return `✅ ${providerLabel(toProvider)} is back — switched this chat back from ${providerLabel(fromProvider)} to ${providerLabel(toProvider)}.`;
}

function formatFallbackSkippedReplayNotice({ fromProvider, toProvider, reason }) {
  return `⚠️ ${providerLabel(fromProvider)} hit ${humanizeReason(reason)} after starting work on this message, so I didn't auto-replay it to avoid duplicate actions. Your next message will automatically continue on ${providerLabel(toProvider)}.`;
}

function defaultHealthRow(provider, probeIntervalMs, nowMs) {
  return {
    provider,
    state: 'healthy',
    reason: null,
    degraded_at: null,
    recovered_at: null,
    next_probe_at: null,
    probe_interval_ms: probeIntervalMs,
    manual_override: null,
    updated_ts: nowMs,
  };
}

function createProviderFallbackController({
  config = {},
  db = null,
  logEvent = () => {},
  notifyAdmin = () => {},
  fetchImpl = globalThis.fetch,
  agyProbeAuth = null,
  isAgyAvailableFn = null,
  now = Date.now,
  logger = console,
} = {}) {
  const settings = resolveFallbackConfig(config);
  const health = new Map();
  const transientTimestamps = new Map(ALL_PROVIDERS.map((p) => [p, []]));
  const inFlightProbes = new Map();
  const halfOpenInFlight = new Set();
  const timers = new Map();
  let started = false;

  for (const provider of ALL_PROVIDERS) {
    const persisted = db?.getProviderHealth?.(provider) ?? null;
    if (persisted) {
      health.set(provider, {
        ...defaultHealthRow(provider, settings.probeIntervalMs, now()),
        ...persisted,
        probe_interval_ms: positiveInt(persisted.probe_interval_ms, settings.probeIntervalMs),
      });
    } else {
      health.set(provider, defaultHealthRow(provider, settings.probeIntervalMs, now()));
    }
  }

  // Normalize global disable_fallback across all 3 rows if any row had it persisted.
  if (ALL_PROVIDERS.some((p) => health.get(p).manual_override === 'disable_fallback')) {
    for (const p of ALL_PROVIDERS) {
      if (health.get(p).manual_override !== 'disable_fallback') {
        health.get(p).manual_override = 'disable_fallback';
      }
    }
  }

  function persist(provider) {
    const row = health.get(provider);
    if (!row || typeof db?.upsertProviderHealth !== 'function') return;
    try {
      db.upsertProviderHealth(row);
    } catch (err) {
      logger.error?.(`[fallback] failed to persist provider_health for ${provider}: ${err?.message || err}`);
    }
  }

  function persistAll() {
    const rows = ALL_PROVIDERS.map((p) => health.get(p));
    if (typeof db?.upsertProviderHealthBatch === 'function') {
      try {
        db.upsertProviderHealthBatch(rows);
        return;
      } catch (err) {
        logger.error?.(`[fallback] failed to persist provider_health batch: ${err?.message || err}`);
        return;
      }
    }
    for (const p of ALL_PROVIDERS) persist(p);
  }

  function clearProbeTimer(provider) {
    const existing = timers.get(provider);
    if (existing) {
      clearTimeout(existing);
      timers.delete(provider);
    }
  }

  function hasProxyProbeConfig(provider) {
    if (provider === 'claude') return Boolean(settings.claudeProxyConfigFile);
    if (provider === 'codex') {
      return Boolean(config?.codex?.proxy?.baseUrl && config?.codex?.proxy?.clientKeyFile);
    }
    return false;
  }

  function canBackgroundProbe(provider, row = health.get(provider)) {
    if (provider === 'claude' || provider === 'codex') {
      return hasProxyProbeConfig(provider);
    }
    if (provider === 'agy') {
      return Boolean(
        typeof agyProbeAuth === 'function'
        && row
        && AUTH_DEGRADE_REASONS.has(row.reason),
      );
    }
    return false;
  }

  function isProviderConfigured(provider) {
    if (provider === 'claude') return true;
    if (provider === 'codex') return Boolean(config?.codex && typeof config.codex === 'object');
    if (provider === 'agy') return Boolean(config?.agy && typeof config.agy === 'object');
    return false;
  }

  function checkAgyAvailable(overrideVal) {
    if (overrideVal !== undefined) return Boolean(overrideVal);
    if (typeof isAgyAvailableFn === 'function') return Boolean(isAgyAvailableFn());
    return isProviderConfigured('agy');
  }

  function getForcedTarget() {
    for (const p of ALL_PROVIDERS) {
      if (health.get(p)?.manual_override === 'force_target') return p;
    }
    return null;
  }

  function isManuallyDisabled() {
    return ALL_PROVIDERS.some((p) => health.get(p)?.manual_override === 'disable_fallback');
  }

  function scheduleProbe(provider) {
    clearProbeTimer(provider);
    if (!started || !settings.enabled) return;
    const row = health.get(provider);
    if (
      !row
      || row.state !== 'degraded'
      || isManuallyDisabled()
      || getForcedTarget() !== null
    ) {
      return;
    }
    if (!canBackgroundProbe(provider, row)) {
      return;
    }
    const delayMs = Math.max(100, (row.next_probe_at ?? (now() + row.probe_interval_ms)) - now());
    const timer = setTimeout(() => {
      timers.delete(provider);
      void probeProvider(provider).catch((err) => {
        logger.error?.(`[fallback] probe timer for ${provider} failed: ${err?.message || err}`);
      });
    }, delayMs);
    timer.unref?.();
    timers.set(provider, timer);
  }

  function computeNextIntervalOnDegrade(row, currentNow, { wasCanary = false } = {}) {
    const base = settings.probeIntervalMs;
    const current = positiveInt(row.probe_interval_ms, base);
    if (wasCanary) {
      return Math.min(settings.maxProbeIntervalMs, current * 2);
    }
    if (
      Number.isSafeInteger(row.recovered_at)
      && currentNow - row.recovered_at < settings.flapWindowMs
    ) {
      return Math.min(settings.maxProbeIntervalMs, current * 2);
    }
    return base;
  }

  function pickFallbackCandidate({
    configuredProvider,
    excludeProviders = [],
    chatId = null,
    threadId = null,
    hasCodexController = true,
    isAgyAvailable,
    allowedProviders = null,
  } = {}) {
    const excluded = new Set([configuredProvider, ...excludeProviders]);
    const allowedSet = Array.isArray(allowedProviders) ? new Set(allowedProviders) : null;
    const agyAvail = checkAgyAvailable(isAgyAvailable);
    for (const candidate of settings.order) {
      if (excluded.has(candidate)) continue;
      if (allowedSet && !allowedSet.has(candidate)) continue;
      if (!isProviderConfigured(candidate)) continue;
      const row = health.get(candidate);
      if (!row || row.state !== 'healthy') continue;
      if (chatId != null) {
        const elig = isFallbackEligible(config, chatId, threadId, {
          targetProvider: candidate,
          hasCodexController,
          isAgyAvailable: agyAvail,
        });
        if (!elig.eligible) continue;
      } else if (candidate === 'agy' && !agyAvail) {
        continue;
      }
      return candidate;
    }
    return null;
  }

  function markDegraded(provider, reason, { trigger = 'error', failures = 1, retryAfterMs = null } = {}) {
    const currentNow = now();
    const row = health.get(provider);
    const wasDegraded = row.state === 'degraded';
    const wasCanary = halfOpenInFlight.delete(provider);
    const nextInterval = wasDegraded
      ? (wasCanary
        ? computeNextIntervalOnDegrade(row, currentNow, { wasCanary: true })
        : positiveInt(row.probe_interval_ms, settings.probeIntervalMs))
      : computeNextIntervalOnDegrade(row, currentNow);
    const boundedRetryAfter = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
      ? Math.min(settings.maxProbeIntervalMs, Math.min(retryAfterMs, MAX_RETRY_AFTER_SECONDS * 1000))
      : 0;
    const delayMs = Math.min(settings.maxProbeIntervalMs, Math.max(nextInterval, boundedRetryAfter));
    const nextProbeAt = currentNow + delayMs;

    row.state = 'degraded';
    row.reason = reason || 'provider_error';
    if (!wasDegraded) row.degraded_at = currentNow;
    row.probe_interval_ms = nextInterval;
    row.next_probe_at = nextProbeAt;
    row.updated_ts = currentNow;
    persist(provider);

    if (!wasDegraded) {
      logEvent('provider-fallback-activated', {
        provider,
        reason: row.reason,
        trigger,
        failures,
        probe_interval_ms: nextInterval,
        next_probe_at: nextProbeAt,
        manual_override: row.manual_override ?? undefined,
      });
      const nextTarget = pickFallbackCandidate({ configuredProvider: provider });
      const targetText = nextTarget
        ? `Active chats will lazily route to ${providerLabel(nextTarget)}.`
        : 'No healthy fallback provider is currently available.';
      try {
        notifyAdmin(
          `⚡ Provider fallback activated: ${providerLabel(provider)} degraded (${humanizeReason(row.reason)}). ${targetText}`,
        );
      } catch { /* Best-effort admin notice. */ }
    }
    scheduleProbe(provider);
    return { changed: !wasDegraded, row: { ...row } };
  }

  function markHealthy(provider, { via = 'probe' } = {}) {
    const currentNow = now();
    const row = health.get(provider);
    const wasDegraded = row.state === 'degraded';
    const degradedMs = wasDegraded && Number.isSafeInteger(row.degraded_at)
      ? Math.max(0, currentNow - row.degraded_at)
      : 0;
    row.state = 'healthy';
    row.reason = null;
    row.recovered_at = currentNow;
    row.next_probe_at = null;
    row.updated_ts = currentNow;
    transientTimestamps.set(provider, []);
    halfOpenInFlight.delete(provider);
    clearProbeTimer(provider);
    persist(provider);

    if (wasDegraded) {
      logEvent('provider-fallback-recovered', {
        provider,
        via,
        degraded_ms: degradedMs,
        manual_override: row.manual_override ?? undefined,
      });
      try {
        notifyAdmin(
          `✅ Provider recovered: ${providerLabel(provider)} is healthy again (${via}). Chats on fallback will lazily return on their next turn.`,
        );
      } catch { /* Best-effort admin notice. */ }
    }
    return { changed: wasDegraded, row: { ...row } };
  }

  function noteProviderFailure(provider, err) {
    if (!settings.enabled || !ALL_PROVIDERS_SET.has(provider)) {
      halfOpenInFlight.delete(provider);
      return { triggered: false, degraded: false, reason: null, severity: null };
    }
    const row = health.get(provider);
    if (isManuallyDisabled()) {
      halfOpenInFlight.delete(provider);
      return { triggered: false, degraded: false, reason: 'manual-disabled', severity: null };
    }
    const classified = classifyFallbackTrigger(provider, err, {
      fallbackOnAuthDisabled: settings.fallbackOnAuthDisabled,
    });
    if (!classified.trigger) {
      halfOpenInFlight.delete(provider);
      return { triggered: false, degraded: row.state === 'degraded', reason: null, severity: null };
    }

    const retryAfterMs = typeof err === 'object' && Number.isSafeInteger(err.retryAfterMs)
      ? err.retryAfterMs
      : null;

    const currentNow = now();
    if (classified.severity === 'hard') {
      markDegraded(provider, classified.reason, { trigger: 'hard', failures: 1, retryAfterMs });
      return { triggered: true, degraded: true, reason: classified.reason, severity: 'hard' };
    }

    const cutoff = currentNow - settings.transientFailureWindowMs;
    const recent = (transientTimestamps.get(provider) || []).filter((ts) => ts >= cutoff);
    recent.push(currentNow);
    transientTimestamps.set(provider, recent);

    if (
      row.state === 'degraded'
      || recent.length >= settings.transientFailureThreshold
      || halfOpenInFlight.has(provider)
    ) {
      markDegraded(provider, classified.reason, {
        trigger: 'transient',
        failures: recent.length,
        retryAfterMs,
      });
      return { triggered: true, degraded: true, reason: classified.reason, severity: 'transient' };
    }
    return {
      triggered: false,
      degraded: false,
      reason: classified.reason,
      severity: 'transient',
    };
  }

  function releaseHalfOpenCanary(provider) {
    if (ALL_PROVIDERS_SET.has(provider)) {
      halfOpenInFlight.delete(provider);
    }
  }

  function wouldReplayOnFailure(provider, err, {
    configuredProvider = provider,
    chatId = null,
    threadId = null,
    hasCodexController = true,
    isAgyAvailable,
    allowedProviders = null,
  } = {}) {
    if (!settings.enabled || !ALL_PROVIDERS_SET.has(provider)) return false;
    if (isManuallyDisabled()) return false;
    const forced = getForcedTarget();
    if (forced && forced === provider) return false;

    const row = health.get(provider);
    const classified = classifyFallbackTrigger(provider, err, {
      fallbackOnAuthDisabled: settings.fallbackOnAuthDisabled,
    });
    if (!classified.trigger) return false;
    const currentNow = now();
    if (classified.severity === 'transient' && row.state !== 'degraded' && !halfOpenInFlight.has(provider)) {
      const cutoff = currentNow - settings.transientFailureWindowMs;
      const recentCount = (transientTimestamps.get(provider) || []).filter((ts) => ts >= cutoff).length;
      if (recentCount + 1 < settings.transientFailureThreshold) return false;
    }
    if (forced && forced !== provider) {
      const allowedSet = Array.isArray(allowedProviders) && allowedProviders.length > 0
        ? new Set(allowedProviders)
        : null;
      const canUseForced = (
        isProviderConfigured(forced)
        && (!allowedSet || allowedSet.has(forced))
        && (
          forced === configuredProvider
          || chatId == null
          || isFallbackEligible(config, chatId, threadId, {
            targetProvider: forced,
            hasCodexController,
            isAgyAvailable: isAgyAvailable !== undefined ? isAgyAvailable : checkAgyAvailable(),
          }).eligible
        )
      );
      return canUseForced;
    }
    if (!directionAllows(settings.direction, configuredProvider, settings.hasExplicitOrder)) {
      return false;
    }
    // Match resolveEffectiveProvider when the configured primary recovered mid-turn.
    if (configuredProvider !== provider && health.get(configuredProvider)?.state === 'healthy') {
      const allowedSet = Array.isArray(allowedProviders) && allowedProviders.length > 0
        ? new Set(allowedProviders)
        : null;
      if (!allowedSet || allowedSet.has(configuredProvider)) {
        return true;
      }
    }
    const candidate = pickFallbackCandidate({
      configuredProvider,
      excludeProviders: [provider],
      chatId,
      threadId,
      hasCodexController,
      isAgyAvailable,
      allowedProviders,
    });
    return Boolean(candidate && candidate !== provider);
  }

  function noteProviderSuccess(provider) {
    if (!ALL_PROVIDERS_SET.has(provider)) return;
    const row = health.get(provider);
    const wasCanary = halfOpenInFlight.delete(provider);
    if (wasCanary && row.state === 'degraded' && getForcedTarget() === null) {
      markHealthy(provider, { via: 'half-open-canary' });
      return;
    }
    const currentNow = now();
    if (
      row.state === 'healthy'
      && Number.isSafeInteger(row.recovered_at)
      && currentNow - row.recovered_at >= settings.flapWindowMs
      && row.probe_interval_ms > settings.probeIntervalMs
    ) {
      row.probe_interval_ms = settings.probeIntervalMs;
      row.updated_ts = currentNow;
      persist(provider);
    }
  }

  function resolveEffectiveProvider(configuredProvider, {
    allowHalfOpenCanary = false,
    chatId = null,
    threadId = null,
    hasCodexController = true,
    isAgyAvailable,
    allowedProviders = null,
  } = {}) {
    if (!settings.enabled || !ALL_PROVIDERS_SET.has(configuredProvider)) {
      return {
        provider: configuredProvider,
        isFallback: false,
        isHalfOpenCanary: false,
        reason: null,
      };
    }
    if (isManuallyDisabled()) {
      return {
        provider: configuredProvider,
        isFallback: false,
        isHalfOpenCanary: false,
        reason: 'manual-disabled',
      };
    }

    const forced = getForcedTarget();
    if (forced) {
      if (forced === configuredProvider) {
        return {
          provider: configuredProvider,
          isFallback: false,
          isHalfOpenCanary: false,
          reason: null,
        };
      }
      const allowedSet = Array.isArray(allowedProviders) ? new Set(allowedProviders) : null;
      const agyAvail = checkAgyAvailable(isAgyAvailable);
      const canUseForced = (
        isProviderConfigured(forced)
        && (!allowedSet || allowedSet.has(forced))
        && (chatId == null
          ? (forced !== 'agy' || agyAvail)
          : isFallbackEligible(config, chatId, threadId, {
            targetProvider: forced,
            hasCodexController,
            isAgyAvailable: agyAvail,
          }).eligible)
      );
      if (canUseForced) {
        return {
          provider: forced,
          isFallback: true,
          isHalfOpenCanary: false,
          reason: 'manual_override',
        };
      }
      return {
        provider: configuredProvider,
        isFallback: false,
        isHalfOpenCanary: false,
        reason: 'target-unconfigured',
      };
    }

    const primary = health.get(configuredProvider);
    if (primary.state !== 'degraded') {
      return {
        provider: configuredProvider,
        isFallback: false,
        isHalfOpenCanary: false,
        reason: null,
      };
    }

    if (!directionAllows(settings.direction, configuredProvider, settings.hasExplicitOrder)) {
      return {
        provider: configuredProvider,
        isFallback: false,
        isHalfOpenCanary: false,
        reason: 'direction-disabled',
      };
    }

    if (
      allowHalfOpenCanary
      && !canBackgroundProbe(configuredProvider, primary)
      && !halfOpenInFlight.has(configuredProvider)
      && now() >= (primary.next_probe_at ?? 0)
    ) {
      halfOpenInFlight.add(configuredProvider);
      return {
        provider: configuredProvider,
        isFallback: false,
        isHalfOpenCanary: true,
        reason: primary.reason,
      };
    }

    const candidate = pickFallbackCandidate({
      configuredProvider,
      chatId,
      threadId,
      hasCodexController,
      isAgyAvailable,
      allowedProviders,
    });
    if (candidate) {
      return {
        provider: candidate,
        isFallback: true,
        isHalfOpenCanary: false,
        reason: primary.reason,
      };
    }

    return {
      provider: configuredProvider,
      isFallback: false,
      isHalfOpenCanary: false,
      reason: 'both-degraded',
    };
  }

  async function runSingleAgyProbe() {
    const row = health.get('agy');
    if (typeof agyProbeAuth !== 'function') {
      return { provider: 'agy', ok: false, httpStatus: null, reason: 'probe-not-configured' };
    }
    const res = await agyProbeAuth({ forceFresh: true });
    const doneNow = now();
    if (res?.ok) {
      const authReason = row.state === 'degraded' && AUTH_DEGRADE_REASONS.has(row.reason);
      logEvent('provider-fallback-probe', {
        provider: 'agy',
        ok: true,
        reason: authReason ? 'ok' : (row.state === 'degraded' ? 'auth-ok-quota-degraded' : 'ok'),
        probe_interval_ms: row.probe_interval_ms,
      });
      if (authReason && getForcedTarget() === null) {
        markHealthy('agy', { via: 'auth-probe' });
        return { provider: 'agy', ok: true, httpStatus: null, reason: 'ok', tierName: res.tierName ?? null };
      }
      if (row.state === 'degraded') {
        return {
          provider: 'agy',
          ok: true,
          httpStatus: null,
          reason: 'auth-ok-quota-degraded',
          quotaStillDegraded: true,
          tierName: res.tierName ?? null,
        };
      }
      return { provider: 'agy', ok: true, httpStatus: null, reason: 'ok', tierName: res.tierName ?? null };
    }

    const currentInterval = positiveInt(row.probe_interval_ms, settings.probeIntervalMs);
    const nextProbeAt = doneNow + currentInterval;
    const reason = res?.reason || 'preflight_failed';
    if (row.state === 'degraded') {
      row.next_probe_at = nextProbeAt;
      row.updated_ts = doneNow;
      persist('agy');
      scheduleProbe('agy');
    }
    logEvent('provider-fallback-probe', {
      provider: 'agy',
      ok: false,
      reason,
      probe_interval_ms: currentInterval,
      next_probe_at: row.state === 'degraded' ? nextProbeAt : undefined,
    });
    return {
      provider: 'agy',
      ok: false,
      httpStatus: null,
      reason,
      nextProbeAt: row.state === 'degraded' ? nextProbeAt : null,
    };
  }

  async function runSingleProbe(provider) {
    if (provider === 'agy') {
      return runSingleAgyProbe();
    }
    const row = health.get(provider);
    if (typeof fetchImpl !== 'function') {
      return { provider, ok: false, httpStatus: null, reason: 'fetch-unavailable' };
    }

    let endpointUrl;
    let headers;
    let body;
    if (provider === 'claude') {
      if (!settings.claudeProxyConfigFile) {
        return { provider, ok: false, httpStatus: null, reason: 'proxy-not-configured' };
      }
      const proxyCfg = readValidatedClaudeProxyConfig(settings.claudeProxyConfigFile);
      if (!proxyCfg.ok) {
        const nextInterval = positiveInt(row.probe_interval_ms, settings.probeIntervalMs);
        const nextProbeAt = row.state === 'degraded' ? now() + nextInterval : null;
        if (row.state === 'degraded') {
          row.next_probe_at = nextProbeAt;
          row.updated_ts = now();
          persist(provider);
          scheduleProbe(provider);
        }
        logEvent('provider-fallback-probe', {
          provider,
          ok: false,
          reason: proxyCfg.reason,
          probe_interval_ms: nextInterval,
          ...(nextProbeAt != null ? { next_probe_at: nextProbeAt } : {}),
        });
        return { provider, ok: false, httpStatus: null, reason: proxyCfg.reason, nextProbeAt };
      }
      endpointUrl = `${proxyCfg.baseUrl}/v1/messages`;
      headers = {
        authorization: `Bearer ${proxyCfg.clientKey}`,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      };
      body = JSON.stringify({
        model: settings.claudeProbeModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      });
    } else {
      const proxyCfg = readValidatedCodexProxyConfig(config?.codex);
      if (!proxyCfg.ok) {
        const nextInterval = positiveInt(row.probe_interval_ms, settings.probeIntervalMs);
        const nextProbeAt = row.state === 'degraded' ? now() + nextInterval : null;
        if (row.state === 'degraded') {
          row.next_probe_at = nextProbeAt;
          row.updated_ts = now();
          persist(provider);
          scheduleProbe(provider);
        }
        logEvent('provider-fallback-probe', {
          provider,
          ok: false,
          reason: proxyCfg.reason,
          probe_interval_ms: nextInterval,
          ...(nextProbeAt != null ? { next_probe_at: nextProbeAt } : {}),
        });
        return { provider, ok: false, httpStatus: null, reason: proxyCfg.reason, nextProbeAt };
      }
      endpointUrl = `${proxyCfg.baseUrl}/responses`;
      headers = {
        authorization: `Bearer ${proxyCfg.clientKey}`,
        'content-type': 'application/json',
      };
      body = JSON.stringify({
        model: settings.codexProbeModel,
        input: 'ping',
        max_output_tokens: 16,
      });
    }

    let res = null;
    let ok = false;
    let httpStatus = null;
    let reason = 'probe-failed';
    let retryAfterMs = null;

    try {
      res = await fetchImpl(endpointUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(settings.probeTimeoutMs),
        headers,
        body,
      });
      httpStatus = Number.isInteger(res?.status) ? res.status : null;
      const contentType = typeof res?.headers?.get === 'function'
        ? (res.headers.get('content-type') || '')
        : '';
      const rawRetryAfter = typeof res?.headers?.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      retryAfterMs = parseRetryAfterMs(rawRetryAfter, now());

      if (httpStatus === 200 && /^application\/json(?:\s*;|$)/i.test(contentType)) {
        ok = true;
        reason = 'ok';
      } else if (httpStatus >= 300 && httpStatus < 400) {
        reason = 'unexpected-redirect';
      } else if (httpStatus === 200) {
        reason = 'non-json-response';
      } else if (httpStatus === 429) {
        reason = 'rate_limit';
      } else if (httpStatus === 401 || httpStatus === 403) {
        reason = 'authentication_failed';
      } else if (httpStatus === 402) {
        reason = 'billing_error';
      } else if (httpStatus >= 500 && httpStatus < 600) {
        reason = 'server_error';
      } else {
        reason = 'unexpected-status';
      }
    } catch (err) {
      reason = err?.name === 'TimeoutError' || err?.code === 'ABORT_ERR'
        ? 'probe-timeout'
        : 'probe-network-error';
    } finally {
      if (res?.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
    }

    const doneNow = now();
    if (ok) {
      logEvent('provider-fallback-probe', {
        provider,
        ok: true,
        http_status: httpStatus ?? undefined,
        reason: 'ok',
        probe_interval_ms: row.probe_interval_ms,
      });
      if (row.state === 'degraded' && getForcedTarget() === null) {
        markHealthy(provider, { via: 'proxy-probe' });
      }
      return { provider, ok: true, httpStatus, reason: 'ok', retryAfterMs: null };
    }

    const currentInterval = positiveInt(row.probe_interval_ms, settings.probeIntervalMs);
    const delayMs = Math.min(
      settings.maxProbeIntervalMs,
      Math.max(currentInterval, Math.max(0, retryAfterMs ?? 0)),
    );
    const nextProbeAt = doneNow + delayMs;
    if (row.state === 'degraded') {
      row.next_probe_at = nextProbeAt;
      row.updated_ts = doneNow;
      persist(provider);
      scheduleProbe(provider);
    }

    logEvent('provider-fallback-probe', {
      provider,
      ok: false,
      http_status: httpStatus ?? undefined,
      reason,
      probe_interval_ms: currentInterval,
      retry_after_ms: retryAfterMs ?? undefined,
      next_probe_at: row.state === 'degraded' ? nextProbeAt : undefined,
    });
    return {
      provider,
      ok: false,
      httpStatus,
      reason,
      retryAfterMs,
      nextProbeAt: row.state === 'degraded' ? nextProbeAt : null,
    };
  }

  function probeProvider(provider) {
    if (!ALL_PROVIDERS_SET.has(provider)) {
      return Promise.resolve({ provider, ok: false, httpStatus: null, reason: 'invalid-provider' });
    }
    const existing = inFlightProbes.get(provider);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(() => runSingleProbe(provider))
      .finally(() => {
        if (inFlightProbes.get(provider) === promise) {
          inFlightProbes.delete(provider);
        }
      });
    inFlightProbes.set(provider, promise);
    return promise;
  }

  function setManualOverride(mode) {
    const currentNow = now();
    const forceMatch = /^force_(claude|codex|agy)$/.exec(String(mode || ''));
    if (forceMatch) {
      const target = forceMatch[1];
      if (!isProviderConfigured(target)) {
        const err = new Error(`Provider ${providerLabel(target)} is not configured on this bot.`);
        err.code = 'FALLBACK_TARGET_UNCONFIGURED';
        throw err;
      }
      halfOpenInFlight.clear();
      for (const p of ALL_PROVIDERS) {
        const row = health.get(p);
        row.manual_override = p === target ? 'force_target' : null;
        row.updated_ts = currentNow;
        clearProbeTimer(p);
      }
      persistAll();
      logEvent('provider-fallback-activated', {
        provider: target,
        reason: 'manual_override',
        trigger: 'manual',
        manual_override: 'force_target',
      });
      return getStatus();
    }
    if (mode === 'auto') {
      halfOpenInFlight.clear();
      for (const provider of ALL_PROVIDERS) {
        const row = health.get(provider);
        row.manual_override = null;
        row.updated_ts = currentNow;
      }
      persistAll();
      for (const provider of ALL_PROVIDERS) {
        if (health.get(provider).state === 'degraded') scheduleProbe(provider);
      }
      return getStatus();
    }
    if (mode === 'off') {
      halfOpenInFlight.clear();
      for (const provider of ALL_PROVIDERS) {
        const row = health.get(provider);
        row.manual_override = 'disable_fallback';
        row.updated_ts = currentNow;
        clearProbeTimer(provider);
      }
      persistAll();
      return getStatus();
    }
    throw new Error(`Unsupported manual fallback override mode: ${String(mode)}`);
  }

  function getStatus() {
    const providers = {};
    const degradedProviders = [];
    const configuredProviders = [];
    for (const p of ALL_PROVIDERS) {
      const copy = { ...health.get(p) };
      providers[p] = copy;
      if (isProviderConfigured(p)) configuredProviders.push(p);
      if (copy.state === 'degraded') degradedProviders.push(p);
    }
    const disabled = isManuallyDisabled();
    const forcedTarget = getForcedTarget();
    const activeDegraded = !disabled && degradedProviders.length > 0;
    const fallbackActive = settings.enabled && !disabled && (activeDegraded || forcedTarget !== null);
    return {
      enabled: settings.enabled,
      direction: settings.direction,
      order: settings.order,
      configuredProviders,
      forcedTarget,
      fallbackActive,
      degradedProviders,
      providers,
      activeFallbackSessions: db?.listSessionFallbackStates?.({ notifiedMode: 'fallback' })?.length ?? 0,
    };
  }

  function getHeartbeatSnapshot() {
    const status = getStatus();
    return {
      fallbackActive: status.fallbackActive,
      degradedProviders: status.degradedProviders,
    };
  }

  function start() {
    if (started) return;
    started = true;
    if (!settings.enabled || isManuallyDisabled() || getForcedTarget() !== null) return;
    for (const provider of ALL_PROVIDERS) {
      const row = health.get(provider);
      if (row.state === 'degraded' && canBackgroundProbe(provider, row)) {
        void probeProvider(provider).catch((err) => {
          logger.error?.(`[fallback] boot probe for ${provider} failed: ${err?.message || err}`);
        });
      }
    }
  }

  function stop() {
    started = false;
    for (const provider of ALL_PROVIDERS) {
      clearProbeTimer(provider);
    }
    halfOpenInFlight.clear();
  }

  return {
    settings,
    start,
    stop,
    noteProviderFailure,
    noteProviderSuccess,
    releaseHalfOpenCanary,
    wouldReplayOnFailure,
    resolveEffectiveProvider,
    probeProvider,
    setManualOverride,
    getStatus,
    getHeartbeatSnapshot,
    isFallbackEligible: (chatId, threadId, opts) => isFallbackEligible(config, chatId, threadId, {
      ...opts,
      isAgyAvailable: opts?.isAgyAvailable !== undefined ? opts.isAgyAvailable : checkAgyAvailable(),
    }),
  };
}

function formatFallbackStatusText(status) {
  const configured = Array.isArray(status.configuredProviders) && status.configuredProviders.length > 0
    ? status.configuredProviders
    : ALL_PROVIDERS.filter((p) => Boolean(status.providers?.[p]));
  const chainDesc = Array.isArray(status.order) && status.order.length > 0
    ? status.order.filter((p) => configured.includes(p)).map(providerLabel).join(' → ')
    : status.direction;
  const lines = [
    `Provider fallback: ${status.enabled ? 'enabled' : 'disabled'} (${chainDesc || status.direction})`,
  ];
  if (status.forcedTarget) {
    lines.push(`• Forced target: ${providerLabel(status.forcedTarget)}`);
  }
  for (const name of configured) {
    const p = status.providers?.[name];
    if (!p) continue;
    const parts = [p.state];
    if (p.reason) parts.push(`reason=${p.reason}`);
    if (p.manual_override) parts.push(`override=${p.manual_override}`);
    if (p.state === 'degraded' && Number.isSafeInteger(p.next_probe_at)) {
      const inSec = Math.max(0, Math.round((p.next_probe_at - Date.now()) / 1000));
      parts.push(`next_probe=${inSec}s`);
    }
    lines.push(`• ${providerLabel(name)}: ${parts.join(', ')}`);
  }
  lines.push(`• Active fallback sessions: ${status.activeFallbackSessions}`);
  return lines.join('\n');
}

function createFallbackCommandHandler({
  config,
  getController,
  reply,
  logEvent = () => {},
}) {
  return async function handleFallbackCommand({ msg, chatId, cleanText }) {
    if (!/^\/fallback(?:\s|$)/.test(cleanText)) return false;
    if (!isAutomationOperator(config, msg)) {
      logEvent('provider-fallback-ineligible', {
        chat_id: chatId,
        msg_id: msg?.message_id,
        user_id: msg?.from?.id ?? null,
        reason: 'operator-required',
      });
      await reply(msg, chatId, '⛔ Only the bot operator can manage provider fallback.');
      return true;
    }
    const controller = typeof getController === 'function' ? getController() : null;
    if (!controller) {
      await reply(msg, chatId, '⚠️ Provider fallback controller is not initialized.');
      return true;
    }
    const parts = cleanText.trim().split(/\s+/);
    const sub = (parts[1] || 'status').toLowerCase();
    const arg = (parts[2] || '').toLowerCase();

    if (sub === 'status') {
      await reply(msg, chatId, formatFallbackStatusText(controller.getStatus()));
      return true;
    }
    if (sub === 'force' && ALL_PROVIDERS_SET.has(arg)) {
      try {
        const status = controller.setManualOverride(`force_${arg}`);
        await reply(
          msg,
          chatId,
          `⚡ Forced provider fallback to ${providerLabel(arg)}.\n\n${formatFallbackStatusText(status)}`,
        );
      } catch (err) {
        await reply(msg, chatId, `⚠️ ${err?.message || 'Unable to force provider fallback.'}`);
      }
      return true;
    }
    if (sub === 'auto') {
      const status = controller.setManualOverride('auto');
      await reply(
        msg,
        chatId,
        `✅ Provider fallback returned to automatic mode.\n\n${formatFallbackStatusText(status)}`,
      );
      return true;
    }
    if (sub === 'off') {
      const status = controller.setManualOverride('off');
      await reply(
        msg,
        chatId,
        `🛑 Provider fallback disabled via manual override.\n\n${formatFallbackStatusText(status)}`,
      );
      return true;
    }
    if (sub === 'probe') {
      const target = ALL_PROVIDERS_SET.has(arg) ? arg : 'claude';
      const result = await controller.probeProvider(target);
      let summary;
      if (target === 'agy') {
        if (result.ok && result.quotaStillDegraded) {
          summary = `ℹ️ AGY auth is healthy${result.tierName ? ` (${result.tierName})` : ''}, but AGY remains degraded for quota/service limits (recovers via half-open canary).`;
        } else if (result.ok) {
          summary = `✅ AGY auth probe succeeded${result.tierName ? ` (${result.tierName})` : ''}.`;
        } else {
          summary = `⚠️ AGY auth probe failed (${result.reason}).`;
        }
      } else {
        summary = result.ok
          ? `✅ ${providerLabel(target)} probe succeeded (HTTP ${result.httpStatus}).`
          : `⚠️ ${providerLabel(target)} probe failed (${result.reason}${result.httpStatus ? `, HTTP ${result.httpStatus}` : ''}).`;
      }
      await reply(msg, chatId, `${summary}\n\n${formatFallbackStatusText(controller.getStatus())}`);
      return true;
    }
    await reply(
      msg,
      chatId,
      'Usage: /fallback [status | force claude | force codex | force agy | auto | off | probe [claude|codex|agy]]',
    );
    return true;
  };
}

module.exports = {
  createProviderFallbackController,
  createFallbackCommandHandler,
  resolveFallbackConfig,
  classifyFallbackTrigger,
  parseRetryAfterMs,
  readValidatedClaudeProxyConfig,
  readValidatedCodexProxyConfig,
  isFallbackEligible,
  formatFallbackSwitchNotice,
  formatFallbackRecoveredNotice,
  formatFallbackSkippedReplayNotice,
  formatFallbackStatusText,
};
