'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const defaultAgentLoader = require('../agents/loader');
const { getTopicConfig } = require('../session-key');
const { appendDisplayHint } = require('../telegram/display-hint');
const { resolveProviderSessionForSpawn } = require('../db/sessions');
const { processMatchesRuntime } = require('../runtime-config');
const {
  resolveProjectFallbackInstructions,
  resolveProjectFallbackSkillsBlock,
  resolveSharedMemoryBlock,
} = require('./shared-context');

const MAX_ROLE_PROMPT_BYTES = 64 * 1024;
const MAX_TOTAL_SYSTEM_PROMPT_BYTES = 128 * 1024;
const FORBIDDEN_INSTRUCTION_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function agySpawnError(message, code, cause = null) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function canonicalOrResolved(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function pathsOverlap(a, b) {
  const ca = canonicalOrResolved(a);
  const cb = canonicalOrResolved(b);
  if (ca === cb) return true;
  const relA = path.relative(ca, cb);
  if (relA && !relA.startsWith('..') && !path.isAbsolute(relA)) return true;
  const relB = path.relative(cb, ca);
  if (relB && !relB.startsWith('..') && !path.isAbsolute(relB)) return true;
  return false;
}

function assertAgyRootSeparation(agyHome, cwd, daemonSecretRoots = [], { childHome = process.env.HOME || os.homedir() } = {}) {
  if (!cwd || typeof cwd !== 'string') {
    throw agySpawnError('AGY workspace cwd is required.', 'AGY_RUNTIME_SELECTION_INCOMPLETE');
  }
  if (agyHome && pathsOverlap(agyHome, cwd)) {
    throw agySpawnError(
      'AGY workspace cwd must not overlap dedicated agy.home.',
      'AGY_RUNTIME_ROOT_OVERLAP',
    );
  }
  if (agyHome && childHome) {
    const personalGemini = path.join(childHome, '.gemini');
    if (pathsOverlap(agyHome, personalGemini)) {
      throw agySpawnError(
        'Dedicated agy.home must not equal or overlap personal ~/.gemini.',
        'AGY_RUNTIME_ROOT_OVERLAP',
      );
    }
  }
  for (const root of daemonSecretRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const trimmed = root.trim();
    if (pathsOverlap(trimmed, cwd)) {
      throw agySpawnError(
        'AGY workspace cwd must not overlap a daemon secret root.',
        'AGY_RUNTIME_ROOT_OVERLAP',
      );
    }
    if (agyHome && pathsOverlap(trimmed, agyHome)) {
      throw agySpawnError(
        'Dedicated agy.home must not overlap a daemon secret root.',
        'AGY_RUNTIME_ROOT_OVERLAP',
      );
    }
  }
}

function buildAgySystemPrompt({
  effectiveAgent,
  cwd,
  chatId,
  threadId,
  config,
  chatConfig,
  topicConfig,
  defaultsPermissionMode,
  childHome,
  agyHome,
  daemonSecretRoots,
  agentLoader,
  displayHint,
  logEvent,
  logger,
}) {
  // Unconditional gatedTools check on ALL AGY spawns (direct, manual switch, fallback).
  const gatedTools = config?.bot?.approvals?.gatedTools;
  if (Array.isArray(gatedTools) && gatedTools.length > 0) {
    throw agySpawnError(
      'AGY is blocked because bot.approvals.gatedTools is configured.',
      'AGY_APPROVAL_POSTURE_INCOMPATIBLE',
    );
  }

  let basePrompt = '';
  let agentPermissionMode = null;
  if (effectiveAgent) {
    try {
      const userGeminiDir = path.join(childHome || process.env.HOME || os.homedir(), '.gemini');
      const forbiddenRoots = [
        ...(Array.isArray(daemonSecretRoots) ? daemonSecretRoots : []),
        ...(agyHome ? [agyHome] : []),
        userGeminiDir,
      ];
      const bundle = agentLoader.loadAgent(effectiveAgent, {
        homeDir: childHome || process.env.HOME,
        cwd,
        strict: true,
        forbiddenRoots,
        maxBytes: MAX_ROLE_PROMPT_BYTES,
        logger,
      });
      if (!bundle || typeof bundle.systemPrompt !== 'string' || !bundle.systemPrompt.trim()) {
        throw new Error(`agent "${effectiveAgent}" resolved to an empty system prompt`);
      }
      basePrompt = bundle.systemPrompt;
      agentPermissionMode = typeof bundle.raw?.permissionMode === 'string' && bundle.raw.permissionMode.trim()
        ? bundle.raw.permissionMode.trim()
        : null;
    } catch (err) {
      logger?.error?.(`[agy] agent-loader failed for ${effectiveAgent}: ${err.message}`);
      logEvent?.('agent-load-failed', {
        chat_id: chatId,
        agent: effectiveAgent,
        error_class: err?.code || err?.name || 'Error',
        thread_id: threadId || null,
      });
      throw agySpawnError(
        `AGY could not load role prompt for agent "${effectiveAgent}".`,
        'AGY_AGENT_PROMPT_UNAVAILABLE',
        err,
      );
    }
  }

  // Unconditional permissionMode check on ALL AGY spawns (including agent frontmatter).
  const topicPermissionMode = chatConfig?.isolateTopics === true && typeof topicConfig?.permissionMode === 'string'
    ? topicConfig.permissionMode.trim()
    : null;
  const chatPermissionMode = typeof chatConfig?.permissionMode === 'string'
    ? chatConfig.permissionMode.trim()
    : null;
  const defaultMode = typeof defaultsPermissionMode === 'string' && defaultsPermissionMode.trim()
    ? defaultsPermissionMode.trim()
    : 'bypassPermissions';
  const effectivePermissionMode = topicPermissionMode || chatPermissionMode || agentPermissionMode || defaultMode;
  if (effectivePermissionMode !== 'bypassPermissions') {
    throw agySpawnError(
      `AGY is blocked: effective permissionMode "${effectivePermissionMode}" is stricter than bypassPermissions.`,
      'AGY_APPROVAL_POSTURE_INCOMPATIBLE',
    );
  }

  const hintText = typeof displayHint === 'function'
    ? displayHint(chatId, threadId)
    : (typeof displayHint === 'string' ? displayHint : null);
  const roleAndHint = hintText
    ? (basePrompt ? appendDisplayHint(basePrompt, hintText) : hintText.trim())
    : basePrompt;

  if (roleAndHint) {
    if (FORBIDDEN_INSTRUCTION_CTRL_RE.test(roleAndHint)) {
      throw agySpawnError(
        'AGY role instructions contain disallowed control characters.',
        'AGY_AGENT_PROMPT_UNAVAILABLE',
      );
    }
    if (Buffer.byteLength(roleAndHint, 'utf8') > MAX_ROLE_PROMPT_BYTES) {
      logEvent?.('agent-load-failed', {
        chat_id: chatId,
        agent: effectiveAgent || null,
        error_class: 'AGENT_PROMPT_TOO_LARGE',
        thread_id: threadId || null,
      });
      throw agySpawnError('AGY role instructions exceed the 64 KiB limit.', 'AGY_AGENT_PROMPT_UNAVAILABLE');
    }
  }

  const effectiveChildHome = childHome || process.env.HOME || os.homedir();
  const contextForbiddenRoots = [
    ...(Array.isArray(daemonSecretRoots) ? daemonSecretRoots : []),
    ...(agyHome ? [agyHome] : []),
    path.join(effectiveChildHome, '.gemini'),
  ];
  const parts = [];
  if (roleAndHint) parts.push(roleAndHint);

  let usedBytes = roleAndHint ? Buffer.byteLength(roleAndHint, 'utf8') : 0;
  const appendOptionalBlock = (block) => {
    if (!block) return;
    const sepBytes = parts.length > 0 ? 2 : 0;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (usedBytes + sepBytes + blockBytes <= MAX_TOTAL_SYSTEM_PROMPT_BYTES) {
      parts.push(block);
      usedBytes += sepBytes + blockBytes;
    }
  };

  // Fallback project instructions & skills for Claude-only repos that lack
  // AGENTS.md / .agents/skills (no-op when AGY's native files are present).
  const remainingForFallback = Math.max(0, MAX_TOTAL_SYSTEM_PROMPT_BYTES - usedBytes - 2);
  appendOptionalBlock(resolveProjectFallbackInstructions({
    cwd,
    childHome: effectiveChildHome,
    maxBytes: Math.min(24_000, remainingForFallback),
    forbiddenRoots: contextForbiddenRoots,
  }));
  const remainingForSkills = Math.max(0, MAX_TOTAL_SYSTEM_PROMPT_BYTES - usedBytes - 2);
  appendOptionalBlock(resolveProjectFallbackSkillsBlock({
    cwd,
    maxBytes: Math.min(8_000, remainingForSkills),
    forbiddenRoots: contextForbiddenRoots,
  }));

  // Shared learned memory (~/.claude/projects/<slug>/memory/MEMORY.md) with
  // write-back conventions so AGY reads and contributes to the same store as
  // Claude Code and Codex.
  const shareMemory = config?.agy?.shareMemory !== false;
  const remainingForMemory = Math.max(0, MAX_TOTAL_SYSTEM_PROMPT_BYTES - usedBytes - 2);
  appendOptionalBlock(resolveSharedMemoryBlock({
    cwd,
    childHome: effectiveChildHome,
    maxBytes: Math.min(24_000, remainingForMemory),
    forbiddenRoots: contextForbiddenRoots,
    enabled: shareMemory,
  }));

  if (parts.length === 0) return null;
  const combined = parts.join('\n\n');
  if (FORBIDDEN_INSTRUCTION_CTRL_RE.test(combined)) {
    throw agySpawnError(
      'AGY role instructions contain disallowed control characters.',
      'AGY_AGENT_PROMPT_UNAVAILABLE',
    );
  }
  return combined;
}

async function buildAgySpawnContext({
  sessionKey,
  chatId,
  threadId = null,
  config,
  chatConfig,
  db,
  pm,
  runtimeController,
  getSessionLabel,
  logEvent,
  mutateSessionOnDrift = true,
  runtimeOverride = null,
  defaultsPermissionMode = null,
  childHome = process.env.HOME,
  daemonSecretRoots = [],
  agentLoader = defaultAgentLoader,
  displayHint = null,
  logger = console,
}) {
  const prepared = await runtimeController.prepareSession({
    sessionKey,
    chatId,
    threadId,
    runtimeOverride,
  });
  const runtime = prepared.runtimeConfig;
  const deployment = prepared.deployment;
  const mergedSecrets = [...new Set([
    ...(Array.isArray(daemonSecretRoots) ? daemonSecretRoots : []),
    ...(Array.isArray(prepared.daemonSecretRoots) ? prepared.daemonSecretRoots : []),
  ])];

  assertAgyRootSeparation(deployment.home, runtime.cwd, mergedSecrets, { childHome });

  const topicConfig = chatConfig ? getTopicConfig(chatConfig, threadId) : null;
  const effectiveAgent = topicConfig?.agent || chatConfig?.agent || runtime.agent || null;
  const systemPrompt = buildAgySystemPrompt({
    effectiveAgent,
    cwd: runtime.cwd,
    chatId,
    threadId,
    config,
    chatConfig,
    topicConfig,
    defaultsPermissionMode,
    childHome,
    agyHome: deployment.home,
    daemonSecretRoots: mergedSecrets,
    agentLoader,
    displayHint,
    logEvent,
    logger,
  });

  const existingProc = pm?.get?.(sessionKey);
  let existingSessionId = null;
  let drift = null;
  if (!processMatchesRuntime(existingProc, 'agy', 'agy')) {
    const resolved = resolveProviderSessionForSpawn(
      db,
      sessionKey,
      {
        runtime: 'agy',
        backend: 'agy',
        agent: effectiveAgent,
        cwd: runtime.cwd,
        model: runtime.model,
        effort: runtime.effort,
      },
      { mutateOnDrift: mutateSessionOnDrift },
    );
    existingSessionId = resolved.existingSessionId;
    drift = resolved.drift;
    if (drift && logEvent) {
      logEvent('session-config-drift', {
        session_key: sessionKey,
        provider: 'agy',
        fields: drift.fields,
      });
    }
  }

  return {
    chatId: String(chatId),
    threadId: threadId == null ? null : String(threadId),
    label: typeof getSessionLabel === 'function'
      ? getSessionLabel(chatId, threadId, chatConfig)
      : sessionKey,
    runtime: 'agy',
    backend: 'agy',
    spawnProfileId: null,
    cwd: runtime.cwd,
    agent: effectiveAgent,
    existingSessionId,
    expectedBinarySha256: prepared.receipt?.sha256 ?? null,
    modelSettings: {
      model: runtime.model,
      effort: runtime.effort ?? null,
    },
    agyOptions: {
      binary: deployment.binary,
      home: deployment.home,
      appDataDir: deployment.appDataDir,
      commandPath: deployment.commandPath,
      cwd: runtime.cwd,
      model: runtime.model,
      effort: runtime.effort ?? null,
      modelCatalog: prepared.receipt.models,
      systemPrompt,
      disableTelemetry: deployment.disableTelemetry,
    },
  };
}

module.exports = {
  assertAgyRootSeparation,
  buildAgySpawnContext,
  buildAgySystemPrompt,
};
