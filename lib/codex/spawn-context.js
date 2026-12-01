'use strict';

const defaultAgentLoader = require('../agents/loader');
const { getTopicConfig } = require('../session-key');
const { appendDisplayHint } = require('../telegram/display-hint');
const {
  resolveProviderSessionForSpawn,
} = require('../db/sessions');
const {
  processMatchesRuntime,
} = require('../runtime-config');
const {
  validateStrictResumeSpawn,
} = require('../ops/clean-resume');

const MAX_DEVELOPER_INSTRUCTIONS_BYTES = 64 * 1024;
const FORBIDDEN_INSTRUCTION_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function codexAgentPromptError(message, cause = null) {
  const err = new Error(message);
  err.code = 'CODEX_AGENT_PROMPT_UNAVAILABLE';
  if (cause) err.cause = cause;
  return err;
}

function buildCodexDeveloperInstructions({
  effectiveAgent,
  cwd,
  chatId,
  threadId,
  chatConfig,
  topicConfig,
  defaultsPermissionMode,
  isFallback,
  allowApprovalBypassOnFallback,
  childHome,
  codexHome,
  daemonSecretRoots,
  agentLoader,
  displayHint,
  logEvent,
  logger,
}) {
  let basePrompt = '';
  let agentPermissionMode = null;
  if (effectiveAgent) {
    try {
      const forbiddenRoots = [
        ...(Array.isArray(daemonSecretRoots) ? daemonSecretRoots : []),
        ...(codexHome ? [codexHome] : []),
      ];
      const bundle = agentLoader.loadAgent(effectiveAgent, {
        homeDir: childHome || process.env.HOME,
        cwd,
        strict: true,
        forbiddenRoots,
        maxBytes: MAX_DEVELOPER_INSTRUCTIONS_BYTES,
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
      logger?.error?.(`[codex] agent-loader failed for ${effectiveAgent}: ${err.message}`);
      logEvent?.('agent-load-failed', {
        chat_id: chatId,
        agent: effectiveAgent,
        error_class: err?.code || err?.name || 'Error',
        thread_id: threadId || null,
      });
      throw codexAgentPromptError(
        `Codex could not load role prompt for agent "${effectiveAgent}".`,
        err,
      );
    }
  }

  if (isFallback && !allowApprovalBypassOnFallback) {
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
      const err = new Error(
        `Fallback to Codex is blocked: effective permissionMode "${effectivePermissionMode}" is stricter than bypassPermissions.`,
      );
      err.code = 'CODEX_APPROVAL_POSTURE_INCOMPATIBLE';
      throw err;
    }
  }

  const hintText = typeof displayHint === 'function'
    ? displayHint(chatId, threadId)
    : (typeof displayHint === 'string' ? displayHint : null);
  const combined = hintText
    ? (basePrompt ? appendDisplayHint(basePrompt, hintText) : hintText.trim())
    : basePrompt;

  if (!combined) return null;
  if (FORBIDDEN_INSTRUCTION_CTRL_RE.test(combined)) {
    throw codexAgentPromptError('Codex role instructions contain disallowed control characters.');
  }
  if (Buffer.byteLength(combined, 'utf8') > MAX_DEVELOPER_INSTRUCTIONS_BYTES) {
    logEvent?.('agent-load-failed', {
      chat_id: chatId,
      agent: effectiveAgent || null,
      error_class: 'AGENT_PROMPT_TOO_LARGE',
      thread_id: threadId || null,
    });
    throw codexAgentPromptError('Codex role instructions exceed the 64 KiB limit.');
  }
  return combined;
}

async function buildCodexSpawnContext({
  sessionKey,
  chatId,
  threadId,
  chatConfig,
  db,
  pm,
  runtimeController,
  getSessionLabel,
  logEvent,
  mutateSessionOnDrift = true,
  strictResume = null,
  runtimeOverride = null,
  isFallback = false,
  allowApprovalBypassOnFallback = false,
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
  const topicConfig = chatConfig ? getTopicConfig(chatConfig, threadId) : null;
  const effectiveAgent = topicConfig?.agent || chatConfig?.agent || runtime.agent || null;
  const developerInstructions = buildCodexDeveloperInstructions({
    effectiveAgent,
    cwd: runtime.cwd,
    chatId,
    threadId,
    chatConfig,
    topicConfig,
    defaultsPermissionMode,
    isFallback,
    allowApprovalBypassOnFallback,
    childHome,
    codexHome: prepared.codexHome ?? null,
    daemonSecretRoots,
    agentLoader,
    displayHint,
    logEvent,
    logger,
  });

  let liveProcess = pm?.get(sessionKey) ?? null;
  let liveCodexProcess = processMatchesRuntime(
    liveProcess,
    'codex',
    'codex',
  );
  if (strictResume) {
    const stored = db.getProviderSession(sessionKey, 'codex:app-server');
    const existingSessionId = validateStrictResumeSpawn({
      strictResume,
      promptBackend: 'codex',
      liveProcess,
      runtime: stored,
      resolved: {
        runtime: 'codex',
        backend: 'codex',
        cwd: runtime.cwd,
        model: runtime.model,
        effort: runtime.effort,
        spawnProfileId: runtime.spawnProfileId,
      },
    });
    return {
      runtime: 'codex',
      spawnProfileId: runtime.spawnProfileId,
      modelSettings: {
        model: runtime.model,
        effort: runtime.effort,
      },
      chatId,
      threadId,
      label: getSessionLabel(chatConfig, threadId),
      existingSessionId,
      ...(effectiveAgent ? { agent: effectiveAgent } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
      resumePolicy: 'require-interrupted-turn',
      expectedInterruptedTurnId: strictResume.expectedInterruptedTurnId,
      expectedProviderGenerationId: strictResume.expectedGenerationId,
      noWaitForCapacity: true,
    };
  }
  const replacementReason = (
    liveCodexProcess
  ) ? runtimeController.processReplacementReason(
      sessionKey,
      liveProcess,
    ) : null;
  if (replacementReason) {
    logEvent('codex-runtime-state-replacement', {
      chat_id: chatId,
      thread_id: threadId,
      session_key: sessionKey,
      generation_id: liveProcess.generationId,
      reason: replacementReason,
    });
    await pm.kill(sessionKey, replacementReason);
    liveProcess = null;
    liveCodexProcess = false;
  }

  const isColdSpawn = !liveCodexProcess;
  let existingSessionId = null;
  if (isColdSpawn) {
    const resolved = resolveProviderSessionForSpawn(db, sessionKey, {
      runtime: 'codex',
      backend: 'codex',
      agent: effectiveAgent,
      cwd: runtime.cwd,
      model: runtime.model,
      effort: runtime.effort,
    }, { mutateOnDrift: mutateSessionOnDrift });
    existingSessionId = resolved.existingSessionId;
    if (resolved.drift) {
      logEvent('session-config-drift', {
        chat_id: chatId,
        thread_id: threadId,
        session_key: sessionKey,
        provider: 'codex',
        fields: resolved.drift.fields,
        before: resolved.drift.before,
        after: resolved.drift.after,
      });
    }
  } else {
    existingSessionId = liveProcess.providerSessionId ?? null;
  }

  return {
    runtime: 'codex',
    spawnProfileId: runtime.spawnProfileId,
    modelSettings: {
      model: runtime.model,
      effort: runtime.effort,
    },
    chatId,
    threadId,
    label: getSessionLabel(chatConfig, threadId),
    existingSessionId,
    ...(effectiveAgent ? { agent: effectiveAgent } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
  };
}

module.exports = {
  buildCodexSpawnContext,
  MAX_DEVELOPER_INSTRUCTIONS_BYTES,
};
