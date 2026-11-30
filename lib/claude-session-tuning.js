'use strict';

const TOKEN_MULTIPLIERS = { k: 1_000, m: 1_000_000 };

// undefined inherits from the next scope. An explicit "auto" resolves to null
// so the child can use Claude's default even if an outer scope set a value.
function parseAutoCompactWindow(raw, pathLabel) {
  if (raw == null) return undefined;
  let tokens = raw;
  if (typeof raw === 'string') {
    if (raw.trim().toLowerCase() === 'auto') return null;
    const match = /^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(raw);
    if (match) {
      const unit = match[2]?.toLowerCase();
      const multiplier = TOKEN_MULTIPLIERS[unit] ?? 1;
      tokens = Math.round(Number(match[1]) * multiplier);
    }
  }
  if (Number.isSafeInteger(tokens) && tokens >= 100_000 && tokens <= 1_000_000) return tokens;
  throw new TypeError(`${pathLabel} must be "auto" or 100000–1000000 tokens (e.g. "250k")`);
}

function parsePromptCacheTtl(raw, pathLabel) {
  if (raw == null) return undefined;
  if (typeof raw === 'string') {
    const ttl = raw.trim().toLowerCase();
    if (ttl === 'auto') return null;
    if (ttl === '5m' || ttl === '1h') return ttl;
  }
  throw new TypeError(`${pathLabel} must be "auto", "5m", or "1h"`);
}

function validateScope(scope, path) {
  if (!scope || typeof scope !== 'object') return;
  if (Object.hasOwn(scope, 'autoCompactWindow')) {
    parseAutoCompactWindow(scope.autoCompactWindow, `${path}.autoCompactWindow`);
  }
  if (Object.hasOwn(scope, 'promptCacheTtl')) {
    parsePromptCacheTtl(scope.promptCacheTtl, `${path}.promptCacheTtl`);
  }
}

function validateClaudeSessionTuningConfig(rawConfig, botName) {
  validateScope(rawConfig.defaults, 'defaults');
  validateScope(rawConfig.bot, 'bot');
  validateScope(rawConfig.bots?.[botName], `bots.${botName}`);
  for (const [id, chat] of Object.entries(rawConfig.chats || {})) {
    if (chat.bot !== botName) continue;
    const path = `chats.${id}`;
    validateScope(chat, path);
    for (const [tid, topic] of Object.entries(chat.topics || {})) {
      validateScope(topic, `${path}.topics.${tid}`);
    }
  }
}

function resolveClaudeSessionTuning(config, { chatId, threadId }) {
  const chat = config.chats?.[chatId];
  const hasTopic = threadId != null && chat?.isolateTopics === true
    && Object.hasOwn(chat.topics || {}, String(threadId));
  const topic = hasTopic ? chat.topics[threadId] : null;
  const scopes = [topic, chat, config.bot, config.defaults];
  function resolve(key, parse) {
    for (const scope of scopes) {
      if (scope && Object.hasOwn(scope, key)) {
        const parsed = parse(scope[key], key);
        if (parsed !== undefined) return parsed;
      }
    }
    return null;
  }
  return {
    autoCompactWindow: resolve('autoCompactWindow', parseAutoCompactWindow),
    promptCacheTtl: resolve('promptCacheTtl', parsePromptCacheTtl),
  };
}

module.exports = {
  parseAutoCompactWindow,
  parsePromptCacheTtl,
  validateClaudeSessionTuningConfig,
  resolveClaudeSessionTuning,
};
