/**
 * Which voice engine a call in a chat uses, and its settings.
 *
 *   voiceCallEngine   "elevenlabs" (default) | "openai"
 *   voiceCallOpenAI   { voice: "marin" }, for "openai"; idleTimeoutS below
 *   voiceCallSilenceEndS  600: a call ends by itself after that many seconds
 *                     with no words, no talker speech and no task pending
 *                     (60–3600; 0 never)
 *
 * Each is read from the chat, then the active bot, then `defaults`, the
 * first that sets it winning (field by field for voiceCallOpenAI). Topics
 * are not read: a call is opened only in a private chat. A value that is
 * set but not understood refuses the call, so a typo is reported instead
 * of silently giving the other engine.
 *
 * idleTimeoutS is GPT-Live's standby. Unset (null, the default), a call
 * waits for the caller's first words and then stays active until it ends:
 * a real WebRTC call without a wake policy heard nothing, and a paused
 * session drops a result appended to it (a long task's answer was never
 * spoken that way). 5–60 pauses inference (a lower rate) after that many
 * seconds without speech, and a result then waits for the caller's next
 * words. 0 sends no wake policy at all; not recommended.
 */

'use strict';

const ENGINES = Object.freeze(['elevenlabs', 'openai']);
const DEFAULT_ENGINE = 'elevenlabs';
const DEFAULT_VOICE = 'marin';
const DEFAULT_SILENCE_END_S = 600;
// GPT-Live's built-in voice names are lowercase words.
const VOICE = /^[a-z][a-z0-9_-]{0,63}$/;

function notConfigured(message) {
  return Object.assign(new Error(message), { code: 'VOICE_CALL_NOT_CONFIGURED' });
}

function tiers(config, chatId) {
  const chat = config?.chats?.[String(chatId)] || null;
  return [chat, config?.bot, config?.defaults].filter((tier) => tier && typeof tier === 'object');
}

function first(values) {
  return values.find((value) => value !== undefined);
}

/**
 * @param {object} config  the runtime config (config.bot is the active bot)
 * @param {string|number} chatId
 * @returns {{ engine: 'elevenlabs' } | { engine: 'openai', openai: { voice: string, idleTimeoutS: ?number } }}
 * @throws VOICE_CALL_NOT_CONFIGURED for a value that is set but invalid
 */
function resolveCallEngine(config, chatId) {
  const layers = tiers(config, chatId);
  const engine = first(layers.map((tier) => tier.voiceCallEngine)) ?? DEFAULT_ENGINE;
  if (!ENGINES.includes(engine)) {
    throw notConfigured(`voiceCallEngine must be one of ${ENGINES.join(', ')}`);
  }
  if (engine !== 'openai') return { engine };
  return { engine, openai: openaiSettings(layers) };
}

/**
 * A Google Meet bot always speaks with GPT-Live, in the place's call voice
 * (`voiceCallOpenAI`, whatever its `voiceCallEngine`).
 * @returns {{ engine: 'openai', openai: { voice: string, idleTimeoutS: ?number } }}
 */
function resolveMeetEngine(config, chatId) {
  return { engine: 'openai', openai: openaiSettings(tiers(config, chatId)) };
}

function openaiSettings(layers) {
  const settings = layers.map((tier) => tier.voiceCallOpenAI).filter((value) => value && typeof value === 'object');
  const voice = first(settings.map((s) => s.voice)) ?? DEFAULT_VOICE;
  if (typeof voice !== 'string' || !VOICE.test(voice)) {
    throw notConfigured('voiceCallOpenAI.voice must be a GPT-Live voice name such as marin');
  }
  const idleTimeoutS = first(settings.map((s) => s.idleTimeoutS)) ?? null;
  if (idleTimeoutS !== null && (!Number.isInteger(idleTimeoutS) || (idleTimeoutS !== 0 && (idleTimeoutS < 5 || idleTimeoutS > 60)))) {
    throw notConfigured('voiceCallOpenAI.idleTimeoutS must be a whole number from 5 to 60, 0, or null');
  }
  return { voice, idleTimeoutS };
}

/**
 * How long a call in the chat may be silent before it ends by itself.
 * @returns {number} seconds, 60–3600, or 0 when it never ends for silence
 * @throws VOICE_CALL_NOT_CONFIGURED for a value that is set but invalid
 */
function resolveSilenceEnd(config, chatId) {
  const value = first(tiers(config, chatId).map((tier) => tier.voiceCallSilenceEndS)) ?? DEFAULT_SILENCE_END_S;
  if (!Number.isInteger(value) || (value !== 0 && (value < 60 || value > 3600))) {
    throw notConfigured('voiceCallSilenceEndS must be a whole number of seconds from 60 to 3600, or 0');
  }
  return value;
}

module.exports = { resolveCallEngine, resolveMeetEngine, resolveSilenceEnd, ENGINES, DEFAULT_VOICE, DEFAULT_SILENCE_END_S };
