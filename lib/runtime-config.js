/**
 * Pure runtime selection for one chat/topic.
 *
 * Claude backend selection delegates to Orchestra's established resolver so
 * aliases, warning behavior, truthy fallthrough, and unknown-value fallback do
 * not drift. Codex is the sole fail-closed extension: it can be selected only
 * with an availability object constructed from Orchestra's branded, asserted
 * spawn-profile receipt.
 */

'use strict';

const { createHash } = require('crypto');
const { pickBackend } = require('@shumkov/orchestra');
const { resolveBoolOverride } = require('./config-override');

const PM_DESCRIPTORS = Object.freeze({
  sdk: Object.freeze({
    provider: 'claude',
    runtime: 'claude',
    backend: 'sdk',
    sessionNamespace: 'claude:inline',
    promptMode: 'inline',
  }),
  cli: Object.freeze({
    provider: 'claude',
    runtime: 'claude',
    backend: 'cli',
    sessionNamespace: 'claude:channels',
    promptMode: 'channels',
  }),
  codex: Object.freeze({
    provider: 'codex',
    runtime: 'codex',
    backend: 'codex',
    sessionNamespace: 'codex:app-server',
    promptMode: 'codex',
  }),
  agy: Object.freeze({
    provider: 'agy',
    runtime: 'agy',
    backend: 'agy',
    sessionNamespace: 'agy:acp',
    promptMode: 'agy',
  }),
});

const CODEX_ERROR_BY_STATE = Object.freeze({
  loading: Object.freeze({
    code: 'CODEX_PREFLIGHT_LOADING',
    action: 'Wait for Codex startup preflight to finish, then try again.',
  }),
  unavailable: Object.freeze({
    code: 'CODEX_RUNTIME_UNAVAILABLE',
    action: 'Fix Codex app-server credentials or startup preflight, then try again.',
  }),
  ineligible: Object.freeze({
    code: 'CODEX_RUNTIME_INELIGIBLE',
    action: 'Choose an eligible Codex account/model or keep this session on Claude.',
  }),
});

const DEFAULT_CODEX_AVAILABILITY = Object.freeze({
  state: 'unavailable',
  reason: 'Codex runtime availability is not wired',
});
const MAX_CONFIG_VALUE_LENGTH = 4096;
const DEFAULT_CODEX_MODEL = 'gpt-5.6-sol';
const DEFAULT_CODEX_EFFORT = 'high';
const VALID_CODEX_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const DEFAULT_CLAUDE_TO_CODEX_MODEL_MAP = Object.freeze({
  opus: Object.freeze({ model: 'gpt-5.6-sol', effort: 'high' }),
  sonnet: Object.freeze({ model: 'gpt-5.6-luna', effort: 'medium' }),
  haiku: Object.freeze({ model: 'gpt-5.6-luna', effort: 'low' }),
});
const DEFAULT_AGY_MODEL = 'gemini-4-neon';
const DEFAULT_AGY_EFFORT = 'high';
const VALID_AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_TO_AGY_MODEL_MAP = Object.freeze({
  opus: Object.freeze({ model: 'gemini-4-neon', effort: 'high' }),
  sonnet: Object.freeze({ model: 'gemini-4-carbon', effort: 'medium' }),
  haiku: Object.freeze({ model: 'gemini-4-hydrogen', effort: 'low' }),
});
const assertedReceiptByAvailability = new WeakMap();

function normalizeSourceTierAlias(model) {
  if (typeof model !== 'string') return null;
  const lower = model.trim().toLowerCase();
  if (lower === 'opus' || lower.includes('opus') || lower.includes('astra') || lower.includes('sol')) return 'opus';
  if (lower === 'sonnet' || lower.includes('sonnet') || lower.includes('terra')) return 'sonnet';
  if (lower === 'haiku' || lower.includes('haiku') || lower.includes('luna')) return 'haiku';
  return null;
}

function resolveMappedAgyDefaults(config, scopes) {
  const customMap = config?.bot?.fallback?.toAgyModelMap
    ?? config?.fallback?.toAgyModelMap
    ?? null;
  const claudeModel = resolveScopedValue(scopes.providerOptions, 'model', null).value;
  const codexModel = resolveScopedValue(scopes.providerOptions, 'codexModel', null).value;
  const claudeEffort = resolveScopedValue(scopes.providerOptions, 'effort', null).value;
  const codexEffort = resolveScopedValue(scopes.providerOptions, 'codexEffort', null).value;
  const alias = normalizeSourceTierAlias(claudeModel) || normalizeSourceTierAlias(codexModel);
  const mappedEntry = (alias && customMap && typeof customMap[alias] === 'object' && customMap[alias])
    || (alias && DEFAULT_TO_AGY_MODEL_MAP[alias])
    || null;
  const configDefaultModel = typeof config?.agy?.defaultModel === 'string' && config.agy.defaultModel.trim()
    ? config.agy.defaultModel.trim()
    : DEFAULT_AGY_MODEL;
  const configDefaultEffort = typeof config?.agy?.defaultEffort === 'string' && VALID_AGY_EFFORTS.has(config.agy.defaultEffort.trim())
    ? config.agy.defaultEffort.trim()
    : DEFAULT_AGY_EFFORT;
  const model = typeof mappedEntry?.model === 'string' && mappedEntry.model.trim()
    ? mappedEntry.model.trim()
    : configDefaultModel;
  const rawEffort = (typeof claudeEffort === 'string' && VALID_AGY_EFFORTS.has(claudeEffort.trim().toLowerCase()) ? claudeEffort.trim().toLowerCase() : null)
    || (typeof codexEffort === 'string' && VALID_AGY_EFFORTS.has(codexEffort.trim().toLowerCase()) ? codexEffort.trim().toLowerCase() : null)
    || (typeof mappedEntry?.effort === 'string' && VALID_AGY_EFFORTS.has(mappedEntry.effort) ? mappedEntry.effort : null)
    || configDefaultEffort;
  return { model, effort: rawEffort };
}

function normalizeClaudeAlias(model) {
  if (typeof model !== 'string') return null;
  const lower = model.trim().toLowerCase();
  if (lower === 'opus' || lower.includes('opus')) return 'opus';
  if (lower === 'sonnet' || lower.includes('sonnet')) return 'sonnet';
  if (lower === 'haiku' || lower.includes('haiku')) return 'haiku';
  return null;
}

function mapClaudeEffortToCodex(effort) {
  if (typeof effort !== 'string') return null;
  const lower = effort.trim().toLowerCase();
  if (lower === 'max') return 'xhigh';
  return VALID_CODEX_EFFORTS.has(lower) ? lower : null;
}

function resolveMappedCodexDefaults(config, scopes) {
  const customMap = config?.bot?.fallback?.claudeToCodexModelMap
    ?? config?.fallback?.claudeToCodexModelMap
    ?? null;
  const claudeModelChoice = resolveScopedValue(scopes.providerOptions, 'model', null);
  const claudeEffortChoice = resolveScopedValue(scopes.providerOptions, 'effort', null);
  const alias = normalizeClaudeAlias(claudeModelChoice.value);
  const mappedEntry = (alias && customMap && typeof customMap[alias] === 'object' && customMap[alias])
    || (alias && DEFAULT_CLAUDE_TO_CODEX_MODEL_MAP[alias])
    || null;
  const model = typeof mappedEntry?.model === 'string' && mappedEntry.model.trim()
    ? mappedEntry.model.trim()
    : DEFAULT_CODEX_MODEL;
  const effort = mapClaudeEffortToCodex(claudeEffortChoice.value)
    || (typeof mappedEntry?.effort === 'string' && VALID_CODEX_EFFORTS.has(mappedEntry.effort) ? mappedEntry.effort : null)
    || DEFAULT_CODEX_EFFORT;
  return { model, effort };
}

function processMatchesRuntime(proc, runtime, backend) {
  if (!proc || proc.closed) return false;
  const processRuntime = (
    proc.runtime === 'codex'
    || proc.backend === 'codex'
  )
    ? 'codex'
    : (proc.runtime === 'agy' || proc.backend === 'agy')
      ? 'agy'
      : 'claude';
  if (processRuntime !== runtime) return false;
  if (runtime === 'codex') return backend === 'codex';
  if (runtime === 'agy') return backend === 'agy';
  return proc.backend === backend;
}

class RuntimeConfigError extends Error {
  constructor(message, {
    code,
    source = null,
    value = null,
    runtime = null,
    availabilityState = null,
    reason = null,
    action = null,
  }) {
    super(message);
    this.name = 'RuntimeConfigError';
    this.code = code;
    this.source = source;
    this.value = value;
    this.runtime = runtime;
    this.availabilityState = availabilityState;
    this.reason = reason;
    this.action = action;
  }
}

function resolveCodexEnabled(config, chatId, threadId = null) {
  let defaultEnabled = Boolean(config?.codex);
  if (defaultEnabled) {
    const gatedTools = config?.bot?.approvals?.gatedTools;
    if (Array.isArray(gatedTools) && gatedTools.length > 0) {
      defaultEnabled = false;
    } else {
      const chat = chatId != null ? config?.chats?.[String(chatId)] : null;
      const rawTopic = chat?.isolateTopics === true && threadId != null
        ? chat?.topics?.[String(threadId)]
        : null;
      const topic = rawTopic && typeof rawTopic === 'object' ? rawTopic : null;
      const permissionMode = (
        topic?.permissionMode
        ?? chat?.permissionMode
        ?? config?.defaults?.permissionMode
        ?? 'bypassPermissions'
      );
      if (permissionMode !== 'bypassPermissions') {
        defaultEnabled = false;
      }
    }
  }
  return resolveBoolOverride(
    config,
    'codexEnabled',
    chatId,
    threadId,
    defaultEnabled,
  );
}

function requireCodexEnabled(config, chatId, threadId = null) {
  if (resolveCodexEnabled(config, chatId, threadId)) return true;
  throw new RuntimeConfigError(
    'Codex is not enabled for this chat.',
    {
      code: 'CODEX_SCOPE_DISABLED',
      runtime: 'codex',
      reason: 'effective codexEnabled policy is false',
      action: 'Enable Codex for this chat before selecting or dispatching it.',
    },
  );
}

function requireCodexDispatchEnabled({
  config,
  chatId,
  threadId = null,
  selectedProvider,
  liveCodexGeneration = false,
}) {
  if (selectedProvider !== 'codex' && !liveCodexGeneration) return false;
  return requireCodexEnabled(config, chatId, threadId);
}

/**
 * Hard safety gate for AGY (--dangerously-skip-permissions).
 * Never allows agyEnabled:true to widen past gatedTools or non-bypass permissionMode.
 */
function resolveAgyEnabled(config, chatId, threadId = null) {
  if (!config?.agy || typeof config.agy !== 'object') return false;
  const gatedTools = config?.bot?.approvals?.gatedTools;
  if (Array.isArray(gatedTools) && gatedTools.length > 0) return false;
  const chat = chatId != null ? config?.chats?.[String(chatId)] : null;
  const rawTopic = chat?.isolateTopics === true && threadId != null
    ? chat?.topics?.[String(threadId)]
    : null;
  const topic = rawTopic && typeof rawTopic === 'object' ? rawTopic : null;
  const permissionMode = (
    topic?.permissionMode
    ?? chat?.permissionMode
    ?? config?.defaults?.permissionMode
    ?? 'bypassPermissions'
  );
  if (permissionMode !== 'bypassPermissions') return false;
  return resolveBoolOverride(config, 'agyEnabled', chatId, threadId, true);
}

function requireAgyEnabled(config, chatId, threadId = null) {
  if (resolveAgyEnabled(config, chatId, threadId)) return true;
  throw new RuntimeConfigError(
    'AGY is not enabled for this chat.',
    {
      code: 'AGY_SCOPE_DISABLED',
      runtime: 'agy',
      reason: 'effective agyEnabled policy is false or approval posture is incompatible',
      action: 'Configure top-level agy and use bypassPermissions without gatedTools.',
    },
  );
}

/**
 * Convert an Orchestra-branded preflight receipt into the only availability
 * object that can enable Codex. The assertion is required lazily so a
 * Claude-only installation remains loadable when Codex exports are absent.
 */
function createCodexRuntimeAvailability(receipt) {
  const orchestra = require('@shumkov/orchestra');
  if (typeof orchestra.assertCodexSpawnProfile !== 'function') {
    throw new RuntimeConfigError(
      'Codex preflight receipt assertion is not installed.',
      {
        code: 'CODEX_PREFLIGHT_UNWIRED',
        runtime: 'codex',
        availabilityState: 'unavailable',
        reason: 'Installed Orchestra does not expose assertCodexSpawnProfile',
        action: 'Install the reviewed Orchestra Codex runtime before enabling Codex.',
      },
    );
  }

  // Do not emulate or partially duplicate Orchestra's private branding check.
  // Invalid receipts retain Orchestra's CODEX_PREFLIGHT_RECEIPT_INVALID error.
  const asserted = orchestra.assertCodexSpawnProfile(receipt);
  if (asserted !== receipt) {
    throw new RuntimeConfigError(
      'Codex preflight assertion returned a different receipt.',
      {
        code: 'CODEX_PREFLIGHT_INVALID',
        runtime: 'codex',
        availabilityState: 'available',
      },
    );
  }
  const profile = asserted?.expectedStaticProfile;
  const spawnProfileId = requireConfigString(
    asserted?.spawnProfileId,
    'spawn profile ID',
    'codexAvailability',
  );
  for (const [field, label] of [
    ['model', 'Codex model'],
    ['effort', 'Codex effort'],
    ['cwd', 'Codex cwd'],
  ]) {
    requireConfigString(profile?.[field], label, 'codexAvailability');
  }

  const availability = Object.freeze({
    state: 'available',
    spawnProfileId,
  });
  assertedReceiptByAvailability.set(availability, asserted);
  return availability;
}

/**
 * @param {object} opts
 * @param {object} [opts.config]
 * @param {string|number|null} [opts.chatId]
 * @param {string|number|null} [opts.threadId]
 * @param {string} [opts.defaultPm='sdk']
 * @param {object} [opts.codexAvailability]
 * @param {object|null} [opts.composedClaudeOptions]
 *   The final result of Polygram's buildSdkOptions composition. Without it,
 *   model/effort remain unknown rather than inventing precedence.
 * @param {object} [opts.logger]
 * @returns {object}
 */
function resolveRuntimeConfig({
  config = {},
  chatId = null,
  threadId = null,
  defaultPm = 'sdk',
  runtimeOverride = null,
  codexAvailability,
  composedClaudeOptions = null,
  logger = console,
} = {}) {
  const scopes = configScopes(config, chatId, threadId);
  const selection = resolveRuntimeDescriptor({
    config,
    chatId,
    threadId,
    defaultPm,
    runtimeOverride,
    logger,
  });
  const pmChoice = {
    value: selection.configuredPm,
    source: selection.source,
  };
  const isCodex = selection.runtime === 'codex';
  const isAgy = selection.runtime === 'agy';
  const descriptor = selection.descriptor;

  let modelChoice;
  let effortChoice;
  let cwdChoice;
  let agentChoice;
  let spawnProfileId = null;

  if (isAgy) {
    requireAgyEnabled(config, chatId, threadId);
    const mappedDefaults = resolveMappedAgyDefaults(config, scopes);
    modelChoice = resolveScopedValue(scopes.providerOptions, 'agyModel', null);
    if (modelChoice.value == null || modelChoice.value === '') {
      modelChoice = { value: mappedDefaults.model, source: 'fallback-default' };
    }
    effortChoice = resolveScopedValue(scopes.providerOptions, 'agyEffort', null);
    if (effortChoice.value === '') {
      effortChoice = { value: null, source: effortChoice.source };
    } else if (effortChoice.value == null) {
      effortChoice = { value: mappedDefaults.effort, source: 'fallback-default' };
    }
    cwdChoice = resolveScopedValue(scopes.codexSpawn, 'cwd', null);
    agentChoice = resolveTruthyValue([
      ['topic', scopes.topic],
      ['chat', scopes.chat],
    ], 'agent');
    agentChoice.value = optionalConfigString(
      agentChoice.value,
      'AGY agent',
      agentChoice.source,
    );
    modelChoice.value = requireConfigString(
      modelChoice.value,
      'AGY model',
      modelChoice.source,
      'AGY_RUNTIME_SELECTION_INCOMPLETE',
    );
    effortChoice.value = optionalConfigString(
      effortChoice.value,
      'AGY effort',
      effortChoice.source,
    );
    cwdChoice.value = requireConfigString(
      cwdChoice.value,
      'AGY cwd',
      cwdChoice.source,
      'AGY_RUNTIME_SELECTION_INCOMPLETE',
    );
  } else if (isCodex) {
    requireCodexEnabled(config, chatId, threadId);
    const receipt = validateCodexAvailability(codexAvailability);
    const mappedDefaults = resolveMappedCodexDefaults(config, scopes);
    modelChoice = resolveScopedValue(
      scopes.providerOptions,
      'codexModel',
      null,
    );
    if (modelChoice.value == null || modelChoice.value === '') {
      modelChoice = { value: mappedDefaults.model, source: 'fallback-default' };
    }
    effortChoice = resolveScopedValue(
      scopes.providerOptions,
      'codexEffort',
      null,
    );
    if (effortChoice.value == null || effortChoice.value === '') {
      effortChoice = { value: mappedDefaults.effort, source: 'fallback-default' };
    }
    cwdChoice = resolveScopedValue(scopes.codexSpawn, 'cwd', null);
    agentChoice = resolveTruthyValue([
      ['topic', scopes.topic],
      ['chat', scopes.chat],
    ], 'agent');
    agentChoice.value = optionalConfigString(
      agentChoice.value,
      'Codex agent',
      agentChoice.source,
    );

    modelChoice.value = requireConfigString(
      modelChoice.value,
      'Codex model',
      modelChoice.source,
      'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    );
    effortChoice.value = requireConfigString(
      effortChoice.value,
      'Codex effort',
      effortChoice.source,
      'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    );
    cwdChoice.value = requireConfigString(
      cwdChoice.value,
      'Codex cwd',
      cwdChoice.source,
      'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    );

    const expected = receipt.expectedStaticProfile;
    if (expected.cwd !== cwdChoice.value) {
      throw new RuntimeConfigError(
        'Codex preflight profile does not match selected cwd.',
        {
          code: 'CODEX_PREFLIGHT_PROFILE_MISMATCH',
          runtime: 'codex',
          availabilityState: 'available',
          reason: 'mismatched fields: cwd',
          action: 'Run preflight with the exact selected cwd.',
        },
      );
    }
    const selectedModels = Array.isArray(receipt.modelCatalog)
      ? receipt.modelCatalog.filter(
        (entry) => entry?.model === modelChoice.value,
      )
      : [];
    if (
      selectedModels.length !== 1
      || !Array.isArray(selectedModels[0].supportedReasoningEfforts)
      || !selectedModels[0].supportedReasoningEfforts
        .includes(effortChoice.value)
    ) {
      throw new RuntimeConfigError(
        'Codex model and effort are not in the authenticated catalog.',
        {
          code: 'CODEX_PREFLIGHT_PROFILE_MISMATCH',
          runtime: 'codex',
          availabilityState: 'available',
          reason: 'selected model/effort pair is unavailable',
          action: 'Choose a model and effort from the authenticated Codex catalog.',
        },
      );
    }
    spawnProfileId = receipt.spawnProfileId;
  } else {
    const chat = scopes.chat;
    const topic = scopes.topic;
    cwdChoice = resolveTruthyValue([
      ['topic', topic],
      ['chat', chat],
    ], 'cwd');
    agentChoice = resolveTruthyValue([
      ['topic', topic],
      ['chat', chat],
    ], 'agent');
    cwdChoice.value = optionalConfigString(
      cwdChoice.value,
      'Claude cwd',
      cwdChoice.source,
    );
    agentChoice.value = optionalConfigString(
      agentChoice.value,
      'Claude agent',
      agentChoice.source,
    );

    if (composedClaudeOptions == null) {
      modelChoice = { value: null, source: null };
      effortChoice = { value: null, source: null };
    } else {
      if (
        typeof composedClaudeOptions !== 'object'
        || Array.isArray(composedClaudeOptions)
      ) {
        throw invalidConfigValue(
          'composed Claude options',
          composedClaudeOptions,
          'composed-options',
        );
      }
      modelChoice = {
        value: optionalConfigString(
          composedClaudeOptions.model,
          'composed Claude model',
          'composed-options',
        ),
        source: 'composed-options',
      };
      effortChoice = {
        value: optionalConfigString(
          composedClaudeOptions.effort,
          'composed Claude effort',
          'composed-options',
        ),
        source: 'composed-options',
      };
    }
  }

  const modelFamily = descriptor.provider;
  const identity = stableRuntimeConfigIdentity({
    runtime: descriptor.runtime,
    backend: descriptor.backend,
    sessionNamespace: descriptor.sessionNamespace,
    promptMode: descriptor.promptMode,
    modelFamily,
    model: modelChoice.value,
    effort: effortChoice.value,
    cwd: cwdChoice.value,
    agent: agentChoice.value,
    spawnProfileId,
  });

  return Object.freeze({
    configuredPm: pmChoice.value,
    ...descriptor,
    modelFamily,
    modelField: modelFamily === 'codex'
      ? 'codexModel'
      : (modelFamily === 'agy' ? 'agyModel' : 'model'),
    effortField: modelFamily === 'codex'
      ? 'codexEffort'
      : (modelFamily === 'agy' ? 'agyEffort' : 'effort'),
    model: modelChoice.value,
    effort: effortChoice.value,
    cwd: cwdChoice.value,
    agent: agentChoice.value,
    sources: Object.freeze({
      pm: pmChoice.source,
      model: modelChoice.source,
      effort: effortChoice.source,
      cwd: cwdChoice.source,
      agent: agentChoice.source,
    }),
    spawnProfileId,
    // This digest belongs to Polygram's config/application layer. Orchestra's
    // strict replaceRuntime uses its own runtime/backend/profile identity.
    runtimeConfigIdentity: identity,
  });
}

/**
 * Resolve the prospective Codex inputs for one chat/topic without consulting
 * its currently selected runtime. This supports preflight before an atomic
 * runtime switch; it does not make Codex available and carries no receipt.
 */
function resolveCodexRuntimeCandidate({
  config = {},
  chatId = null,
  threadId = null,
} = {}) {
  if (!chatId) return null;
  requireCodexEnabled(config, chatId, threadId);

  const scopes = configScopes(config, chatId, threadId);
  const mappedDefaults = resolveMappedCodexDefaults(config, scopes);
  let modelChoice = resolveScopedValue(
    scopes.providerOptions,
    'codexModel',
    null,
  );
  if (modelChoice.value == null || modelChoice.value === '') {
    modelChoice = { value: mappedDefaults.model, source: 'fallback-default' };
  }
  let effortChoice = resolveScopedValue(
    scopes.providerOptions,
    'codexEffort',
    null,
  );
  if (effortChoice.value == null || effortChoice.value === '') {
    effortChoice = { value: mappedDefaults.effort, source: 'fallback-default' };
  }
  const cwdChoice = resolveScopedValue(scopes.codexSpawn, 'cwd', null);
  const sources = Object.freeze({
    model: modelChoice.source,
    effort: effortChoice.source,
    cwd: cwdChoice.source,
  });

  return Object.freeze({
    runtime: 'codex',
    model: requireConfigString(
      modelChoice.value,
      'Codex model',
      modelChoice.source,
      'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    ),
    effort: requireConfigString(
      effortChoice.value,
      'Codex effort',
      effortChoice.source,
      'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    ),
    cwd: requireConfigString(
      cwdChoice.value,
      'Codex cwd',
      cwdChoice.source,
      'CODEX_RUNTIME_SELECTION_INCOMPLETE',
    ),
    sources,
  });
}

/**
 * Resolve only the operator-selected Codex inputs needed to run the matching
 * preflight. This does not make Codex available and carries no receipt.
 */
function resolveCodexRuntimeRequest({
  config = {},
  chatId = null,
  threadId = null,
  defaultPm = 'sdk',
  runtimeOverride = null,
} = {}) {
  const pmChoice = resolvePmChoice(config, chatId, threadId, defaultPm, runtimeOverride);
  if (!chatId || pmChoice.value !== 'codex') return null;

  const candidate = resolveCodexRuntimeCandidate({
    config,
    chatId,
    threadId,
  });
  return Object.freeze({
    ...candidate,
    sources: Object.freeze({
      pm: pmChoice.source,
      ...candidate.sources,
    }),
  });
}

function configScopes(config, chatId, threadId) {
  const hasChat = Boolean(chatId);
  const chat = hasChat ? config?.chats?.[chatId] : null;
  const topic = hasChat && threadId ? chat?.topics?.[threadId] : null;
  return {
    chat,
    topic,
    providerOptions: [
      ['topic', topic],
      ['chat', chat],
      ['bot', config?.bot],
      ['default', config?.defaults],
    ],
    codexSpawn: [
      ['topic', topic],
      ['chat', chat],
      ['default', config?.defaults],
    ],
  };
}

function resolveAgyRuntimeCandidate({
  config = {},
  chatId = null,
  threadId = null,
  defaultPm = 'sdk',
  runtimeOverride = null,
  logger = console,
} = {}) {
  requireAgyEnabled(config, chatId, threadId);
  const scopes = configScopes(config, chatId, threadId);
  const pmChoice = resolvePmChoice(config, chatId, threadId, defaultPm, runtimeOverride);
  const mappedDefaults = resolveMappedAgyDefaults(config, scopes);
  let modelChoice = resolveScopedValue(scopes.providerOptions, 'agyModel', null);
  if (modelChoice.value == null || modelChoice.value === '') {
    modelChoice = { value: mappedDefaults.model, source: 'fallback-default' };
  }
  let effortChoice = resolveScopedValue(scopes.providerOptions, 'agyEffort', null);
  if (effortChoice.value === '') {
    effortChoice = { value: null, source: effortChoice.source };
  } else if (effortChoice.value == null) {
    effortChoice = { value: mappedDefaults.effort, source: 'fallback-default' };
  }
  const cwdChoice = resolveScopedValue(scopes.codexSpawn, 'cwd', null);
  const agentChoice = resolveTruthyValue([
    ['topic', scopes.topic],
    ['chat', scopes.chat],
  ], 'agent');
  const model = requireConfigString(
    modelChoice.value,
    'AGY model',
    modelChoice.source,
    'AGY_RUNTIME_SELECTION_INCOMPLETE',
  );
  const effort = optionalConfigString(
    effortChoice.value,
    'AGY effort',
    effortChoice.source,
  );
  const cwd = requireConfigString(
    cwdChoice.value,
    'AGY cwd',
    cwdChoice.source,
    'AGY_RUNTIME_SELECTION_INCOMPLETE',
  );
  const agent = optionalConfigString(
    agentChoice.value,
    'AGY agent',
    agentChoice.source,
  );
  return Object.freeze({
    configuredPm: pmChoice.value,
    ...PM_DESCRIPTORS.agy,
    modelFamily: 'agy',
    modelField: 'agyModel',
    effortField: 'agyEffort',
    model,
    effort,
    cwd,
    agent,
    sources: Object.freeze({
      pm: pmChoice.source,
      model: modelChoice.source,
      effort: effortChoice.source,
      cwd: cwdChoice.source,
      agent: agentChoice.source,
    }),
  });
}

function resolvePmChoice(config, chatId, threadId, defaultPm, runtimeOverride = null) {
  if (
    runtimeOverride === 'codex'
    || runtimeOverride === 'agy'
    || runtimeOverride === 'cli'
    || runtimeOverride === 'sdk'
  ) {
    return { value: runtimeOverride, source: 'fallback-override' };
  }
  if (!chatId) return { value: defaultPm, source: 'default' };
  const chat = config?.chats?.[chatId];
  const topic = threadId && chat?.topics?.[threadId];
  if (topic?.pm) return { value: topic.pm, source: 'topic' };
  if (chat?.pm) return { value: chat.pm, source: 'chat' };
  if (config?.bot?.pm) return { value: config.bot.pm, source: 'bot' };
  return { value: defaultPm, source: 'default' };
}

function resolveRuntimeDescriptor({
  config = {},
  chatId = null,
  threadId = null,
  defaultPm = 'sdk',
  runtimeOverride = null,
  logger = console,
} = {}) {
  const pmChoice = resolvePmChoice(config, chatId, threadId, defaultPm, runtimeOverride);
  const isCodex = Boolean(chatId) && pmChoice.value === 'codex';
  const isAgy = Boolean(chatId) && pmChoice.value === 'agy';
  const pickedBackend = isCodex
    ? 'codex'
    : isAgy
      ? 'agy'
      : (runtimeOverride === 'cli' || runtimeOverride === 'sdk')
        ? runtimeOverride
        : pickBackend({
          config,
          chatId,
          threadId,
          logger,
          pmDefault: defaultPm,
        });
  const canonicalBackend = isCodex
    ? 'codex'
    : isAgy
      ? 'agy'
      : pickedBackend === 'cli'
        ? 'cli'
        : 'sdk';
  const codexEnabled = resolveCodexEnabled(config, chatId, threadId);
  const agyEnabled = resolveAgyEnabled(config, chatId, threadId);
  return Object.freeze({
    configuredPm: pmChoice.value,
    source: pmChoice.source,
    codexEnabled,
    agyEnabled,
    runtime: PM_DESCRIPTORS[canonicalBackend].runtime,
    backend: canonicalBackend,
    promptMode: PM_DESCRIPTORS[canonicalBackend].promptMode,
    descriptor: PM_DESCRIPTORS[canonicalBackend],
  });
}

function resolveScopedValue(scopes, field, fallback) {
  for (const [source, scope] of scopes) {
    if (
      scope
      && Object.hasOwn(scope, field)
      && scope[field] !== null
      && scope[field] !== undefined
    ) {
      return { value: scope[field], source };
    }
  }
  return { value: fallback, source: 'default' };
}

function resolveTruthyValue(scopes, field) {
  for (const [source, scope] of scopes) {
    if (scope?.[field]) return { value: scope[field], source };
  }
  return { value: null, source: null };
}

function validateCodexAvailability(input) {
  const availability = input ?? DEFAULT_CODEX_AVAILABILITY;
  if (availability?.state === 'available') {
    const receipt = (
      availability
      && typeof availability === 'object'
      && assertedReceiptByAvailability.get(availability)
    );
    if (!receipt) {
      throw new RuntimeConfigError(
        'Codex availability was not constructed from an asserted spawn receipt.',
        {
          code: 'CODEX_PREFLIGHT_INVALID',
          runtime: 'codex',
          availabilityState: 'available',
          reason: 'unbranded or copied availability object',
          action: 'Use createCodexRuntimeAvailability with the exact preflight receipt.',
        },
      );
    }
    return receipt;
  }

  const errorInfo = CODEX_ERROR_BY_STATE[availability?.state];
  if (!errorInfo) {
    throw new RuntimeConfigError(
      `Unknown Codex availability state '${String(availability?.state)}'`,
      {
        code: 'RUNTIME_CONFIG_INVALID',
        source: 'codexAvailability',
        value: availability?.state,
        runtime: 'codex',
        action: 'Use available, loading, unavailable, or ineligible.',
      },
    );
  }

  const reason = typeof availability.reason === 'string' && availability.reason
    ? availability.reason
    : 'No additional reason was provided';
  throw new RuntimeConfigError(
    `Codex runtime is ${availability.state}: ${reason}. ${errorInfo.action}`,
    {
      code: errorInfo.code,
      runtime: 'codex',
      availabilityState: availability.state,
      reason,
      action: errorInfo.action,
    },
  );
}

function invalidConfigValue(label, value, source, code = 'RUNTIME_CONFIG_VALUE_INVALID') {
  return new RuntimeConfigError(
    `${label} at ${source ?? 'unknown'} scope must be a bounded string.`,
    {
      code,
      source,
      value: (
        typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean'
      ) ? value : null,
      runtime: label.startsWith('Codex') ? 'codex' : null,
    },
  );
}

function requireConfigString(
  value,
  label,
  source,
  missingCode = 'RUNTIME_CONFIG_VALUE_INVALID',
) {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > MAX_CONFIG_VALUE_LENGTH
  ) {
    const code = value == null || value === ''
      ? missingCode
      : 'RUNTIME_CONFIG_VALUE_INVALID';
    throw invalidConfigValue(label, value, source, code);
  }
  return value;
}

function optionalConfigString(value, label, source) {
  if (value == null) return null;
  return requireConfigString(value, label, source);
}

function stableRuntimeConfigIdentity(fields) {
  const dynamicSettings = fields.runtime === 'codex' || fields.runtime === 'agy';
  const model = dynamicSettings ? null : fields.model;
  const effort = dynamicSettings ? null : fields.effort;
  const canonical = JSON.stringify([
    fields.runtime,
    fields.backend,
    fields.sessionNamespace,
    fields.promptMode,
    fields.modelFamily,
    model,
    effort,
    fields.cwd,
    fields.agent,
    fields.spawnProfileId,
  ]);
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `runtime-config:v1:${digest}`;
}

module.exports = {
  createCodexRuntimeAvailability,
  processMatchesRuntime,
  requireAgyEnabled,
  requireCodexDispatchEnabled,
  requireCodexEnabled,
  RuntimeConfigError,
  resolveAgyEnabled,
  resolveAgyRuntimeCandidate,
  resolveCodexEnabled,
  resolveCodexRuntimeCandidate,
  resolveCodexRuntimeRequest,
  resolveRuntimeConfig,
  resolveRuntimeDescriptor,
};
