/**
 * Config card UI builders — inline keyboard + descriptive body
 * shown above it. Used by polygram's /config slash command and
 * the runtime/model/effort callback re-render paths
 * (lib/handlers/config-callback.js).
 *
 * Pure functions (no DB / fs). `formatConfigInfoText` is factory-wrapped
 * only so a caller can supply the async runtime-view resolver; the
 * keyboard builder is a top-level export.
 *
 * MODEL_VERSIONS_DESC bumps with each Claude release — see polygram's
 * release notes for the verification step (`claude --model <alias>`
 * + check the system:init event's `model` field). Surfaced by the
 * /model reply, not by the card.
 */

'use strict';

const MODEL_OPTIONS = ['opus', 'sonnet', 'haiku'];
const EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_MODEL_OPTIONS = Object.freeze([
  Object.freeze({ model: 'gpt-6-astra', label: 'Astra' }),
  Object.freeze({ model: 'gpt-5.6-sol', label: 'Sol' }),
  Object.freeze({ model: 'gpt-5.6-terra', label: 'Terra' }),
  Object.freeze({ model: 'gpt-5.6-luna', label: 'Luna' }),
]);
// Which runtimes the card offers. The sdk backend stays fully supported in
// code and config files — it is per-token and nobody picks it from a chat, so
// it has no button. Codex is filtered below unless enabled for the current
// scope. A chat configured on sdk simply shows no ✓ on this row.
const RUNTIME_OPTIONS = Object.freeze([
  Object.freeze({ backend: 'cli', label: 'Claude' }),
  Object.freeze({ backend: 'codex', label: 'Codex' }),
  Object.freeze({ backend: 'agy', label: 'AGY' }),
]);

const AGY_MODEL_SHORT_LABELS = Object.freeze({
  'gemini-4-neon': 'Neon',
  'gemini-4-carbon': 'Carbon',
  'gemini-4-hydrogen': 'Hydrogen',
  'gemini-pro-orchestrator-neon': 'Orch Neon',
  'gemini-pro-orchestrator': 'Orch Carbon',
  'gemini-pro-orchestrator-argon': 'Orch Argon',
  'claude-opus-5-5': 'Opus 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
});

function isCodexRuntimeView(runtimeView) {
  return runtimeView?.runtime === 'codex';
}

function isAgyRuntimeView(runtimeView) {
  return runtimeView?.runtime === 'agy';
}

function canonicalRuntimeBackend(runtimeView) {
  const backend = runtimeView?.backend;
  if (backend === 'sdk' || backend === 'cli' || backend === 'codex' || backend === 'agy') {
    return backend;
  }
  if (backend === 'tmux' || backend === 'channels') return 'cli';
  if (
    runtimeView?.runtime === 'codex'
    || runtimeView?.runtime === 'agy'
    || runtimeView?.runtime === 'cli'
    || runtimeView?.runtime === 'sdk'
  ) {
    return runtimeView.runtime;
  }
  return 'sdk';
}

function getAgyCatalogModels(runtimeView) {
  if (!isAgyRuntimeView(runtimeView) || !Array.isArray(runtimeView.models)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const entry of runtimeView.models) {
    if (entry && typeof entry.model === 'string' && entry.model.length > 0 && !seen.has(entry.model)) {
      seen.add(entry.model);
      out.push(entry);
    }
  }
  return out;
}

function agyModelLabel(entryOrModel) {
  const model = typeof entryOrModel === 'string' ? entryOrModel : entryOrModel?.model;
  if (model && Object.hasOwn(AGY_MODEL_SHORT_LABELS, model)) {
    return AGY_MODEL_SHORT_LABELS[model];
  }
  if (typeof entryOrModel === 'object' && typeof entryOrModel?.name === 'string' && entryOrModel.name.length > 0) {
    return entryOrModel.name;
  }
  return model || '';
}

function getAgyCatalogEfforts(runtimeView, model = runtimeView?.model) {
  if (!isAgyRuntimeView(runtimeView)) return [];
  const modelEntry = getAgyCatalogModels(runtimeView).find((entry) => entry.model === model);
  if (modelEntry) {
    return uniqueStrings(modelEntry.supportedEfforts);
  }
  return model === runtimeView.model ? uniqueStrings(runtimeView.efforts) : [];
}

function resolveAgyEffortForModel(runtimeView, model, currentEffort) {
  const modelEntry = getAgyCatalogModels(runtimeView).find((entry) => entry.model === model);
  if (!modelEntry) return { valid: false, effort: null };
  const supported = uniqueStrings(modelEntry.supportedEfforts);
  if (supported.length === 0) return { valid: true, effort: null };
  if (currentEffort && supported.includes(currentEffort)) {
    return { valid: true, effort: currentEffort };
  }
  const fallback = supported.includes(modelEntry.defaultEffort)
    ? modelEntry.defaultEffort
    : supported[0];
  return { valid: true, effort: fallback };
}

function uniqueStrings(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(
    (value) => typeof value === 'string' && value.length > 0,
  ))];
}

function getCodexCatalogModels(runtimeView) {
  if (!isCodexRuntimeView(runtimeView) || !Array.isArray(runtimeView.models)) {
    return [];
  }
  const catalogByModel = new Map();
  for (const entry of runtimeView.models) {
    if (entry && typeof entry.model === 'string' && entry.model.length > 0) {
      if (!catalogByModel.has(entry.model)) {
        catalogByModel.set(entry.model, entry);
      }
    }
  }
  return CODEX_MODEL_OPTIONS.flatMap(({ model }) => (
    catalogByModel.has(model) ? [catalogByModel.get(model)] : []
  ));
}

function codexModelLabel(model) {
  return CODEX_MODEL_OPTIONS.find((entry) => entry.model === model)?.label
    ?? model;
}

function hasCodexCatalogModels(runtimeView) {
  return isCodexRuntimeView(runtimeView)
    && Array.isArray(runtimeView.models)
    && runtimeView.models.some(
      (entry) => typeof entry?.model === 'string' && entry.model.length > 0,
    );
}

function getCodexCatalogEfforts(runtimeView, model = runtimeView?.model) {
  if (!isCodexRuntimeView(runtimeView)) return [];
  const catalogEfforts = uniqueStrings(runtimeView.efforts);
  const modelEntry = getCodexCatalogModels(runtimeView)
    .find((entry) => entry.model === model);
  const modelEfforts = uniqueStrings(modelEntry?.supportedReasoningEfforts);
  if (modelEntry) return modelEfforts;
  return model === runtimeView.model ? catalogEfforts : [];
}

function resolveCodexEffortForModel(runtimeView, model, currentEffort) {
  const modelEntry = getCodexCatalogModels(runtimeView)
    .find((entry) => entry.model === model);
  if (!modelEntry) return null;
  const supported = uniqueStrings(modelEntry.supportedReasoningEfforts);
  if (supported.includes(currentEffort)) return currentEffort;
  return supported.includes(modelEntry.defaultReasoningEffort)
    ? modelEntry.defaultReasoningEffort
    : null;
}

function formatSettingsPair(settings) {
  if (!settings || typeof settings.model !== 'string') {
    return null;
  }
  return typeof settings.effort === 'string' && settings.effort.length > 0
    ? `${settings.model}/${settings.effort}`
    : settings.model;
}

function formatCodexSettingsOutcome(result) {
  const next = formatSettingsPair(result?.nextTurn);
  switch (result?.outcome) {
    case 'updated-live': {
      const current = formatSettingsPair(result.currentTurn);
      return current
        ? ` — current turn ${current} unchanged; next turn ${next}`
        : ' — selected for next turn';
    }
    case 'not-loaded':
      return " — selected for this chat's next session";
    case 'daemon-busy':
      return ' — selected; this chat is not loaded; its next message may be busy';
    case 'unavailable':
      return ' — selected durably, but the current process did not accept it'
        + (result.reason ? ` (${result.reason})` : '');
    case 'live-status-unknown':
      return ' — selected durably; live status is unknown';
    default:
      return ' — selected durably; live status is unknown';
  }
}

function withCodexSettingsOutcome(runtimeView, result) {
  if (!isCodexRuntimeView(runtimeView) && !isAgyRuntimeView(runtimeView)) return runtimeView;
  const desiredSettings = result?.nextTurn ?? runtimeView.desiredSettings ?? {
    model: runtimeView.model,
    effort: runtimeView.effort,
  };
  let processStatus = runtimeView.processStatus;
  let activeTurnSettings = runtimeView.activeTurnSettings ?? null;
  let nextTurnSettings = runtimeView.nextTurnSettings ?? null;
  let unavailableReason = runtimeView.unavailableReason ?? null;
  switch (result?.outcome) {
    case 'updated-live':
      processStatus = 'loaded';
      activeTurnSettings = result.currentTurn ?? null;
      nextTurnSettings = result.nextTurn ?? null;
      unavailableReason = null;
      break;
    case 'not-loaded':
    case 'daemon-busy':
      processStatus = result.outcome;
      activeTurnSettings = null;
      nextTurnSettings = null;
      break;
    case 'unavailable':
      processStatus = 'unavailable';
      unavailableReason = result.reason ?? null;
      break;
    case 'live-status-unknown':
      processStatus = 'unknown';
      break;
    default:
      break;
  }
  return Object.freeze({
    ...runtimeView,
    model: desiredSettings.model,
    effort: desiredSettings.effort,
    desiredSettings: Object.freeze({ ...desiredSettings }),
    activeTurnSettings,
    nextTurnSettings,
    processStatus,
    unavailableReason,
  });
}

function configuredRuntimeValue(
  chatConfig,
  topicConfig,
  runtimeView,
  setting,
) {
  const codex = isCodexRuntimeView(runtimeView);
  const agy = isAgyRuntimeView(runtimeView);
  const field = codex
    ? (setting === 'model' ? 'codexModel' : 'codexEffort')
    : agy
      ? (setting === 'model' ? 'agyModel' : 'agyEffort')
      : setting;
  return (
    (topicConfig && topicConfig[field])
    || chatConfig[field]
    || ((codex || agy) ? runtimeView[setting] : null)
  );
}

// Runtime callers pass the value resolved from the full config hierarchy.
// Direct callers may omit it and retain the local topic/chat behavior.
function resolveDisplayRichText(chatConfig, topicConfig, effectiveRichText) {
  if (typeof effectiveRichText === 'boolean') return effectiveRichText;
  const pick = (v) => (typeof v === 'boolean' ? v : undefined);
  return pick(topicConfig?.richText)
    ?? pick(chatConfig?.richText)
    ?? false;
}

// Mirrors what `claude --model <alias>` resolves to. Display only —
// polygram passes the alias (opus / sonnet / haiku) and lets claude
// resolve. Bump on Claude release.
const MODEL_VERSIONS_DESC = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-4-6',
  haiku: 'claude-haiku-4-5',
};

/**
 * Build the inline keyboard for /model + /effort.
 *   show = 'model' | 'effort' | 'all'
 * The current value gets a ✓ prefix. `topicConfig` (per-topic overrides, or
 * null for the chat-level card) wins over chatConfig so the ✓ matches what a
 * topic actually runs — mirrors the spawn-path precedence (topic > chat).
 */
function buildConfigKeyboard(
  chatConfig,
  show = 'all',
  topicConfig = null,
  effectiveRichText,
  runtimeView = null,
) {
  const codex = isCodexRuntimeView(runtimeView);
  const agy = isAgyRuntimeView(runtimeView);
  const model = configuredRuntimeValue(
    chatConfig,
    topicConfig,
    runtimeView,
    'model',
  );
  const effort = configuredRuntimeValue(
    chatConfig,
    topicConfig,
    runtimeView,
    'effort',
  );
  const modelOptions = codex
    ? getCodexCatalogModels(runtimeView)
    : agy
      ? getAgyCatalogModels(runtimeView)
      : MODEL_OPTIONS.map((value) => ({ model: value, displayName: value }));
  const effortOptions = codex
    ? getCodexCatalogEfforts(runtimeView, model)
    : agy
      ? getAgyCatalogEfforts(runtimeView, model)
      : EFFORT_OPTIONS;
  const rows = [];
  if (show === 'all') {
    const currentBackend = canonicalRuntimeBackend(runtimeView);
    rows.push(RUNTIME_OPTIONS
      .filter(({ backend }) => {
        if (backend === 'codex') return runtimeView?.codexEnabled === true;
        if (backend === 'agy') return runtimeView?.agyEnabled === true;
        return true;
      })
      .map(({ backend, label }) => ({
        text: backend === currentBackend ? `✓ ${label}` : label,
        callback_data: `cfg:runtime:${backend}`,
      })));
  }
  if ((show === 'model' || show === 'all') && modelOptions.length > 0) {
    const buttons = modelOptions.map((entry) => {
      let label = entry.model;
      if (codex) {
        label = codexModelLabel(entry.model);
      } else if (agy) {
        label = agyModelLabel(entry);
      } else if (
        typeof entry.displayName === 'string'
        && entry.displayName.length > 0
      ) {
        label = entry.displayName;
      }
      return {
        text: entry.model === model ? `✓ ${label}` : label,
        callback_data: `cfg:model:${entry.model}`,
      };
    });
    const perRow = agy ? 4 : buttons.length;
    for (let i = 0; i < buttons.length; i += perRow) {
      rows.push(buttons.slice(i, i + perRow));
    }
  }
  if ((show === 'effort' || show === 'all') && effortOptions.length > 0) {
    rows.push(effortOptions.map((e) => ({
      text: e === effort ? `✓ ${e}` : e,
      callback_data: `cfg:effort:${e}`,
    })));
  }
  // Rich text is a boolean toggle on the full config card. Model-only
  // and effort-only cards keep their focused layouts.
  if (show === 'all') {
    const on = resolveDisplayRichText(chatConfig, topicConfig, effectiveRichText);
    rows.push([{
      text: on ? '✓ Rich text: on' : 'Rich text: off',
      callback_data: `cfg:richtext:${on ? 'off' : 'on'}`,
    }]);
  }
  return { inline_keyboard: rows };
}

/**
 * Factory for the card-body formatter.
 *
 * @param {object} [deps]
 * @param {(ctx: {sessionKey: string, chatId: string, threadId: ?string}) => object} [deps.resolveRuntimeView]
 *   — resolves the runtime view for callers that don't pass one; the view
 *   decides which runtime's help sections the card carries.
 */
function createFormatConfigInfoText({
  resolveRuntimeView = null,
} = {}) {
  function formatWithRuntimeView(
    chatConfig,
    show,
    sessionKey,
    topicConfig,
    effectiveRichText,
    runtimeView,
  ) {
    const codex = isCodexRuntimeView(runtimeView);
    const agy = isAgyRuntimeView(runtimeView);
    const codexModels = codex ? getCodexCatalogModels(runtimeView) : [];
    const codexModel = codex
      ? configuredRuntimeValue(chatConfig, topicConfig, runtimeView, 'model')
      : null;
    const codexEfforts = codex
      ? getCodexCatalogEfforts(runtimeView, codexModel)
      : [];
    const agyModels = agy ? getAgyCatalogModels(runtimeView) : [];
    const agyModel = agy
      ? configuredRuntimeValue(chatConfig, topicConfig, runtimeView, 'model')
      : null;
    const agyEfforts = agy
      ? getAgyCatalogEfforts(runtimeView, agyModel)
      : [];

    const modelHelp = codex
      ? codexModels.length > 0 ? [
        '',
        '**Models**',
        ...codexModels.map(
          (entry) => `• **${codexModelLabel(entry.model)}** — ${entry.model}`,
        ),
      ].join('\n') : [
        '',
        '**Models**',
        hasCodexCatalogModels(runtimeView)
          ? 'Sol, Terra, and Luna are unavailable for this account.'
          : 'Models are unavailable until Codex preflight succeeds.',
      ].join('\n')
      : agy
        ? agyModels.length > 0 ? [
          '',
          '**Models**',
          ...agyModels.map(
            (entry) => `• **${agyModelLabel(entry)}** — ${entry.model}`,
          ),
        ].join('\n') : [
          '',
          '**Models**',
          'Models are unavailable until AGY preflight succeeds.',
        ].join('\n')
        : [
          '',
          '**Models**',
          '🧠 **opus** — deepest reasoning',
          '🤖 **sonnet** — balanced default',
          '⚡ **haiku** — fastest',
        ].join('\n');

    const effortHelp = codex
      ? codexEfforts.length > 0 ? [
        '',
        `**Effort for ${codexModelLabel(codexModel)}**`,
        codexEfforts.map((value) => `**${value}**`).join(' · '),
        'Changes apply on the next turn; an active turn is unchanged.',
      ].join('\n') : [
        '',
        '**Effort**',
        'Effort options are unavailable until Codex preflight succeeds.',
      ].join('\n')
      : agy
        ? agyEfforts.length > 0 ? [
          '',
          `**Thinking level for ${agyModelLabel(agyModel)}**`,
          agyEfforts.map((value) => `**${value}**`).join(' · '),
          'Changes apply live when idle, or on the next turn.',
        ].join('\n') : [
          '',
          '**Thinking level**',
          agyModels.length > 0
            ? `Thinking level is not adjustable for ${agyModelLabel(agyModel) || 'this model'}.`
            : 'Thinking levels are unavailable until AGY preflight succeeds.',
        ].join('\n')
        : [
          '',
          '**Effort**',
          '**low** · **medium** · **high** · **xhigh** · **max**',
          'Higher values allow more reasoning when needed.',
        ].join('\n');

    const providerName = (p) => (p === 'codex' ? 'Codex' : p === 'agy' ? 'AGY' : 'Claude');
    let body = '⚙️ Settings';
    if (runtimeView?.isFallbackActive) {
      const activeName = providerName(runtimeView.effectiveProvider);
      const configuredName = providerName(runtimeView.configuredProvider);
      body += `\n\n⚡ Active via fallback: ${activeName} (configured: ${configuredName})`;
    }
    if (show === 'all' && !codex && !agy) {
      const window = runtimeView?.autoCompactWindow;
      body += `\n\nAuto-compact window: ${window == null ? 'auto' : `${window / 1000}k`}`;
      body += `\nPrompt cache TTL: ${runtimeView?.promptCacheTtl ?? 'auto'}`;
    }
    if (codex) {
      body += '\n\n_Codex uses CLIProxy with service-user filesystem access, command network and web search. No product MCP tools '
        + 'or interactive approvals. Detached/background servers are unsupported '
        + 'and may survive hard runtime loss. '
        + 'Native goals are currently disabled._';
    }
    if (agy) {
      const tierLine = runtimeView?.tier?.name ? `Plan: **${runtimeView.tier.name}**\n` : '';
      body += `\n\n${tierLine}_AGY runs Antigravity ACP with your Google subscription and trusted workspace/command permissions (no interactive approvals)._`;
    }
    if (show === 'model' || show === 'all') body += '\n' + modelHelp;
    if (show === 'effort' || show === 'all') body += '\n' + effortHelp;
    return body;
  }

  return function formatConfigInfoText(
    chatConfig,
    show,
    sessionKey,
    topicConfig = null,
    effectiveRichText,
    runtimeView = null,
  ) {
    if (typeof resolveRuntimeView !== 'function' || runtimeView != null) {
      return formatWithRuntimeView(
        chatConfig,
        show,
        sessionKey,
        topicConfig,
        effectiveRichText,
        runtimeView,
      );
    }
    const separator = String(sessionKey).indexOf(':');
    const chatId = separator < 0
      ? String(sessionKey)
      : String(sessionKey).slice(0, separator);
    const threadId = separator < 0
      ? null
      : String(sessionKey).slice(separator + 1) || null;
    return Promise.resolve(resolveRuntimeView({
      sessionKey,
      chatId,
      threadId,
    })).then((resolvedView) => formatWithRuntimeView(
      chatConfig,
      show,
      sessionKey,
      topicConfig,
      effectiveRichText,
      resolvedView,
    ));
  };
}

module.exports = {
  buildConfigKeyboard,
  createFormatConfigInfoText,
  RUNTIME_OPTIONS,
  MODEL_OPTIONS,
  EFFORT_OPTIONS,
  MODEL_VERSIONS_DESC,
  configuredRuntimeValue,
  getAgyCatalogEfforts,
  getAgyCatalogModels,
  getCodexCatalogEfforts,
  getCodexCatalogModels,
  isAgyRuntimeView,
  isCodexRuntimeView,
  agyModelLabel,
  formatCodexSettingsOutcome,
  resolveAgyEffortForModel,
  resolveCodexEffortForModel,
  withCodexSettingsOutcome,
};
