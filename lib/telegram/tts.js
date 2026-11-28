/**
 * Text-to-speech for voice-note replies.
 *
 * `synthesize(text, opts)` asks a TTS provider for audio and normalizes it
 * with ffmpeg into what Telegram plays as a voice note: OGG/Opus, mono,
 * 48 kHz, about 32 kbps. It returns `{ oggPath, durationSec }`.
 *
 * Provider boundary. A provider is a module exporting
 *   synthesizeRaw(text, cfg, { request, signal }) →
 *     { audio: Buffer, format: 'pcm' | 'ogg' | 'mp3', sampleRate?, channels? }
 * registered by name in PROVIDERS. `pcm` is signed 16-bit little-endian and
 * needs `sampleRate`. The provider never sees the API key: `cfg` is the
 * config block without `apiKeyFile`, and `request` (see createRequest) adds
 * the key to the one header the provider names. That keeps the key out of
 * URLs, where undici network errors would echo it.
 *
 * Every failure throws an Error whose `code` is one of a closed set and whose
 * message is fixed text derived from the code, so neither a provider's
 * response body nor anything a provider put in an error message reaches logs
 * or events: `not-configured`, `timeout`, `quota-exhausted`, `http-<status>`,
 * `network`, `bad-response`, `empty`, `encode-failed`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Registered providers, by the name `voice.reply.provider` selects. A name
// that is not here leaves voice replies off.
const PROVIDERS = Object.freeze({
  elevenlabs: require('./tts-elevenlabs'),
});

const SYNTH_TIMEOUT_MS = 60_000;
const ENCODE_TIMEOUT_MS = 30_000;
const MAX_VOICE_SEC = 300;
const STDERR_CAP_BYTES = 2048;
const OPUS_RATE = 48_000;

const KEY_SHAPE = /^[\x21-\x7E]+$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const STATIC_CODES = new Set([
  'not-configured', 'timeout', 'quota-exhausted', 'network',
  'bad-response', 'empty', 'encode-failed',
]);
const INPUT_FORMATS = Object.freeze({
  pcm: { ext: 'raw' },
  mp3: { ext: 'mp3', args: ['-f', 'mp3'] },
  ogg: { ext: 'ogg', args: ['-f', 'ogg'] },
});

function isTtsErrorCode(code) {
  return typeof code === 'string' && (STATIC_CODES.has(code) || /^http-\d{3}$/.test(code));
}

function ttsError(code) {
  return Object.assign(new Error(`tts ${code}`), { code });
}

function isTimeout(err) {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError';
}

// Rebuild any failure as a closed-code error with a fixed message. A coded
// error from a provider keeps its code but not its message.
function normalizeError(err) {
  if (isTtsErrorCode(err?.code)) return ttsError(err.code);
  if (isTimeout(err)) return ttsError('timeout');
  if (err instanceof TypeError && err.cause) return ttsError('network');
  return ttsError('bad-response');
}

/**
 * The key is read on each call, trimmed, and must be one printable token: an
 * invalid header value would be echoed by undici into its error message.
 * There is no environment fallback, so a stray unrestricted key in the daemon
 * environment is never used in place of the dedicated one.
 */
function readApiKey(apiKeyFile) {
  if (typeof apiKeyFile !== 'string' || !apiKeyFile) throw ttsError('not-configured');
  let raw;
  try { raw = fs.readFileSync(apiKeyFile, 'utf8'); } catch { throw ttsError('not-configured'); }
  const key = raw.trim();
  if (!KEY_SHAPE.test(key)) throw ttsError('not-configured');
  return key;
}

/**
 * The only way a provider reaches the network. The key goes into the header
 * the provider names (`auth.header`, optionally prefixed by `auth.scheme`,
 * e.g. 'Bearer'), a URL that contains the key is refused before any request
 * is made, and redirects are refused (`network`).
 *
 * A non-2xx response throws `quota-exhausted` when the provider's
 * `isQuotaError(status, body)` says so, else `http-<status>`. The body is
 * parsed only for that check and never logged.
 */
function createRequest({ apiKey, fetchImpl, signal }) {
  return async function request(url, {
    method = 'POST', headers = {}, body, auth = {}, isQuotaError = null,
  } = {}) {
    if (typeof url !== 'string' || !url || url.includes(apiKey)) {
      throw new TypeError('tts provider request URL is invalid');
    }
    if (!HEADER_NAME.test(auth.header || '')) {
      throw new TypeError('tts provider must name the auth header');
    }
    const value = auth.scheme ? `${auth.scheme} ${apiKey}` : apiKey;
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { ...headers, [auth.header]: value },
        body,
        signal,
        // fetch forwards custom headers across origins on a redirect, so a
        // redirect would hand the key to whatever the Location names.
        redirect: 'error',
      });
    } catch (err) {
      if (isTimeout(err)) throw ttsError('timeout');
      throw ttsError('network');
    }
    if (!res.ok) {
      const parsed = await res.json().catch(() => null);
      let quota = false;
      try { quota = typeof isQuotaError === 'function' && isQuotaError(res.status, parsed) === true; } catch {}
      throw ttsError(quota ? 'quota-exhausted' : `http-${res.status}`);
    }
    return res;
  };
}

function resolveTtsProvider(replyCfg, registry = PROVIDERS) {
  const name = replyCfg?.provider;
  if (typeof name !== 'string' || !name) return null;
  if (!Object.prototype.hasOwnProperty.call(registry, name)) return null;
  const provider = registry[name];
  return typeof provider?.synthesizeRaw === 'function' ? { name, ...provider } : null;
}

/**
 * Duration of an OGG/Opus stream: the last page's granule position minus the
 * pre-skip from the OpusHead packet, at 48 kHz. Walks the pages rather than
 * searching for the last "OggS", which can also occur inside audio data.
 * Returns null when the buffer is not a well-formed OGG/Opus stream.
 */
function oggOpusDurationSec(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 47) return null;
  let offset = 0;
  let preSkip = null;
  let lastGranule = null;
  while (offset + 27 <= buf.length) {
    if (buf.toString('latin1', offset, offset + 4) !== 'OggS') return null;
    const segments = buf[offset + 26];
    const tableEnd = offset + 27 + segments;
    if (tableEnd > buf.length) return null;
    let payload = 0;
    for (let i = offset + 27; i < tableEnd; i++) payload += buf[i];
    const pageEnd = tableEnd + payload;
    if (pageEnd > buf.length) return null;
    if (preSkip === null) {
      // OpusHead carries the pre-skip at bytes 10-11 of its own packet.
      if (tableEnd + 12 > pageEnd) return null;
      if (buf.toString('latin1', tableEnd, tableEnd + 8) !== 'OpusHead') return null;
      preSkip = buf.readUInt16LE(tableEnd + 10);
    }
    const granule = buf.readBigInt64LE(offset + 6);
    if (granule >= 0n) lastGranule = granule;
    offset = pageEnd;
  }
  if (offset !== buf.length || preSkip === null || lastGranule === null) return null;
  const sec = Number(lastGranule - BigInt(preSkip)) / OPUS_RATE;
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

/**
 * ffmpeg runs with a fixed argv and no shell, reads only the input file,
 * stops at MAX_VOICE_SEC of output, and is killed with SIGKILL when it
 * outlives `timeoutMs`. Its stderr is kept, capped, on the error as
 * `stderrTail` for the console only.
 */
function runFfmpeg(args, { spawnImpl, ffmpegPath, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      reject(ttsError('encode-failed'));
      return;
    }
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        Object.defineProperty(err, 'stderrTail', { value: stderr, enumerable: false });
        reject(err);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stderr?.on('data', (d) => {
      if (stderr.length < STDERR_CAP_BYTES) stderr = (stderr + d.toString()).slice(0, STDERR_CAP_BYTES);
    });
    child.once('error', () => finish(ttsError('encode-failed')));
    child.once('close', (code) => {
      finish(timedOut || code !== 0 ? ttsError('encode-failed') : null);
    });
  });
}

async function encodeOggOpus(raw, { dir, spawnImpl = spawn, ffmpegPath = 'ffmpeg', timeoutMs = ENCODE_TIMEOUT_MS } = {}) {
  const fmt = INPUT_FORMATS[raw.format];
  const inputPath = path.join(dir, `tts-input.${fmt.ext}`);
  const oggPath = path.join(dir, 'voice-reply.ogg');
  try { fs.writeFileSync(inputPath, raw.audio, { mode: 0o600 }); } catch { throw ttsError('encode-failed'); }
  const inputArgs = raw.format === 'pcm'
    ? ['-f', 's16le', '-ar', String(raw.sampleRate), '-ac', String(raw.channels || 1)]
    : fmt.args;
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs, '-i', inputPath,
    '-t', String(MAX_VOICE_SEC), '-vn', '-map_metadata', '-1',
    '-ac', '1', '-ar', String(OPUS_RATE), '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip',
    '-f', 'ogg', oggPath,
  ];
  await runFfmpeg(args, { spawnImpl, ffmpegPath, timeoutMs });
  let out;
  try { out = fs.readFileSync(oggPath); } catch { throw ttsError('encode-failed'); }
  const durationSec = oggOpusDurationSec(out);
  if (durationSec === null) throw ttsError('encode-failed');
  return { oggPath, durationSec };
}

function validateRaw(raw) {
  if (!raw || typeof raw !== 'object') throw ttsError('bad-response');
  if (!Object.prototype.hasOwnProperty.call(INPUT_FORMATS, raw.format)) throw ttsError('bad-response');
  if (!(raw.audio instanceof Uint8Array)) throw ttsError('bad-response');
  if (raw.audio.length === 0) throw ttsError('empty');
  if (raw.format === 'pcm') {
    if (!Number.isInteger(raw.sampleRate) || raw.sampleRate < 8000 || raw.sampleRate > 192000) {
      throw ttsError('bad-response');
    }
    if (raw.channels != null && raw.channels !== 1 && raw.channels !== 2) throw ttsError('bad-response');
  }
}

/**
 * @param {string} text  speech-form text (see speakable.js)
 * @param {object} opts
 * @param {?object} opts.provider  a resolved provider (resolveTtsProvider)
 * @param {object} opts.config     the `voice.reply` block: apiKeyFile plus provider settings
 * @param {string} opts.dir        a directory the caller owns and removes
 * @returns {Promise<{ oggPath: string, durationSec: number }>}
 */
async function synthesize(text, {
  provider,
  config = {},
  dir,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  ffmpegPath = 'ffmpeg',
  timeoutMs = SYNTH_TIMEOUT_MS,
  encodeTimeoutMs = ENCODE_TIMEOUT_MS,
} = {}) {
  if (!provider || typeof provider.synthesizeRaw !== 'function') throw ttsError('not-configured');
  // Markup is removed so the provider never interprets SSML-like tags.
  const plain = typeof text === 'string' ? text.replace(/<\/?[A-Za-z][^<>]*>/g, ' ').replace(/[ \t]+/g, ' ').trim() : '';
  if (!plain) throw ttsError('empty');
  const apiKey = readApiKey(config?.apiKeyFile);
  const { apiKeyFile, ...providerConfig } = config || {};
  // Also aborts reading the response body, so a stalled body cannot hold
  // the voice reply past the timeout.
  const signal = AbortSignal.timeout(timeoutMs);
  const request = createRequest({ apiKey, fetchImpl, signal });
  // A provider that ignores the signal is still cut off at the deadline, so a
  // hung call cannot block that session's later voice replies.
  const deadline = new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  let raw;
  try {
    raw = await Promise.race([
      provider.synthesizeRaw(plain, providerConfig, { request, signal }),
      deadline,
    ]);
  } catch (err) {
    throw normalizeError(err);
  }
  validateRaw(raw);
  return encodeOggOpus(raw, { dir, spawnImpl, ffmpegPath, timeoutMs: encodeTimeoutMs });
}

module.exports = {
  synthesize,
  resolveTtsProvider,
  createRequest,
  encodeOggOpus,
  oggOpusDurationSec,
  isTtsErrorCode,
  PROVIDERS,
  SYNTH_TIMEOUT_MS,
  MAX_VOICE_SEC,
};
