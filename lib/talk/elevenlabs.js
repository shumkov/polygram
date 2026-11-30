/**
 * ElevenLabs conversation tokens for the Mini App.
 *
 * The agent is private (auth on), so the page cannot start a session by
 * agent id alone: the talk service asks ElevenLabs for a short-lived WebRTC
 * conversation token with its key and hands only the token to the page.
 *
 * The key is read from its file on each request (rotation needs no
 * restart), goes only into the `xi-api-key` header, and the request refuses
 * redirects, so the key is never sent anywhere but api.elevenlabs.io. Error
 * bodies are not read: they are not needed, and are never logged.
 */

'use strict';

const fs = require('fs');

const TOKEN_URL = 'https://api.elevenlabs.io/v1/convai/conversation/token';
const AGENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_SHAPE = /^[\x21-\x7E]{8,512}$/;
const MAX_TOKEN_CHARS = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function providerError(code) {
  return Object.assign(new Error(`elevenlabs: ${code}`), { code });
}

function readApiKey(apiKeyFile, readFile) {
  let raw;
  try { raw = String(readFile(apiKeyFile, 'utf8')); } catch { throw providerError('ELEVENLABS_NOT_CONFIGURED'); }
  const key = raw.trim();
  if (!KEY_SHAPE.test(key)) throw providerError('ELEVENLABS_NOT_CONFIGURED');
  return key;
}

/**
 * @param {object} opts
 * @param {string} opts.agentId
 * @param {string} opts.apiKeyFile
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.readFile]
 * @param {number} [opts.timeoutMs]
 */
function createConversationTokenMinter({
  agentId, apiKeyFile, fetchImpl = globalThis.fetch, readFile = fs.readFileSync, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) throw new TypeError('ElevenLabs agent id is missing or malformed');
  if (typeof apiKeyFile !== 'string' || !apiKeyFile) throw new TypeError('ElevenLabs key file is not configured');

  /** @returns {Promise<string>} the conversation token */
  async function mint() {
    const key = readApiKey(apiKeyFile, readFile);
    const url = new URL(TOKEN_URL);
    url.searchParams.set('agent_id', agentId);
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'xi-api-key': key, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw providerError(err?.name === 'TimeoutError' ? 'ELEVENLABS_TIMEOUT' : 'ELEVENLABS_UNREACHABLE');
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      throw providerError(`ELEVENLABS_HTTP_${Number(res.status) || 0}`);
    }
    let body;
    try { body = await res.json(); } catch { throw providerError('ELEVENLABS_BAD_RESPONSE'); }
    const token = body?.token;
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_CHARS) throw providerError('ELEVENLABS_BAD_RESPONSE');
    return token;
  }

  return { mint };
}

module.exports = { createConversationTokenMinter, readApiKey, TOKEN_URL };
