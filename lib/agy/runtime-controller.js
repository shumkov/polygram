'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const orchestraDefault = require('@shumkov/orchestra');
const {
  resolveAgyEnabled,
  resolveAgyRuntimeCandidate,
  requireAgyEnabled,
  resolveRuntimeDescriptor,
} = require('../runtime-config');
const { syncAgySharedWorkspace } = require('./shared-context');

const DEFAULT_CATALOG_MAX_AGE_MS = 15 * 60 * 1_000;
const DEFAULT_COMMAND_PATH = '/usr/local/bin:/usr/bin:/bin';

class AgyRuntimeControllerError extends Error {
  constructor(message, code, action = null, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'AgyRuntimeControllerError';
    this.code = code;
    this.action = action;
    if (options.replaySafe !== undefined) this.replaySafe = options.replaySafe;
    if (options.providerErrorCode !== undefined) this.providerErrorCode = options.providerErrorCode;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

function resolveAgyDeploymentConfig(config, { processEnv = process.env } = {}) {
  const agy = config?.agy;
  if (!agy || typeof agy !== 'object' || Array.isArray(agy)) {
    throw new AgyRuntimeControllerError(
      'Top-level agy configuration is missing.',
      'AGY_BACKEND_NOT_CONFIGURED',
      'Add a top-level "agy" block in config.json.',
    );
  }
  const binary = typeof agy.binary === 'string' && agy.binary.trim()
    ? agy.binary.trim()
    : null;
  if (!binary || !path.isAbsolute(binary)) {
    throw new AgyRuntimeControllerError(
      'agy.binary must be a canonical absolute path.',
      'AGY_BACKEND_NOT_CONFIGURED',
      'Set agy.binary to the absolute path of the agy executable.',
    );
  }
  const home = typeof agy.home === 'string' && agy.home.trim()
    ? agy.home.trim()
    : path.join(processEnv.HOME || os.homedir(), '.agy-polygram');
  const appDataDir = typeof agy.appDataDir === 'string' && agy.appDataDir.trim()
    ? agy.appDataDir.trim()
    : 'polygram-agy';
  const commandPath = typeof agy.commandPath === 'string' && agy.commandPath.trim()
    ? agy.commandPath.trim()
    : DEFAULT_COMMAND_PATH;
  const maxSessions = Number.isSafeInteger(agy.maxSessions) && agy.maxSessions >= 1
    ? agy.maxSessions
    : 4;
  const disableTelemetry = agy.disableTelemetry !== false;
  const shareUserConfig = agy.shareUserConfig !== false;
  const shareMemory = agy.shareMemory !== false;
  const skillsDir = typeof agy.skillsDir === 'string' && agy.skillsDir.trim()
    ? agy.skillsDir.trim()
    : null;
  const rulesFile = typeof agy.rulesFile === 'string' && agy.rulesFile.trim()
    ? agy.rulesFile.trim()
    : null;
  const daemonSecretRoots = Array.isArray(agy.daemonSecretRoots)
    ? agy.daemonSecretRoots.filter((r) => typeof r === 'string' && r.trim().length > 0)
    : [];
  return Object.freeze({
    binary,
    home,
    appDataDir,
    commandPath,
    maxSessions,
    disableTelemetry,
    shareUserConfig,
    shareMemory,
    skillsDir,
    rulesFile,
    daemonSecretRoots: Object.freeze(daemonSecretRoots),
  });
}

function clampModelAndEffort(catalogModels, requestedModel, requestedEffort) {
  if (!Array.isArray(catalogModels) || catalogModels.length === 0) {
    return { model: requestedModel, effort: requestedEffort ?? null, modelEntry: null };
  }
  const exact = catalogModels.find((m) => m.model === requestedModel);
  const chosen = exact || catalogModels[0];
  const supported = Array.isArray(chosen.supportedEfforts) ? chosen.supportedEfforts : [];
  if (supported.length === 0) {
    return { model: chosen.model, effort: null, modelEntry: chosen };
  }
  if (requestedEffort && supported.includes(requestedEffort)) {
    return { model: chosen.model, effort: requestedEffort, modelEntry: chosen };
  }
  return {
    model: chosen.model,
    effort: chosen.defaultEffort ?? supported[0] ?? null,
    modelEntry: chosen,
  };
}

function createAgyRuntimeController({
  config,
  processEnv = process.env,
  defaultDaemonSecretRoots = [],
  preflightFn = orchestraDefault.preflightAgyRuntime,
  clientFactory = null,
  catalogMaxAgeMs = DEFAULT_CATALOG_MAX_AGE_MS,
  now = Date.now,
  logger = console,
} = {}) {
  let cachedReceipt = null;
  let lastError = null;
  let state = 'uninitialized'; // uninitialized | available | unavailable
  let inFlightPreflight = null;

  function resolveProbeCwd() {
    const chats = config?.chats || {};
    for (const chat of Object.values(chats)) {
      if (typeof chat?.cwd === 'string' && chat.cwd && fs.existsSync(chat.cwd)) {
        return chat.cwd;
      }
      if (chat?.topics && typeof chat.topics === 'object') {
        for (const topic of Object.values(chat.topics)) {
          if (topic && typeof topic === 'object' && typeof topic.cwd === 'string' && fs.existsSync(topic.cwd)) {
            return topic.cwd;
          }
        }
      }
    }
    if (typeof config?.defaults?.cwd === 'string' && fs.existsSync(config.defaults.cwd)) {
      return config.defaults.cwd;
    }
    return process.cwd();
  }

  function isCacheFresh() {
    if (!cachedReceipt) return false;
    return (now() - cachedReceipt.checkedAt) < catalogMaxAgeMs;
  }

  async function runPreflight({ cwd = null, forceFresh = false } = {}) {
    if (!forceFresh && isCacheFresh()) {
      return cachedReceipt;
    }
    if (inFlightPreflight) {
      return inFlightPreflight;
    }
    const deployment = resolveAgyDeploymentConfig(config, { processEnv });
    const probeCwd = cwd || resolveProbeCwd();
    const run = (async () => {
      try {
        const receipt = await preflightFn({
          binary: deployment.binary,
          home: deployment.home,
          appDataDir: deployment.appDataDir,
          commandPath: deployment.commandPath,
          cwd: probeCwd,
          disableTelemetry: deployment.disableTelemetry,
          sourceEnv: processEnv,
          clientFactory,
          logger,
        });
        syncAgySharedWorkspace(deployment.home, {
          childHome: processEnv.HOME || os.homedir(),
          skillsDir: deployment.skillsDir,
          rulesFile: deployment.rulesFile,
          shareUserConfig: deployment.shareUserConfig,
          logger,
        });
        cachedReceipt = receipt;
        lastError = null;
        state = 'available';
        return receipt;
      } catch (err) {
        cachedReceipt = null;
        lastError = err;
        state = 'unavailable';
        throw err;
      } finally {
        if (inFlightPreflight === run) {
          inFlightPreflight = null;
        }
      }
    })();
    inFlightPreflight = run;
    return run;
  }

  async function initialize() {
    if (!config?.agy || typeof config.agy !== 'object') {
      state = 'unavailable';
      return { ok: false, state, reason: 'not-configured' };
    }
    try {
      const receipt = await runPreflight({ forceFresh: true });
      return { ok: true, state: 'available', receipt };
    } catch (err) {
      logger?.warn?.(`[agy] boot preflight unavailable (${err?.code || 'ERR'}): ${err?.message || err}`);
      return { ok: false, state: 'unavailable', error: err };
    }
  }

  async function probeAuth({ forceFresh = true } = {}) {
    try {
      const receipt = await runPreflight({ forceFresh });
      return {
        ok: true,
        tierId: receipt.tier?.id || null,
        tierName: receipt.tier?.name || null,
        version: receipt.version || null,
        modelsCount: receipt.models?.length || 0,
      };
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'AGY_PREFLIGHT_FAILED',
        reason: err?.code === 'AGY_KEYRING_UNAVAILABLE'
          ? 'keyring_unavailable'
          : (err?.code === 'AGY_AUTH_REQUIRED' ? 'authentication_failed' : 'preflight_failed'),
        message: err?.message || String(err),
      };
    }
  }

  function invalidateCache(err = null) {
    cachedReceipt = null;
    if (err) {
      lastError = err;
      if (
        err.code === 'AGY_AUTH_REQUIRED'
        || err.code === 'AGY_KEYRING_UNAVAILABLE'
        || err.code === 'AGY_NON_SUBSCRIPTION_AUTH'
      ) {
        state = 'unavailable';
      }
    }
  }

  function isAvailable() {
    return state === 'available' && cachedReceipt !== null;
  }

  function getCachedReceipt() {
    return cachedReceipt;
  }

  function getStatus() {
    return {
      state,
      available: isAvailable(),
      version: cachedReceipt?.version || null,
      tier: cachedReceipt?.tier || null,
      modelsCount: cachedReceipt?.models?.length || 0,
      lastErrorCode: lastError?.code || null,
    };
  }

  function mergedSecretRoots() {
    const deployment = resolveAgyDeploymentConfig(config, { processEnv });
    const homeDir = processEnv.HOME || os.homedir();
    const userGeminiDir = path.join(homeDir, '.gemini');
    return [...new Set([
      ...defaultDaemonSecretRoots,
      ...deployment.daemonSecretRoots,
      userGeminiDir,
    ])];
  }

  async function prepareSession({
    chatId,
    threadId = null,
    defaultPm = 'sdk',
    runtimeOverride = null,
  } = {}) {
    requireAgyEnabled(config, chatId, threadId);
    const deployment = resolveAgyDeploymentConfig(config, { processEnv });
    const candidate = resolveAgyRuntimeCandidate({
      config,
      chatId,
      threadId,
      defaultPm,
      runtimeOverride,
      logger,
    });
    const receipt = await runPreflight({ cwd: candidate.cwd });
    const clamped = clampModelAndEffort(receipt.models, candidate.model, candidate.effort);
    return Object.freeze({
      runtime: 'agy',
      backend: 'agy',
      deployment,
      receipt,
      runtimeConfig: Object.freeze({
        ...candidate,
        model: clamped.model,
        effort: clamped.effort,
      }),
      daemonSecretRoots: Object.freeze(mergedSecretRoots()),
    });
  }

  async function resolveCandidateRuntimeView({
    chatId,
    threadId = null,
    defaultPm = 'sdk',
    runtimeOverride = 'agy',
  } = {}) {
    const agyEnabled = resolveAgyEnabled(config, chatId, threadId);
    if (!agyEnabled) {
      return Object.freeze({
        runtime: 'agy',
        backend: 'agy',
        agyEnabled: false,
        codexEnabled: resolveRuntimeDescriptor({ config, chatId, threadId, defaultPm }).codexEnabled,
        available: false,
        unavailableReason: 'AGY is disabled or approval posture is incompatible for this chat',
        models: [],
        efforts: [],
        model: null,
        effort: null,
        tier: null,
      });
    }
    try {
      const prepared = await prepareSession({
        chatId,
        threadId,
        defaultPm,
        runtimeOverride,
      });
      const entry = prepared.receipt.models.find((m) => m.model === prepared.runtimeConfig.model) || null;
      return Object.freeze({
        runtime: 'agy',
        backend: 'agy',
        agyEnabled: true,
        codexEnabled: resolveRuntimeDescriptor({ config, chatId, threadId, defaultPm }).codexEnabled,
        available: true,
        unavailableReason: null,
        models: prepared.receipt.models,
        efforts: entry?.supportedEfforts || [],
        model: prepared.runtimeConfig.model,
        effort: prepared.runtimeConfig.effort,
        tier: prepared.receipt.tier,
        version: prepared.receipt.version,
      });
    } catch (err) {
      return Object.freeze({
        runtime: 'agy',
        backend: 'agy',
        agyEnabled: true,
        codexEnabled: resolveRuntimeDescriptor({ config, chatId, threadId, defaultPm }).codexEnabled,
        available: false,
        unavailableReason: err?.code || err?.message || 'AGY unavailable',
        models: cachedReceipt?.models || [],
        efforts: [],
        model: null,
        effort: null,
        tier: cachedReceipt?.tier || null,
      });
    }
  }

  async function resolveRuntimeView(opts = {}) {
    return resolveCandidateRuntimeView({ ...opts, runtimeOverride: opts.runtimeOverride ?? 'agy' });
  }

  return {
    initialize,
    probeAuth,
    invalidateCache,
    isAvailable,
    getCachedReceipt,
    getStatus,
    prepareSession,
    resolveRuntimeView,
    resolveCandidateRuntimeView,
    resolveDeploymentConfig: () => resolveAgyDeploymentConfig(config, { processEnv }),
  };
}

module.exports = {
  AgyRuntimeControllerError,
  clampModelAndEffort,
  createAgyRuntimeController,
  resolveAgyDeploymentConfig,
};
