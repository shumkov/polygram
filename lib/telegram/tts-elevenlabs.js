/**
 * ElevenLabs text-to-speech provider for voice-note replies.
 *
 * One request per voice reply: POST /v1/text-to-speech/{voiceId} with the
 * text and model, MP3 back. tts.js normalizes the MP3 to OGG/Opus.
 *
 * No language_code is sent. Conversations mix Russian and English, often in
 * one sentence, and the multilingual models detect the language from the
 * text; a fixed code would force one language's pronunciation on the other.
 *
 * The provider boundary (see tts.js) holds here: this module never sees the
 * API key. `request` adds it as the `xi-api-key` header, refuses redirects
 * and runs under the synthesis deadline.
 *
 * Must not require tts.js: tts.js requires this module for its registry.
 */

'use strict';

const API_BASE = 'https://api.elevenlabs.io/v1/text-to-speech';
// "George": a warm male narration voice that reads both Russian and English.
const DEFAULT_VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
const DEFAULT_MODEL = 'eleven_flash_v2_5';
// 64 kbps is plenty for speech that is re-encoded to 32 kbps Opus anyway.
const OUTPUT_FORMAT = 'mp3_44100_64';

const VOICE_ID_RE = /^[A-Za-z0-9]{1,64}$/;
const MODEL_RE = /^[a-z0-9_.-]{1,64}$/i;
const ERROR_CODE_RE = /^[a-z0-9_.-]{1,64}$/i;
// The provider's error codes for an account out of characters or credits.
// Rate limiting (429 too_many_concurrent_requests, system_busy) is not a
// quota problem and keeps its http-429 code.
const QUOTA_CODES = new Set(['quota_exceeded', 'insufficient_credits', 'insufficient_quota']);

function providerError(code) {
  return Object.assign(new Error(`tts ${code}`), { code });
}

/**
 * The error code from an ElevenLabs error body, or null. Only the code is
 * read: `detail.status` in the long-standing shape, `detail.code` in the
 * newer one. The message is never looked at.
 */
function errorCodeOf(body) {
  const detail = body?.detail;
  if (!detail || typeof detail !== 'object') return null;
  for (const value of [detail.status, detail.code]) {
    if (typeof value === 'string' && ERROR_CODE_RE.test(value)) return value.toLowerCase();
  }
  return null;
}

function isQuotaError(status, body) {
  return QUOTA_CODES.has(errorCodeOf(body));
}

/**
 * @param {string} text  speech text
 * @param {{ voiceId?: string, model?: string }} cfg  the voice.reply block without apiKeyFile
 * @param {{ request: Function }} io
 * @returns {Promise<{ audio: Buffer, format: 'mp3' }>}
 */
async function synthesizeRaw(text, cfg = {}, { request }) {
  const voiceId = cfg.voiceId ?? DEFAULT_VOICE_ID;
  const model = cfg.model ?? DEFAULT_MODEL;
  if (typeof voiceId !== 'string' || !VOICE_ID_RE.test(voiceId)) throw providerError('not-configured');
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw providerError('not-configured');

  const res = await request(`${API_BASE}/${voiceId}?output_format=${OUTPUT_FORMAT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: model }),
    auth: { header: 'xi-api-key' },
    isQuotaError,
  });
  const type = res.headers?.get?.('content-type') || '';
  if (type && !/^audio\//i.test(type)) throw providerError('bad-response');
  return { audio: Buffer.from(await res.arrayBuffer()), format: 'mp3' };
}

module.exports = {
  synthesizeRaw,
  isQuotaError,
  errorCodeOf,
  DEFAULT_VOICE_ID,
  DEFAULT_MODEL,
  OUTPUT_FORMAT,
};
