#!/usr/bin/env node
/**
 * talk-openai-audition — listening samples of OpenAI's speech-to-speech
 * models for the voice call, so a person can judge how they sound in Russian
 * and English before any call-engine code is written.
 *
 *   node scripts/talk-openai-audition.js \
 *     --openai-key-file /path/openai.key \
 *     --elevenlabs-key-file /path/elevenlabs.key \
 *     --out ./openai-audition
 *
 * Options:
 *   --engines live,realtime          which engines to audition (default both)
 *   --engine live                    one engine only
 *   --live-voices marin,cedar,juni   GPT-Live-1.1 voices
 *   --realtime-voices marin,cedar,ash  gpt-realtime-2.1 voices
 *   --prompts ru-tasks,ru-orders,en-plate  which prompts to send
 *   --max-audio-s 180                total spoken-answer budget, at most 180
 *
 * Each prompt is spoken audio, the same for both engines: by default it is
 * synthesized once with ElevenLabs into <out>/inputs/<prompt>.mp3. A file
 * already at <out>/inputs/<prompt>.{pcm,wav,ogg,mp3,m4a} is used instead, so
 * a real recording can replace the synthetic voice (the ElevenLabs key is then
 * not needed).
 *
 * GPT-Live-1.1 (wss://api.openai.com/v1/live/sessions): session.start, then
 * the prompt streamed at real-time pace like a microphone, followed by
 * silence until the model has answered. GPT-Live is full duplex and streams
 * output audio continuously, silence included, so speech is detected by
 * level. It is asked not to talk first; if it greets anyway, the greeting is
 * let finish before the prompt and saved as <name>-greeting.ogg, outside the
 * budget. The model decides itself when the user has finished; there is no
 * "answer done" event, so the answer ends after a few seconds without speech.
 *
 * gpt-realtime-2.1 (wss://api.openai.com/v1/realtime): turn detection off,
 * the prompt appended and committed, then response.create; the answer ends at
 * response.done. Its first-audio latency therefore excludes end-of-turn
 * detection, while GPT-Live's includes it.
 *
 * Every (engine, voice, prompt) is its own session, so samples do not share
 * history. Output, per sample: <out>/<engine>-<voice>-<prompt>.ogg (Opus via
 * ffmpeg) and <out>/events/<engine>-<voice>-<prompt>.jsonl (the server
 * events with audio payloads replaced by their size). <out>/summary.json
 * holds first-audio latency, duration, the transcripts and usage.
 *
 * Cost guard: the run aborts as soon as the spoken answers to the prompts
 * together exceed --max-audio-s (hard ceiling 180 s), and each answer is cut
 * at 30 s. A GPT-Live greeting is not counted but is cut at 15 s.
 *
 * The API keys are read from files and sent only in request headers (the
 * WebSocket Authorization header, the ElevenLabs xi-api-key header); they are
 * never logged, written or put in a URL. HTTP redirects are refused.
 *
 * Self-contained (Node >= 22 core and ffmpeg on PATH) so it can be copied to a
 * host and run without the rest of the package.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SAMPLE_RATE = 24000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const HARD_MAX_AUDIO_S = 180;
const MAX_ANSWER_S = 30;

const ENGINES = {
  live: {
    label: 'gpt-live-1.1',
    model: 'gpt-live-1.1',
    url: 'wss://api.openai.com/v1/live/sessions',
    defaultVoices: ['marin', 'cedar', 'juni'],
  },
  realtime: {
    label: 'gpt-realtime-2.1',
    model: 'gpt-realtime-2.1',
    url: 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1',
    defaultVoices: ['marin', 'cedar', 'ash'],
  },
};

const PROMPTS = [
  { id: 'ru-tasks', text: 'Привет! Какие у меня задачи на сегодня?' },
  { id: 'ru-orders', text: 'Расскажи коротко, что нового по заказам, и пошути' },
  { id: 'en-plate', text: "Hey, what's on my plate today?" },
];

// The day's tasks and orders are invented for the audition, so the prompts
// get a substantive answer instead of "I don't have access to that".
const INSTRUCTIONS = [
  'You are Shumabit, Ivan\'s personal assistant, talking with him on a voice call.',
  'You are warm, witty and a little playful, with a light cosmic flavour.',
  'Always answer in the language Ivan speaks: Russian or English.',
  'Если Иван говорит по-русски, отвечай по-русски, живо и естественно, как близкий помощник.',
  'Keep every answer to one to three short spoken sentences. No lists, no markdown.',
  'Never say you are an AI model and never name the company that made you.',
  '',
  'What you know about today:',
  '- Tasks: 11:00 call with the linen supplier about the December delivery;',
  '  approve the selects from Tuesday\'s photo shoot; reply to Sasha about the New Year promo.',
  '- Orders since yesterday: 14 new orders, two of them wholesale from Bangkok,',
  '  and one return request for a dress in size M.',
].join('\n');

// GPT-Live is full duplex and may open the call itself; the audition wants
// its answer to the prompt, so it is asked to wait.
const LIVE_INSTRUCTIONS = `${INSTRUCTIONS}\n\nStay silent until Ivan speaks: never talk first and never greet him before he says something.`;

// A PCM16 chunk at or above this RMS (about -44 dBFS) holds speech; the
// silence GPT-Live streams between turns is far below it.
const SPEECH_RMS = 200;

function rms(pcm) {
  const samples = pcm.length >> 1;
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) { const v = pcm.readInt16LE(i * 2); sum += v * v; }
  return Math.sqrt(sum / samples);
}

const DEFAULT_TIMING = {
  // Microphone chunk length and pace (1 = real time).
  chunkMs: 40,
  pace: 1,
  // GPT-Live: the answer is over after this long without output audio.
  quietMs: 3000,
  // No output audio this long after the prompt ended: no answer.
  firstAudioTimeoutMs: 20000,
  // A greeting before the prompt must be quiet this long before the prompt starts.
  greetingQuietMs: 1200,
  greetingMaxMs: 15000,
  // Waiting for the server to open, start and close a session.
  connectTimeoutMs: 15000,
  closeWaitMs: 5000,
  // gpt-realtime: response.done must arrive within this.
  responseTimeoutMs: 45000,
};

class BudgetExceeded extends Error {
  constructor(usedS, maxS) {
    super(`audio budget exceeded: ${usedS.toFixed(1)} s of spoken answers > ${maxS} s; aborting`);
    this.code = 'budget-exceeded';
  }
}

function fail(message) {
  throw Object.assign(new Error(message), { code: 'usage' });
}

function listArg(value, name) {
  const items = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!items.length) fail(`${name} needs a comma-separated list`);
  for (const item of items) if (!/^[a-z0-9_.-]{1,64}$/i.test(item)) fail(`${name}: bad item ${JSON.stringify(item)}`);
  return items;
}

function parseArgs(argv) {
  const args = {
    openaiKeyFile: null,
    elevenlabsKeyFile: null,
    out: null,
    engines: Object.keys(ENGINES),
    voices: { live: ENGINES.live.defaultVoices, realtime: ENGINES.realtime.defaultVoices },
    prompts: PROMPTS.map((p) => p.id),
    maxAudioS: HARD_MAX_AUDIO_S,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--openai-key-file') args.openaiKeyFile = next();
    else if (a === '--elevenlabs-key-file') args.elevenlabsKeyFile = next();
    else if (a === '--out') args.out = next();
    else if (a === '--engines') args.engines = listArg(next(), a);
    else if (a === '--engine') {
      args.engines = listArg(next(), a);
      if (args.engines.length !== 1) fail('--engine takes one engine (live or realtime); use --engines for several');
    }
    else if (a === '--live-voices') args.voices.live = listArg(next(), a);
    else if (a === '--realtime-voices') args.voices.realtime = listArg(next(), a);
    else if (a === '--prompts') args.prompts = listArg(next(), a);
    else if (a === '--max-audio-s') args.maxAudioS = Number(next());
    else fail(`unknown argument: ${a}`);
  }
  if (!args.openaiKeyFile) fail('--openai-key-file is required');
  if (!args.out) fail('--out is required');
  for (const e of args.engines) if (!ENGINES[e]) fail(`unknown engine ${e} (live, realtime)`);
  for (const p of args.prompts) if (!PROMPTS.some((x) => x.id === p)) fail(`unknown prompt ${p} (${PROMPTS.map((x) => x.id).join(', ')})`);
  if (!Number.isFinite(args.maxAudioS) || args.maxAudioS <= 0 || args.maxAudioS > HARD_MAX_AUDIO_S) {
    fail(`--max-audio-s must be above 0 and at most ${HARD_MAX_AUDIO_S}`);
  }
  return args;
}

/** A key from a file: one non-empty token, nothing else. Never logged. */
function readKey(file, name) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`${name}: cannot read the key file (${err.code || 'error'})`);
  }
  const key = raw.trim();
  if (!key || /\s/.test(key)) fail(`${name}: the key file must hold exactly one key`);
  return key;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run a command, feeding `input` on stdin; resolves with stdout. Used for
 * ffmpeg only.
 */
function run(cmd, cmdArgs, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input || undefined);
  });
}

const ffmpeg = {
  /** Any audio file → raw PCM16LE mono at 24 kHz. */
  decode: (file) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(SAMPLE_RATE), '-ac', '1', 'pipe:1']),
  /** Raw PCM16LE mono 24 kHz → OGG/Opus file. */
  encode: (pcm, file) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '48k', file], pcm),
};

/**
 * ElevenLabs text-to-speech: MP3 bytes for `text`. The key goes only in the
 * xi-api-key header; a redirect is an error.
 */
async function synthesizeElevenLabs(text, key, { base = 'https://api.elevenlabs.io', voiceId = 'JBFqnCBsd6RMkjVDRZzb', model = 'eleven_multilingual_v2', timeoutMs = 30000 } = {}) {
  const res = await fetch(`${base}/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: model }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`ElevenLabs text-to-speech failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * The prompt as PCM16LE 24 kHz: an existing file in <out>/inputs, or an
 * ElevenLabs synthesis saved there for the next run.
 */
async function preparePrompt(prompt, { inputsDir, elevenlabsKeyFile, codec, elevenlabs }) {
  const pcmFile = path.join(inputsDir, `${prompt.id}.pcm`);
  if (fs.existsSync(pcmFile)) return fs.readFileSync(pcmFile);
  const existing = ['wav', 'ogg', 'mp3', 'm4a'].map((ext) => path.join(inputsDir, `${prompt.id}.${ext}`)).find((f) => fs.existsSync(f));
  let source = existing;
  if (!source) {
    if (!elevenlabsKeyFile) fail(`no recording for prompt ${prompt.id} in ${inputsDir} and no --elevenlabs-key-file to synthesize it`);
    const mp3 = await synthesizeElevenLabs(prompt.text, readKey(elevenlabsKeyFile, '--elevenlabs-key-file'), elevenlabs);
    source = path.join(inputsDir, `${prompt.id}.mp3`);
    fs.writeFileSync(source, mp3);
  }
  let pcm = await codec.decode(source);
  if (pcm.length % 2) pcm = pcm.subarray(0, pcm.length - 1);
  if (!pcm.length) throw new Error(`prompt ${prompt.id}: decoded audio is empty`);
  fs.writeFileSync(pcmFile, pcm);
  return pcm;
}

/** Shared spoken-answer budget across the whole run. */
function createBudget(maxS) {
  let usedBytes = 0;
  return {
    add(bytes) {
      usedBytes += bytes;
      const usedS = usedBytes / BYTES_PER_SECOND;
      if (usedS > maxS) throw new BudgetExceeded(usedS, maxS);
    },
    usedS: () => usedBytes / BYTES_PER_SECOND,
  };
}

// The event log keeps every field except audio payloads, which are replaced
// by their decoded size and level.
function loggable(event) {
  const copy = { ...event };
  for (const field of ['delta', 'audio']) {
    if (typeof copy[field] === 'string' && copy[field].length > 200) {
      const audio = Buffer.from(copy[field], 'base64');
      copy[field] = `<${audio.length} bytes, rms ${Math.round(rms(audio))}>`;
    }
  }
  return copy;
}

/**
 * One WebSocket session: JSON events in, a promise-based wait for events
 * out. `waitFor(predicate, ms)` resolves with the first matching event
 * (including ones already received and not yet consumed by a wait).
 */
function openSession(url, key, { WebSocketImpl, connectTimeoutMs, onEvent }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url, { headers: { Authorization: `Bearer ${key}` } });
    const waiters = new Set();
    let closed = null;
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error(`connect timeout after ${connectTimeoutMs} ms`)); }, connectTimeoutMs);
    ws.addEventListener('message', (msg) => {
      let event;
      try { event = JSON.parse(typeof msg.data === 'string' ? msg.data : Buffer.from(msg.data).toString('utf8')); } catch { return; }
      onEvent(event);
      for (const w of [...waiters]) if (w.match(event)) { waiters.delete(w); clearTimeout(w.timer); w.resolve(event); }
    });
    ws.addEventListener('close', (e) => {
      closed = { code: e.code, reason: e.reason };
      for (const w of [...waiters]) { waiters.delete(w); clearTimeout(w.timer); w.reject(new Error(`socket closed (${e.code}${e.reason ? ` ${e.reason}` : ''})`)); }
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WebSocket connection failed (check the key, model access and network)'));
    });
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send: (event) => { if (ws.readyState === 1) ws.send(JSON.stringify(event)); },
        waitFor: (match, ms, what) => new Promise((res, rej) => {
          if (closed) return rej(new Error(`socket closed (${closed.code}) before ${what}`));
          const w = { match, resolve: res, reject: rej };
          w.timer = setTimeout(() => { waiters.delete(w); rej(new Error(`timed out after ${ms} ms waiting for ${what}`)); }, ms);
          waiters.add(w);
        }),
        isClosed: () => Boolean(closed),
        close: () => { try { ws.close(1000); } catch {} },
      });
    });
  });
}

const isError = (e) => e.type === 'error';
const errorText = (e) => {
  const err = e.error || {};
  return [err.type, err.code, err.message].filter(Boolean).join(': ') || 'unknown error';
};

/**
 * Collects a continuous output stream from its first voiced chunk; `audio()`
 * ends at the last voiced one, so the silence the stream carries before and
 * after speech is dropped. `push` returns how many bytes the voiced span grew.
 */
function voiceRecorder() {
  const chunks = [];
  let bytes = 0;
  let voicedEnd = 0;
  return {
    push(buf, voiced) {
      if (!bytes && !voiced) return 0;
      chunks.push(buf);
      bytes += buf.length;
      if (!voiced) return 0;
      const grew = bytes - voicedEnd;
      voicedEnd = bytes;
      return grew;
    },
    voicedBytes: () => voicedEnd,
    audio: () => Buffer.concat(chunks).subarray(0, voicedEnd),
  };
}

/**
 * GPT-Live-1.1: stream the prompt like a microphone and collect the answer.
 *
 * GPT-Live is full duplex: from session start it streams output audio
 * continuously in real time, silence included, so speech is told apart by
 * level, not by the presence of audio. A greeting before the prompt is let
 * finish and kept separately; only the answer after the prompt counts
 * against the budget. Resolves with the sample's measurements; the PCM is in
 * `audio` and `greetingAudio`.
 */
async function auditionLive({ key, url, model, voice, promptPcm, budget, timing, WebSocketImpl, log }) {
  const chunkBytes = Math.max(2, Math.round((SAMPLE_RATE * timing.chunkMs) / 1000) * 2);
  const silence = Buffer.alloc(chunkBytes);
  const greeting = voiceRecorder();
  const answer = voiceRecorder();
  let phase = 'greeting';
  let lastVoicedAt = 0;
  let firstVoicedAt = null;
  let inputEndedAt = null;
  let budgetError = null;
  const inputTranscript = [];
  const greetingTranscript = [];
  const outputTranscript = [];
  let usage = null;
  let serverError = null;
  const answerFull = () => answer.voicedBytes() >= MAX_ANSWER_S * BYTES_PER_SECOND;

  const session = await openSession(url, key, {
    WebSocketImpl,
    connectTimeoutMs: timing.connectTimeoutMs,
    onEvent: (event) => {
      log(event);
      if (event.type === 'session.output_audio.delta' && typeof event.delta === 'string') {
        const bytes = Buffer.from(event.delta, 'base64');
        const voiced = rms(bytes) >= SPEECH_RMS;
        if (voiced) lastVoicedAt = Date.now();
        if (phase === 'greeting') { greeting.push(bytes, voiced); return; }
        if (voiced && firstVoicedAt === null) firstVoicedAt = lastVoicedAt;
        if (answerFull()) return;
        const grew = answer.push(bytes, voiced);
        try { if (grew) budget.add(grew); } catch (err) { budgetError = budgetError || err; }
      } else if (event.type === 'session.input_transcript.delta' && typeof event.delta === 'string') {
        inputTranscript.push(event.delta);
      } else if (event.type === 'session.output_transcript.delta' && typeof event.delta === 'string') {
        (phase === 'greeting' ? greetingTranscript : outputTranscript).push(event.delta);
      } else if ((event.type === 'session.closed' || event.type === 'session.usage.updated') && event.usage) {
        usage = event.usage;
      } else if (isError(event) && !serverError) {
        serverError = errorText(event);
      }
    },
  });

  try {
    session.send({
      type: 'session.start',
      session: {
        model,
        instructions: LIVE_INSTRUCTIONS,
        audio: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, output: { voice } },
      },
    });
    const started = await session.waitFor((e) => e.type === 'session.started' || isError(e), timing.connectTimeoutMs, 'session.started');
    if (isError(started)) throw new Error(`session.start refused: ${errorText(started)}`);
    const sessionId = started.session?.id ?? null;

    // A live microphone never stops sending: silence until the greeting (if
    // any) is over, the prompt, then silence until the answer is over.
    let sendAt = Date.now();
    const sendChunk = async (chunk) => {
      session.send({ type: 'session.input_audio.append', audio: chunk.toString('base64') });
      sendAt += timing.chunkMs * timing.pace;
      const wait = sendAt - Date.now();
      if (wait > 0) await delay(wait);
      if (budgetError) throw budgetError;
      if (serverError) throw new Error(`server error: ${serverError}`);
      if (session.isClosed()) throw new Error('the server closed the session');
    };

    const greetingStart = Date.now();
    for (;;) {
      await sendChunk(silence);
      const now = Date.now();
      if (now - (lastVoicedAt || greetingStart) >= timing.greetingQuietMs * timing.pace) break;
      if (now - greetingStart >= timing.greetingMaxMs * timing.pace) throw new Error('the model kept talking before the prompt');
    }

    phase = 'prompt';
    for (let off = 0; off < promptPcm.length; off += chunkBytes) await sendChunk(promptPcm.subarray(off, off + chunkBytes));
    inputEndedAt = Date.now();
    phase = 'answer';

    for (;;) {
      await sendChunk(silence);
      const now = Date.now();
      if (firstVoicedAt === null) {
        if (now - inputEndedAt >= timing.firstAudioTimeoutMs * timing.pace) break;
      } else if (now - lastVoicedAt >= timing.quietMs * timing.pace || answerFull()) {
        break;
      }
    }

    session.send({ type: 'session.close' });
    await session.waitFor((e) => e.type === 'session.closed', timing.closeWaitMs, 'session.closed').catch(() => {});
    if (budgetError) throw budgetError;
    const greetingAudio = greeting.audio();
    return {
      sessionId,
      audio: answer.audio(),
      greetingAudio,
      firstAudioMs: firstVoicedAt === null ? null : firstVoicedAt - inputEndedAt,
      greetingS: +(greetingAudio.length / BYTES_PER_SECOND).toFixed(2),
      greetingTranscript: greetingTranscript.join('').trim(),
      inputTranscript: inputTranscript.join('').trim(),
      transcript: outputTranscript.join('').trim(),
      usage,
      truncated: answerFull(),
    };
  } catch (err) {
    // A failed sample still ends its paid session cleanly.
    session.send({ type: 'session.close' });
    await session.waitFor((e) => e.type === 'session.closed', timing.closeWaitMs, 'session.closed').catch(() => {});
    throw err;
  } finally {
    session.close();
  }
}

/** gpt-realtime-2.1: one committed audio turn and its response. */
async function auditionRealtime({ key, url, voice, promptPcm, budget, timing, WebSocketImpl, log }) {
  const answer = [];
  let answerBytes = 0;
  let firstAudioAt = null;
  let budgetError = null;
  const transcript = [];
  let finalTranscript = null;
  let cancelled = false;
  let session = null;

  session = await openSession(url, key, {
    WebSocketImpl,
    connectTimeoutMs: timing.connectTimeoutMs,
    onEvent: (event) => {
      log(event);
      if (event.type === 'response.output_audio.delta' && typeof event.delta === 'string') {
        const bytes = Buffer.from(event.delta, 'base64');
        try { budget.add(bytes.length); } catch (err) { budgetError = budgetError || err; }
        if (firstAudioAt === null) firstAudioAt = Date.now();
        if (answerBytes < MAX_ANSWER_S * BYTES_PER_SECOND) { answer.push(bytes); answerBytes += bytes.length; }
        if (!cancelled && session && (budgetError || answerBytes >= MAX_ANSWER_S * BYTES_PER_SECOND)) {
          cancelled = true;
          session.send({ type: 'response.cancel' });
        }
      } else if (event.type === 'response.output_audio_transcript.delta' && typeof event.delta === 'string') {
        transcript.push(event.delta);
      } else if (event.type === 'response.output_audio_transcript.done' && typeof event.transcript === 'string') {
        finalTranscript = event.transcript;
      }
    },
  });

  try {
    const created = await session.waitFor((e) => e.type === 'session.created' || isError(e), timing.connectTimeoutMs, 'session.created');
    if (isError(created)) throw new Error(`session refused: ${errorText(created)}`);
    session.send({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: INSTRUCTIONS,
        output_modalities: ['audio'],
        audio: {
          input: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, turn_detection: null },
          output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, voice },
        },
      },
    });
    const updated = await session.waitFor((e) => e.type === 'session.updated' || isError(e), timing.connectTimeoutMs, 'session.updated');
    if (isError(updated)) throw new Error(`session.update refused: ${errorText(updated)}`);

    const appendBytes = BYTES_PER_SECOND; // one second per append, far below the 15 MB cap
    for (let off = 0; off < promptPcm.length; off += appendBytes) {
      session.send({ type: 'input_audio_buffer.append', audio: promptPcm.subarray(off, off + appendBytes).toString('base64') });
    }
    session.send({ type: 'input_audio_buffer.commit' });
    const t0 = Date.now();
    session.send({ type: 'response.create' });
    const done = await session.waitFor((e) => e.type === 'response.done' || isError(e), timing.responseTimeoutMs, 'response.done');
    if (budgetError) throw budgetError;
    if (isError(done)) throw new Error(`server error: ${errorText(done)}`);
    return {
      sessionId: created.session?.id ?? null,
      audio: Buffer.concat(answer),
      firstAudioMs: firstAudioAt === null ? null : firstAudioAt - t0,
      inputTranscript: null,
      transcript: (finalTranscript ?? transcript.join('')).trim(),
      usage: done.response?.usage ?? null,
      status: done.response?.status ?? null,
      truncated: answerBytes >= MAX_ANSWER_S * BYTES_PER_SECOND,
    };
  } finally {
    session.close();
  }
}

/**
 * Run the whole audition. `deps` exists for tests: engine URLs, the
 * WebSocket class, ffmpeg and ElevenLabs settings, and timing.
 */
async function runAudition(args, deps = {}) {
  const urls = { live: ENGINES.live.url, realtime: ENGINES.realtime.url, ...(deps.urls || {}) };
  const WebSocketImpl = deps.WebSocket || globalThis.WebSocket;
  if (typeof WebSocketImpl !== 'function') throw new Error('this Node has no WebSocket; use Node 22 or newer');
  const codec = deps.codec || ffmpeg;
  const timing = { ...DEFAULT_TIMING, ...(deps.timing || {}) };
  const print = deps.print || ((line) => console.log(line));

  const key = readKey(args.openaiKeyFile, '--openai-key-file');
  const outDir = path.resolve(args.out);
  const inputsDir = path.join(outDir, 'inputs');
  const eventsDir = path.join(outDir, 'events');
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(eventsDir, { recursive: true });

  const prompts = PROMPTS.filter((p) => args.prompts.includes(p.id));
  const pcmByPrompt = {};
  for (const prompt of prompts) {
    pcmByPrompt[prompt.id] = await preparePrompt(prompt, { inputsDir, elevenlabsKeyFile: args.elevenlabsKeyFile, codec, elevenlabs: deps.elevenlabs });
    print(`input ${prompt.id}: ${(pcmByPrompt[prompt.id].length / BYTES_PER_SECOND).toFixed(1)} s`);
  }

  const budget = createBudget(args.maxAudioS);
  const summary = {
    startedAt: new Date().toISOString(),
    maxAudioS: args.maxAudioS,
    instructions: INSTRUCTIONS,
    latencyNote: 'gpt-live: from the end of the prompt audio (includes the model\'s own end-of-turn detection); gpt-realtime: from response.create after a manual commit (no turn detection).',
    prompts: prompts.map((p) => ({ id: p.id, text: p.text, inputS: +(pcmByPrompt[p.id].length / BYTES_PER_SECOND).toFixed(2) })),
    samples: [],
    aborted: null,
  };
  const writeSummary = () => {
    summary.totalAnswerS = +budget.usedS().toFixed(2);
    fs.writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  };

  // Voice by voice across the engines, so a run cut short by the budget
  // still has the first voices of both engines.
  const rounds = Math.max(...args.engines.map((e) => args.voices[e].length));
  try {
    for (let round = 0; round < rounds; round += 1) {
      for (const engine of args.engines) {
        const spec = ENGINES[engine];
        const voice = args.voices[engine][round];
        if (!voice) continue;
        for (const prompt of prompts) {
          const name = `${spec.label}-${voice}-${prompt.id}`;
          const eventsFile = path.join(eventsDir, `${name}.jsonl`);
          fs.writeFileSync(eventsFile, '');
          const log = (event) => fs.appendFileSync(eventsFile, `${JSON.stringify({ t: Date.now(), ...loggable(event) })}\n`);
          const sample = { engine: spec.label, voice, prompt: prompt.id, file: null };
          summary.samples.push(sample);
          const common = { key, url: urls[engine], model: spec.model, voice, promptPcm: pcmByPrompt[prompt.id], budget, timing, WebSocketImpl, log };
          try {
            const result = engine === 'live' ? await auditionLive(common) : await auditionRealtime(common);
            const { audio, greetingAudio, ...rest } = result;
            Object.assign(sample, rest, { durationS: +(audio.length / BYTES_PER_SECOND).toFixed(2) });
            if (engine === 'live') sample.greetingFile = null;
            if (greetingAudio?.length) {
              const file = path.join(outDir, `${name}-greeting.ogg`);
              await codec.encode(greetingAudio, file);
              sample.greetingFile = path.basename(file);
            }
            if (audio.length) {
              const file = path.join(outDir, `${name}.ogg`);
              await codec.encode(audio, file);
              sample.file = path.basename(file);
            } else {
              sample.error = 'no spoken answer';
            }
            if (sample.greetingFile) print(`${name}: greeted first (${sample.greetingS} s) — ${sample.greetingTranscript || '(no transcript)'}`);
            print(`${name}: first audio ${sample.firstAudioMs ?? '-'} ms, ${sample.durationS} s — ${sample.transcript || '(no transcript)'}`);
          } catch (err) {
            if (err.code === 'budget-exceeded') throw err;
            sample.error = err.message;
            print(`${name}: FAILED — ${err.message}`);
          }
          writeSummary();
        }
      }
    }
  } catch (err) {
    summary.aborted = err.message;
    writeSummary();
    throw err;
  }
  summary.finishedAt = new Date().toISOString();
  writeSummary();
  print(`done: ${summary.samples.filter((s) => s.file).length}/${summary.samples.length} samples, ${summary.totalAnswerS} s of answers, in ${outDir}`);
  return summary;
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    console.error('usage: talk-openai-audition.js --openai-key-file <file> [--elevenlabs-key-file <file>] --out <dir> [--engine live | --engines live,realtime] [--live-voices a,b,c] [--realtime-voices a,b,c] [--prompts ids] [--max-audio-s 180]');
    process.exitCode = 2;
    return;
  }
  try {
    await runAudition(args);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  runAudition,
  synthesizeElevenLabs,
  ENGINES,
  PROMPTS,
  INSTRUCTIONS,
  LIVE_INSTRUCTIONS,
  HARD_MAX_AUDIO_S,
  MAX_ANSWER_S,
};
