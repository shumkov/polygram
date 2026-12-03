/**
 * OpenAI `gpt-4o-transcribe-diarize` utterance diarizer for live voice calls.
 *
 * Consumes mono PCM16LE chunks (24 kHz from GPT-Live's sideband or 16 kHz
 * from the ElevenLabs page relay), buffers voiced utterances via RMS VAD
 * with echo gating, and posts WAV clips to `/v1/audio/transcriptions` with
 * dynamically enrolled in-memory `known_speaker_references[]` (up to 4
 * speakers, 2.0–3.5 s each).
 *
 * Each utterance is reported with when it was heard (`startAt`, `endAt`, on
 * the caller of `feed`'s clock) and `echo`: it started within ECHO_TAIL_MS
 * of the bot's own playback (frames fed with `talkerSpeaking`). The bot's
 * voice comes back through the microphone a little after the talk service
 * sees it, so such an utterance may be the bot itself and must not count
 * as a new person.
 *
 * All audio and reference clips live only in RAM for the duration of the call
 * and are wiped on `close()`. Never logs audio, transcripts, or error bodies.
 */

'use strict';

const API_BASE = 'https://api.openai.com';
const DIARIZE_MODEL = 'gpt-4o-transcribe-diarize';
const SPEECH_RMS = 200;
const SILENCE_CLOSE_MS = 600;
const MIN_UTTERANCE_MS = 450;
const COMMIT_MIN_UTTERANCE_MS = 250;
const MAX_UTTERANCE_MS = 10_000;
const PREFIX_SILENCE_MS = 300;
const REF_MIN_SEC = 2.0;
const REF_MAX_SEC = 2.5;
// OpenAI bills known_speaker_references[] audio tokens on every request
// (10 audio tokens/s per clip); capping at 2 clips (caller + active companion)
// keeps diarization within ~4–6% of live call cost.
const MAX_ENROLLED = 2;
const MAX_REQUESTS_PER_CALL = 300;
const MAX_REQUESTS_PER_MINUTE = 20;
const COOLDOWN_MS = 60_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_PCM_BYTES = 24_000 * 2 * 12; // 12 s at 24 kHz PCM16LE
const SHORT_UTTERANCE_TTL_MS = 5_000;
// After the last frame of the bot's playback, the microphone may still carry
// it (network and playout delay, room echo) for about this long.
const ECHO_TAIL_MS = 1_500;

/** RMS of mono PCM16LE bytes; 0 for empty/invalid input. */
function pcmRms(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return 0;
  const samples = buf.length >> 1;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const v = buf.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

/** Wraps mono PCM16LE bytes in a 44-byte RIFF/WAVE header. */
function encodeWav(pcm, sampleRate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function bytesForMs(rate, ms) {
  const samples = Math.floor((rate * ms) / 1000);
  return samples * 2;
}

function slicePcm(pcm, rate, startSec, endSec) {
  const startByte = Math.max(0, Math.floor(startSec * rate) * 2);
  const endByte = Math.min(pcm.length, Math.ceil(endSec * rate) * 2);
  if (endByte <= startByte) return Buffer.alloc(0);
  return pcm.subarray(startByte, endByte);
}

async function readBoundedText(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        size += buf.length;
        if (size > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw Object.assign(new Error('response too large'), { code: 'TOO_LARGE' });
        }
        parts.push(buf);
      }
      return Buffer.concat(parts).toString('utf8');
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw Object.assign(new Error('response too large'), { code: 'TOO_LARGE' });
  }
  return text;
}

/**
 * @param {object} opts
 * @param {() => string} opts.getKey
 * @param {Function} [opts.fetchImpl]
 * @param {string} [opts.apiBase]
 * @param {string} [opts.model]
 * @param {(segments: Array<{ speakerId: string, text: string, startSec: number, endSec: number, durationSec: number }>,
 *   meta: { startAt: number, endAt: number, echo: boolean }) => void} [opts.onUtterance]
 * @param {(code: string) => void} [opts.onError]
 * @param {() => number} [opts.now]
 * @param {Function} [opts.setTimer]
 * @param {Function} [opts.clearTimer]
 * @param {object} [opts.logger]
 * @param {string} [opts.ref]
 */
function createOpenAIDiarizer({
  getKey,
  fetchImpl = globalThis.fetch,
  apiBase = API_BASE,
  model = DIARIZE_MODEL,
  onUtterance = () => {},
  onError = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
  ref = '-',
}) {
  let closed = false;
  let rate = null;
  let chunks = [];
  let totalBytes = 0;
  let voicedMs = 0;
  let silenceMs = 0;
  let active = false;
  // When the open utterance started and its last voiced frame ended, and
  // when the bot's playback was last fed.
  let startAt = null;
  let endAt = null;
  let lastTalkerAt = -Infinity;

  // Dynamic speaker reference store (RAM-only).
  const enrolled = []; // [{ id: 'speaker_0', dataUrl: 'data:audio/wav;base64,...' }]
  let nextSpeakerNum = 0;
  let shortCallerChunks = [];
  let shortCallerBytes = 0;
  let shortCallerRate = null;
  let pendingUnknown = null; // { id: 'speaker_1', chunks: Buffer[], bytes: number, rate: number }

  // Request serialization, cost caps, and circuit breaker.
  let inFlight = null;
  let queuedUtterance = null;
  let shortUtterance = null; // stashed 250–449 ms utterance for explicit commit()
  let abortCtrl = null;
  let totalRequests = 0;
  let windowStart = 0;
  let windowRequests = 0;
  let consecutiveFailures = 0;
  let cooldownUntil = 0;
  const settleWaiters = [];

  function clearBuffer() {
    chunks = [];
    totalBytes = 0;
    voicedMs = 0;
    silenceMs = 0;
    active = false;
    startAt = null;
    endAt = null;
  }

  function notifySettled() {
    if (inFlight || queuedUtterance) return;
    for (const finish of settleWaiters.splice(0)) finish(false);
  }

  function allowRequest(t) {
    if (t < cooldownUntil) return false;
    if (totalRequests >= MAX_REQUESTS_PER_CALL) return false;
    if (windowStart === 0 || t - windowStart >= 60_000) {
      windowStart = t;
      windowRequests = 0;
    }
    if (windowRequests >= MAX_REQUESTS_PER_MINUTE) return false;
    totalRequests += 1;
    windowRequests += 1;
    return true;
  }

  function recordFailure(code, isRateLimit = false) {
    consecutiveFailures += 1;
    const enterCooldown = isRateLimit || consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    if (enterCooldown) {
      cooldownUntil = now() + COOLDOWN_MS;
      consecutiveFailures = 0;
      logger.error?.(`[talk] openai diarize cooldown ref=${ref} code=${code} s=${Math.round(COOLDOWN_MS / 1000)}`);
    } else {
      logger.error?.(`[talk] openai diarize failed ref=${ref} code=${code}`);
    }
    onError(code);
  }

  function appendClip(acc, accBytes, maxBytes, slice) {
    if (!slice.length || accBytes >= maxBytes) return accBytes;
    const take = slice.subarray(0, Math.min(slice.length, maxBytes - accBytes));
    acc.push(Buffer.from(take));
    return accBytes + take.length;
  }

  function maybeFreezeEnrolled(id, pcmChunks, sampleRate) {
    if (enrolled.length >= MAX_ENROLLED || enrolled.some((e) => e.id === id)) return false;
    const pcm = Buffer.concat(pcmChunks);
    const durSec = pcm.length / (sampleRate * 2);
    if (durSec < REF_MIN_SEC) return false;
    const maxBytes = Math.floor(REF_MAX_SEC * sampleRate) * 2;
    const clipped = pcm.length > maxBytes ? pcm.subarray(0, maxBytes) : pcm;
    const dataUrl = `data:audio/wav;base64,${encodeWav(clipped, sampleRate).toString('base64')}`;
    enrolled.push({ id, dataUrl });
    return true;
  }

  function processResponse(body, utterancePcm, uttRate, prefixSec, meta) {
    const rawSegs = Array.isArray(body?.segments) ? body.segments : [];
    if (!rawSegs.length) return;

    const enrolledIds = new Set(enrolled.map((e) => e.id));
    const maxRefBytes = Math.floor(REF_MAX_SEC * uttRate) * 2;
    const ephemeralMap = new Map(); // raw label → canonical speakerId

    // If a short caller prefix was prepended, identify which ephemeral label
    // belongs to the prefix (including segments merged across the silence gap)
    // so it maps back to speaker_0 and prefix-only segments are not re-emitted.
    if (prefixSec > 0) {
      for (const seg of rawSegs) {
        const start = Number(seg?.start);
        const end = Number(seg?.end);
        const raw = typeof seg?.speaker === 'string' ? seg.speaker.trim() : '';
        if (!raw || enrolledIds.has(raw)) continue;
        const overlapsPrefix = (Number.isFinite(end) && end <= prefixSec + 0.15)
          || (Number.isFinite(start) && start < prefixSec - 0.15);
        if (overlapsPrefix) {
          ephemeralMap.set(raw, 'speaker_0');
        }
      }
    }

    const out = [];
    const perSpeakerSlices = new Map(); // canonical speakerId → Buffer[]

    for (const seg of rawSegs) {
      const raw = typeof seg?.speaker === 'string' ? seg.speaker.trim() : '';
      const text = typeof seg?.text === 'string' ? seg.text.trim() : '';
      const start = Number.isFinite(seg?.start) ? Math.max(0, seg.start) : 0;
      const end = Number.isFinite(seg?.end) ? Math.max(start, seg.end) : start;
      if (!raw || !text) continue;
      // Drop re-transcribed prefix segments so counts and intro detection stay exact.
      if (prefixSec > 0 && end <= prefixSec + 0.15) continue;

      let canonical;
      if (enrolledIds.has(raw)) {
        canonical = raw;
      } else if (ephemeralMap.has(raw)) {
        canonical = ephemeralMap.get(raw);
      } else if (nextSpeakerNum === 0) {
        canonical = 'speaker_0';
        nextSpeakerNum = 1;
        ephemeralMap.set(raw, canonical);
      } else if (!enrolledIds.has('speaker_0') && !ephemeralMap.size && prefixSec === 0) {
        canonical = 'speaker_0';
        ephemeralMap.set(raw, canonical);
      } else if (pendingUnknown && ![...ephemeralMap.values()].includes(pendingUnknown.id)) {
        // Reuse the single un-enrolled provisional ID across short turns.
        canonical = pendingUnknown.id;
        ephemeralMap.set(raw, canonical);
      } else {
        canonical = `speaker_${nextSpeakerNum}`;
        nextSpeakerNum += 1;
        ephemeralMap.set(raw, canonical);
        if (!pendingUnknown && enrolled.length < MAX_ENROLLED) {
          pendingUnknown = { id: canonical, chunks: [], bytes: 0, rate: uttRate };
        }
      }

      const adjStart = Math.max(0, start - prefixSec);
      const adjEnd = Math.max(adjStart, end - prefixSec);
      const durationSec = Math.max(0, adjEnd - adjStart);
      out.push({ speakerId: canonical, text, startSec: adjStart, endSec: adjEnd, durationSec });

      // Collect clean single-speaker audio slices strictly by [max(start, prefixSec), end]
      // so a merged prefix segment never re-appends the prepended prefix or silence gap.
      const sliceStart = prefixSec > 0 ? Math.max(start, prefixSec) : start;
      const slice = slicePcm(utterancePcm, uttRate, sliceStart, end);
      if (slice.length) {
        let list = perSpeakerSlices.get(canonical);
        if (!list) { list = []; perSpeakerSlices.set(canonical, list); }
        list.push(slice);
      }
    }

    // Update reference accumulators and freeze enrolled clips once >= REF_MIN_SEC.
    for (const [id, slices] of perSpeakerSlices) {
      if (enrolledIds.has(id) || enrolled.length >= MAX_ENROLLED) continue;
      const joined = Buffer.concat(slices);
      if (id === 'speaker_0') {
        if (shortCallerRate !== null && shortCallerRate !== uttRate) {
          shortCallerChunks = [];
          shortCallerBytes = 0;
        }
        shortCallerRate = uttRate;
        shortCallerBytes = appendClip(shortCallerChunks, shortCallerBytes, maxRefBytes, joined);
        if (maybeFreezeEnrolled('speaker_0', shortCallerChunks, uttRate)) {
          shortCallerChunks = [];
          shortCallerBytes = 0;
          shortCallerRate = null;
        }
      } else {
        if (!pendingUnknown || pendingUnknown.id !== id) {
          if (maybeFreezeEnrolled(id, [joined], uttRate)) continue;
          if (!pendingUnknown) {
            pendingUnknown = { id, chunks: [], bytes: 0, rate: uttRate };
          } else {
            continue;
          }
        }
        if (pendingUnknown.rate !== uttRate) {
          pendingUnknown.chunks = [];
          pendingUnknown.bytes = 0;
          pendingUnknown.rate = uttRate;
        }
        pendingUnknown.bytes = appendClip(pendingUnknown.chunks, pendingUnknown.bytes, maxRefBytes, joined);
        if (maybeFreezeEnrolled(pendingUnknown.id, pendingUnknown.chunks, uttRate)) {
          pendingUnknown = null;
        }
      }
    }

    if (out.length) {
      consecutiveFailures = 0;
      try { onUtterance(out, meta); } catch (err) {
        logger.error?.(`[talk] openai diarize handler failed ref=${ref} code=${err?.code || err?.name || 'unknown'}`);
      }
    }
  }

  async function runOne(utterance) {
    if (closed) return;
    const t = now();
    if (!allowRequest(t)) {
      // Clear any stale non-caller attribution when diarization is skipped
      // due to active cooldown or per-minute/per-call caps.
      try { onError('OPENAI_DIARIZE_SKIPPED'); } catch {}
      return;
    }
    let key;
    try { key = getKey(); } catch {
      recordFailure('OPENAI_KEY_UNAVAILABLE');
      return;
    }

    let pcmToSend = utterance.pcm;
    let prefixSec = 0;
    if (!enrolled.some((e) => e.id === 'speaker_0') && shortCallerBytes > 0 && shortCallerRate === utterance.rate) {
      const gap = Buffer.alloc(bytesForMs(utterance.rate, PREFIX_SILENCE_MS));
      const prefixPcm = Buffer.concat([...shortCallerChunks, gap]);
      prefixSec = prefixPcm.length / (utterance.rate * 2);
      pcmToSend = Buffer.concat([prefixPcm, utterance.pcm]);
    }

    const wav = encodeWav(pcmToSend, utterance.rate);
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
    form.append('response_format', 'diarized_json');
    form.append('chunking_strategy', 'auto');
    for (const refEntry of enrolled) {
      form.append('known_speaker_names[]', refEntry.id);
      form.append('known_speaker_references[]', refEntry.dataUrl);
    }

    const ctrl = new AbortController();
    abortCtrl = ctrl;
    const timer = setTimer(() => ctrl.abort(new Error('timeout')), REQUEST_TIMEOUT_MS);
    timer?.unref?.();
    let res;
    let body;
    try {
      try {
        res = await fetchImpl(`${apiBase}/v1/audio/transcriptions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}` },
          body: form,
          redirect: 'error',
          signal: ctrl.signal,
        });
      } catch (err) {
        if (closed) return;
        recordFailure(err?.name === 'AbortError' || ctrl.signal.aborted ? 'OPENAI_DIARIZE_TIMEOUT' : 'OPENAI_DIARIZE_UNREACHABLE');
        return;
      }
      if (closed) {
        try { await res.body?.cancel(); } catch {}
        return;
      }
      if (!res.ok) {
        try { await res.body?.cancel(); } catch {}
        recordFailure(`OPENAI_DIARIZE_HTTP_${Number(res.status) || 0}`, res.status === 429);
        return;
      }
      try {
        const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
        if (closed) return;
        body = JSON.parse(text);
      } catch (err) {
        if (closed) return;
        recordFailure(err?.name === 'AbortError' || ctrl.signal.aborted ? 'OPENAI_DIARIZE_TIMEOUT' : 'OPENAI_DIARIZE_BAD_RESPONSE');
        return;
      }
    } finally {
      clearTimer(timer);
      if (abortCtrl === ctrl) abortCtrl = null;
    }
    if (!closed) processResponse(body, pcmToSend, utterance.rate, prefixSec, utterance.meta);
  }

  function pump() {
    if (closed || inFlight || !queuedUtterance) {
      notifySettled();
      return;
    }
    const next = queuedUtterance;
    queuedUtterance = null;
    inFlight = runOne(next).finally(() => {
      inFlight = null;
      if (!closed && queuedUtterance) pump();
      else notifySettled();
    });
  }

  function flush(minMs = MIN_UTTERANCE_MS) {
    if (closed || !chunks.length || !rate) {
      clearBuffer();
      return;
    }
    const hadVoiced = voicedMs;
    const uttRate = rate;
    const pcm = Buffer.concat(chunks);
    const meta = { startAt, endAt, echo: Number.isFinite(startAt) && startAt - lastTalkerAt <= ECHO_TAIL_MS };
    clearBuffer();
    if (!pcm.length) return;
    if (hadVoiced < minMs) {
      // Preserve short 250–449 ms confirmations (e.g. "Да" / "Yes") so an
      // explicit commit() right after echo-gate or silence close still diarizes them.
      if (hadVoiced >= COMMIT_MIN_UTTERANCE_MS) {
        shortUtterance = { pcm, rate: uttRate, at: now(), meta };
      }
      return;
    }
    shortUtterance = null;
    queuedUtterance = { pcm, rate: uttRate, meta };
    pump();
  }

  /**
   * Feeds one mono PCM16LE chunk. Echo frames (`talkerSpeaking: true`) flush
   * any open user utterance and are otherwise ignored.
   */
  function feed(pcmBuf, { rate: chunkRate = 24_000, talkerSpeaking = false, at = null } = {}) {
    if (closed || !Buffer.isBuffer(pcmBuf) || chunkRate <= 0 || chunkRate > 48_000) return;
    if (pcmBuf.length < 2 || (pcmBuf.length & 1) !== 0) return;
    const t = Number.isFinite(at) ? at : now();

    if (talkerSpeaking) {
      // An utterance the bot's playback cut off was heard before it.
      if (active) flush(MIN_UTTERANCE_MS);
      lastTalkerAt = t;
      return;
    }

    if (rate !== null && rate !== chunkRate && active) flush(MIN_UTTERANCE_MS);
    rate = chunkRate;
    const chunkMs = (pcmBuf.length / (chunkRate * 2)) * 1000;
    const voiced = pcmRms(pcmBuf) >= SPEECH_RMS;

    if (voiced) {
      shortUtterance = null;
      if (!active) startAt = t;
      endAt = t + chunkMs;
      active = true;
      silenceMs = 0;
      voicedMs += chunkMs;
      if (totalBytes + pcmBuf.length <= MAX_PCM_BYTES) {
        chunks.push(Buffer.from(pcmBuf));
        totalBytes += pcmBuf.length;
      }
      if (voicedMs >= MAX_UTTERANCE_MS) flush(MIN_UTTERANCE_MS);
    } else if (active) {
      silenceMs += chunkMs;
      if (totalBytes + pcmBuf.length <= MAX_PCM_BYTES) {
        chunks.push(Buffer.from(pcmBuf));
        totalBytes += pcmBuf.length;
      }
      if (silenceMs >= SILENCE_CLOSE_MS) flush(MIN_UTTERANCE_MS);
    }
  }

  /** Explicitly flushes any open utterance (lowering min duration for short confirmations). */
  function commit() {
    if (closed) return;
    if (active) {
      flush(COMMIT_MIN_UTTERANCE_MS);
      return;
    }
    if (shortUtterance && now() - shortUtterance.at <= SHORT_UTTERANCE_TTL_MS) {
      const pending = shortUtterance;
      shortUtterance = null;
      queuedUtterance = { pcm: pending.pcm, rate: pending.rate, meta: pending.meta };
      pump();
    } else {
      shortUtterance = null;
    }
  }

  /** Waits up to `maxMs` for any queued or in-flight diarization to finish. */
  function settle(maxMs = 3_000) {
    if (closed || (!inFlight && !queuedUtterance)) return Promise.resolve({ settled: true, timedOut: false });
    return new Promise((resolve) => {
      let done = false;
      const finish = (timedOut = false) => {
        if (done) return;
        done = true;
        clearTimer(timer);
        const idx = settleWaiters.indexOf(finish);
        if (idx >= 0) settleWaiters.splice(idx, 1);
        resolve({ settled: !timedOut, timedOut });
      };
      const timer = setTimer(() => finish(true), maxMs);
      timer?.unref?.();
      settleWaiters.push(finish);
    });
  }

  /** Stops the diarizer and wipes every in-memory audio/reference buffer. */
  function close() {
    closed = true;
    clearBuffer();
    queuedUtterance = null;
    shortUtterance = null;
    enrolled.length = 0;
    shortCallerChunks = [];
    shortCallerBytes = 0;
    shortCallerRate = null;
    pendingUnknown = null;
    if (abortCtrl) {
      try { abortCtrl.abort(new Error('closed')); } catch {}
      abortCtrl = null;
    }
    for (const finish of settleWaiters.splice(0)) finish(false);
  }

  function isBusy() {
    return !closed && Boolean(active || inFlight || queuedUtterance);
  }

  return { feed, commit, settle, isBusy, close };
}

module.exports = {
  createOpenAIDiarizer,
  encodeWav,
  pcmRms,
  DIARIZE_MODEL,
  SPEECH_RMS,
  SILENCE_CLOSE_MS,
  MIN_UTTERANCE_MS,
  COMMIT_MIN_UTTERANCE_MS,
  MAX_ENROLLED,
  ECHO_TAIL_MS,
};
