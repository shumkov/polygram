#!/usr/bin/env node
/**
 * talk-openai-probe — a real GPT-Live session through the voice call's own
 * configuration and server code, for a smoke test before a phone call.
 *
 *   node scripts/talk-openai-probe.js --key-file /home/shumabit/.config/polygram/openai-stt.key
 *        (--audio prompt.m4a | --elevenlabs-key-file /home/shumabit/.config/polygram/elevenlabs.key
 *         [--text "Проверь, сколько новых заказов пришло сегодня."])
 *        [--then-text "Посчитай, сколько мы потратили на рекламу в ноябре."
 *         | --follow-up-text "А какая была пятая кампания?" --expect Songkran]
 *        [--result-file /tmp/result.txt]
 *        [--barge-in-text "Стоп, подожди, у меня вопрос." [--barge-in-instruction]]
 *        [--voice marin] [--backend-model gpt-6-luna] [--out ./probe]
 *   node scripts/talk-openai-probe.js --key-file … --webrtc-check [--standby]
 *
 * Run on the VPS as the bot's user (the key file must be that user's, mode
 * 0600). The browser's WebRTC is not available here, so the session is
 * opened over the Live WebSocket (wss://api.openai.com/v1/live/sessions)
 * with the same session configuration the talk service sends, minus what
 * only WebRTC and SIP sessions take (the data-channel lock, standby). A
 * sideband is then attached and driven by the talk service's own code
 * (lib/talk/openai-live.js, lib/talk/openai-call.js) with the stub tasks,
 * so nothing reaches the daemon or a chat.
 *
 * --webrtc-check instead sends the talk service's own WebRTC create
 * (POST /v1/live/sessions) with a synthetic audio-only offer, no data
 * channel, and reports whether Live accepts it. It asks for what calls ask
 * for by default, wake_policy alone (wait for the first words, then stay
 * active); with --standby also idle_timeout_s 60 (pauses). A created session
 * is closed at once; no audio flows (about 15 s billed at creation).
 *
 * The prompt is spoken audio, streamed at real time like a microphone:
 * --audio (any file ffmpeg reads), or --text read aloud by ElevenLabs
 * text-to-speech with --elevenlabs-key-file (a default sentence when --text
 * is left out). A typed prompt is not offered: GPT-Live answers an appended
 * instruction but does not delegate from one. ffmpeg decodes either. The
 * probe then checks, in
 * order: the session started; the sideband attached; the model delegated;
 * the backend called ask_agent with a task; the stub result went out as
 * commentary and was acknowledged; the model spoke after it; the session
 * closed with its usage. With --then-text a second prompt is spoken once the
 * first result was, and the probe checks that the model delegated it too
 * and that the backend called ask_agent for it (the talk service's own
 * delegation log lines show what each delegation did). --result-file makes
 * every stub task return that text (at most 3,000 characters, what the
 * daemon keeps) instead of the canned line. With --follow-up-text a
 * question about the result is spoken once the result was, and the probe
 * checks that the model answered, that the answer holds the --expect text
 * (pick one that only the whole answer has, not the spoken gist), and that
 * no new task was started. With --barge-in-text the prompt should ask for
 * a long spoken answer (general knowledge: nothing is delegated); once the
 * model has spoken 2 s of it, the barge-in text is spoken over it, and the
 * probe measures on the session timeline how long the model kept talking
 * over the caller (its voiced output after the barge-in until its first
 * gap). --barge-in-instruction also sends the talk service's barge-in
 * instruction 300 ms in, as the call page does when it hears the caller
 * over the talker.
 *
 * Cost guard: the session is closed after --max-s seconds (default 90, at
 * most 180): about $0.05 a minute plus a few backend tokens. The key goes
 * only into the Authorization header and is never printed. --out writes
 * the reply as a WAV file and the events (audio replaced by its size) as
 * JSON lines.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const live = require('../lib/talk/openai-live');
const { createLiveCall, speechLevel, SPEECH_RMS } = require('../lib/talk/openai-call');
const { createStubTasks } = require('../lib/talk/stub-tasks');
const { readApiKey: readElevenLabsKey } = require('../lib/talk/elevenlabs');
const { synthesizeRaw } = require('../lib/telegram/tts-elevenlabs');

const PROMPTS = path.join(__dirname, '..', 'voice-call', 'openai-live.json');
const SAMPLE_RATE = 24_000;
const CHUNK_MS = 40;
const HARD_MAX_S = 180;
const DEFAULT_TEXT = 'Проверь, пожалуйста, сколько новых заказов пришло сегодня.';
const MAX_RESULT_CHARS = 3_000;
const TTS_TIMEOUT_MS = 30_000;

// The standby the WebRTC check asks for: the largest idle timeout Live takes.
const CHECK_IDLE_TIMEOUT_S = 60;

const DEFAULT_TIMING = {
  connectTimeoutMs: 15_000,
  // Silence before the prompt, then how long the probe waits for each step.
  leadInMs: 1_500,
  stubDelayMs: 4_000,
  // The model has spoken the result once its output has been quiet this long.
  spokenQuietMs: 3_000,
  closeWaitMs: 5_000,
  // Barge-in: the model's voiced output before the barge-in prompt starts,
  // and when the page would have detected it.
  bargeAfterMs: 2_000,
  bargeDetectMs: 300,
};
// A gap in the model's voiced output this long ends its talking over a
// barge-in.
const OVERRUN_GAP_MS = 300;

/**
 * How long the model kept talking after `at` (ms on the session timeline):
 * its voiced output segments ([start, end]) from `at` until the first gap
 * of OVERRUN_GAP_MS; a reply after the gap does not count.
 */
function overrunAfter(segments, at) {
  let end = at;
  for (const [start, stop] of [...segments].sort((a, b) => a[0] - b[0])) {
    if (stop <= at) continue;
    if (start - end > OVERRUN_GAP_MS) break;
    end = Math.max(end, stop);
  }
  return end - at;
}

function fail(message) {
  throw Object.assign(new Error(message), { code: 'usage' });
}

function parseArgs(argv) {
  const args = {
    keyFile: null, audio: null, text: null, thenText: null, followUpText: null, expect: null, resultFile: null, bargeInText: null, bargeInInstruction: false, elevenlabsKeyFile: null, voice: 'marin', backendModel: undefined, standby: false, webrtcCheck: false, out: null, maxS: 90,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) fail(`${a} needs a value`); return argv[++i]; };
    if (a === '--key-file') args.keyFile = next();
    else if (a === '--audio') args.audio = next();
    else if (a === '--text') args.text = next();
    else if (a === '--then-text') args.thenText = next();
    else if (a === '--follow-up-text') args.followUpText = next();
    else if (a === '--expect') args.expect = next();
    else if (a === '--result-file') args.resultFile = next();
    else if (a === '--barge-in-text') args.bargeInText = next();
    else if (a === '--barge-in-instruction') args.bargeInInstruction = true;
    else if (a === '--elevenlabs-key-file') args.elevenlabsKeyFile = next();
    else if (a === '--voice') args.voice = next();
    else if (a === '--backend-model') args.backendModel = next();
    else if (a === '--standby') args.standby = true;
    else if (a === '--webrtc-check') args.webrtcCheck = true;
    else if (a === '--out') args.out = next();
    else if (a === '--max-s') args.maxS = Number(next());
    else fail(`unknown argument: ${a}`);
  }
  if (!args.keyFile || !path.isAbsolute(args.keyFile)) fail('--key-file must be an absolute path');
  if (args.audio && args.text) fail('give --audio or --text, not both');
  if (args.standby && !args.webrtcCheck) {
    fail('--standby needs --webrtc-check: Live takes standby on WebRTC and SIP sessions only, not on the WebSocket the probe talks over');
  }
  if (args.webrtcCheck && (args.audio || args.text || args.elevenlabsKeyFile || args.out)) {
    fail('--webrtc-check sends no audio: drop --audio, --text, --elevenlabs-key-file and --out');
  }
  if (args.elevenlabsKeyFile && !path.isAbsolute(args.elevenlabsKeyFile)) fail('--elevenlabs-key-file must be an absolute path');
  if (args.thenText && !args.elevenlabsKeyFile) fail('--then-text needs --elevenlabs-key-file: the second prompt is spoken too');
  if (args.thenText && args.followUpText) fail('give --then-text or --follow-up-text, not both: each is the second prompt');
  if (args.followUpText && !args.elevenlabsKeyFile) fail('--follow-up-text needs --elevenlabs-key-file: the follow-up is spoken too');
  if (args.followUpText && !args.expect) fail('--follow-up-text needs --expect: the text its answer must hold');
  if (args.resultFile && !path.isAbsolute(args.resultFile)) fail('--result-file must be an absolute path');
  if (args.bargeInText && !args.elevenlabsKeyFile) fail('--barge-in-text needs --elevenlabs-key-file: it is spoken over the answer');
  if (args.bargeInText && (args.thenText || args.followUpText)) fail('--barge-in-text stands alone: drop --then-text and --follow-up-text');
  if (args.bargeInInstruction && !args.bargeInText) fail('--barge-in-instruction needs --barge-in-text');
  if (args.audio && args.elevenlabsKeyFile) fail('give --audio or --elevenlabs-key-file, not both');
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(args.voice)) fail('--voice must be a GPT-Live voice name');
  if (args.backendModel && !/^[A-Za-z0-9._:()-]{1,80}$/.test(args.backendModel)) fail('--backend-model is not a model name');
  if (!Number.isFinite(args.maxS) || args.maxS < 20 || args.maxS > HARD_MAX_S) fail(`--max-s must be from 20 to ${HARD_MAX_S}`);
  if (!args.webrtcCheck && !args.audio) {
    // GPT-Live delegates from speech, not from an appended instruction.
    if (!args.elevenlabsKeyFile) fail('give --audio <file>, or --elevenlabs-key-file (with an optional --text) to speak the prompt: a typed prompt does not make GPT-Live delegate');
    if (!args.text) args.text = DEFAULT_TEXT;
  }
  return args;
}

/** An audio file, or audio bytes, → PCM16LE mono 24 kHz, through ffmpeg. */
function decodeAudio(input) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.isBuffer(input);
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', bytes ? 'pipe:0' : input, '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(SAMPLE_RATE), '-ac', '1', 'pipe:1'], { stdio: [bytes ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    child.on('error', () => reject(new Error('ffmpeg is needed to decode the prompt')));
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg failed: ${err.trim().split('\n').pop()}`))));
    if (bytes) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

/**
 * The prompt read aloud by ElevenLabs (MP3). The key goes only into the
 * xi-api-key header; redirects are refused; an error body is not read.
 */
async function speakText(text, keyFile, fetchImpl) {
  let key;
  try { key = readElevenLabsKey(keyFile, fs.readFileSync); } catch { throw new Error('the ElevenLabs key file cannot be read'); }
  const request = async (url, { auth: _auth, isQuotaError: _quota, ...init }) => {
    const res = await fetchImpl(url, { ...init, headers: { ...init.headers, 'xi-api-key': key }, redirect: 'error', signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      throw new Error(`ElevenLabs text-to-speech failed: HTTP ${res.status}`);
    }
    return res;
  };
  return (await synthesizeRaw(text, {}, { request })).audio;
}

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24); header.writeUInt32LE(SAMPLE_RATE * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Event log entries keep every field but audio payloads.
function loggable(event) {
  const copy = { ...event };
  for (const field of ['delta', 'audio']) {
    if (typeof copy[field] === 'string' && copy[field].length > 200) copy[field] = `<${Buffer.from(copy[field], 'base64').length} bytes>`;
  }
  return copy;
}

/** The primary WebSocket: JSON in and out, open resolves once connected. */
function openPrimary(url, key, { WebSocketImpl, timeoutMs, onEvent }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url, { headers: { Authorization: `Bearer ${key}` } });
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error(`connect timeout after ${timeoutMs} ms`)); }, timeoutMs);
    ws.addEventListener('message', (msg) => {
      let event;
      try { event = JSON.parse(typeof msg.data === 'string' ? msg.data : Buffer.from(msg.data).toString('utf8')); } catch { return; }
      onEvent(event);
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('the Live WebSocket failed (check the key, model access and network)')); });
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({ send: (event) => { if (ws.readyState === 1) ws.send(JSON.stringify(event)); }, close: () => { try { ws.close(1000); } catch {} } });
    });
  });
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Runs the probe. `deps` is for tests: { WebSocket, liveUrl, sidebandBase, timing, print, now,
 * fetch (ElevenLabs), decodeAudio }.
 * @returns {Promise<{ ok: boolean, checks: object[], sessionId: ?string, usageSeconds: ?number }>}
 */
async function runProbe(args, deps = {}) {
  const WebSocketImpl = deps.WebSocket || globalThis.WebSocket;
  if (typeof WebSocketImpl !== 'function') throw new Error('this Node has no WebSocket; use Node 22 or newer');
  const timing = { ...DEFAULT_TIMING, ...(deps.timing || {}) };
  const print = deps.print || ((line) => console.log(line));
  const now = deps.now || Date.now;
  const key = live.readOpenAIKey(args.keyFile);
  const prompts = JSON.parse(fs.readFileSync(PROMPTS, 'utf8'));
  const decode = deps.decodeAudio || decodeAudio;
  const promptPcm = await decode(args.audio || await speakText(args.text, args.elevenlabsKeyFile, deps.fetch || globalThis.fetch));
  if (!promptPcm.length) throw new Error('the prompt decoded to no audio');
  const second = args.thenText || args.followUpText || args.bargeInText;
  const thenPcm = second ? await decode(await speakText(second, args.elevenlabsKeyFile, deps.fetch || globalThis.fetch)) : null;
  let resultText = null;
  if (args.resultFile) {
    resultText = fs.readFileSync(args.resultFile, 'utf8').trim();
    if (!resultText || resultText.length > MAX_RESULT_CHARS) throw new Error(`--result-file must hold 1 to ${MAX_RESULT_CHARS} characters`);
  }

  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail });
    print(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const events = [];
  const record = (from, event) => events.push({ t: now(), from, ...loggable(event) });
  const outputAudio = [];

  // The engine's own configuration, as far as a WebSocket takes it.
  const session = live.buildSessionConfig({
    prompts,
    call: { callerName: 'Ivan', chatLabel: 'probe', context: '' },
    settings: { voice: args.voice, idleTimeoutS: 0 },
    backendModel: args.backendModel,
    now: now(),
  });
  delete session.client;
  session.audio = { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, output: session.audio.output };

  let started = null;
  let startError = null;
  let closedEvent = null;
  const primary = await openPrimary(deps.liveUrl || `${live.SIDEBAND_BASE}/v1/live/sessions`, key, {
    WebSocketImpl,
    timeoutMs: timing.connectTimeoutMs,
    onEvent: (event) => {
      record('primary', event);
      if (event.type === 'session.started') started = event;
      else if (event.type === 'error' && !started) startError = event.error;
      else if (event.type === 'session.closed') closedEvent = closedEvent || event;
      else if (event.type === 'session.output_audio.delta' && typeof event.delta === 'string') outputAudio.push(Buffer.from(event.delta, 'base64'));
    },
  });

  const deadline = now() + args.maxS * 1000;
  let sideband = null;
  let controller = null;
  let micTimer = null;
  const result = { ok: false, checks, sessionId: null, usageSeconds: null };
  try {
    primary.send({ type: 'session.start', session });
    for (let waited = 0; !started && !startError && waited < timing.connectTimeoutMs; waited += 50) await delay(50);
    if (!started) {
      const code = startError ? [startError.code, startError.param].filter(Boolean).join(' ') : 'timeout';
      check('session started', false, code);
      return result;
    }
    result.sessionId = started.session?.id ?? null;
    check('session started', Boolean(result.sessionId), `model ${session.model}, voice ${args.voice}, backend ${session.delegation.responses.model}`);

    // The microphone never stops: silence, the prompt, silence (and with
    // --then-text, the second prompt, silence).
    const chunkBytes = (SAMPLE_RATE * 2 * CHUNK_MS) / 1000;
    const silence = Buffer.alloc(chunkBytes);
    let promptAt = null;
    let playing = promptPcm;
    let promptOffset = 0;
    // The input sent so far: the session timeline's position, for a barge-in.
    let inputSentMs = 0;
    micTimer = setInterval(() => {
      inputSentMs += CHUNK_MS;
      let chunk = silence;
      if (promptAt !== null && now() >= promptAt && promptOffset < playing.length) {
        chunk = playing.subarray(promptOffset, promptOffset + chunkBytes);
        promptOffset += chunkBytes;
      }
      primary.send({ type: 'session.input_audio.append', audio: chunk.toString('base64') });
    }, CHUNK_MS);
    micTimer.unref?.();

    // The talk service's own sideband and call controller, with stub tasks.
    const observed = {
      delegated: false, delegations: 0, task: null, tasks: [], outputSent: false, appendSent: null, ackAt: null, spokenAfterAck: '', lastOutputAt: 0,
      secondAt: null, spokenAfterSecond: '',
      // The model's voiced output on the session timeline, for a barge-in.
      voicedSegments: [], voicedOutputMs: 0,
    };
    const call = { callId: 'probe-call', callerName: 'Ivan', tasks: new Map(), taskCount: 0, turns: [] };
    const stub = createStubTasks({ delayMs: timing.stubDelayMs });
    sideband = live.createSideband({
      sessionId: result.sessionId, getKey: () => key, WebSocketImpl, base: deps.sidebandBase || live.SIDEBAND_BASE,
      logger: { log: (m) => print(`  ${m}`), error: (m) => print(`  ${m}`) },
      onEvent: (event) => {
        record('sideband', event);
        if (event.type === 'session.delegation.created') { observed.delegated = true; observed.delegations += 1; }
        if (event.type === 'session.commentary.appended' && observed.appendSent && event.client_event_id === observed.appendSent) observed.ackAt = now();
        if (event.type === 'session.output_transcript.delta' && typeof event.delta === 'string') {
          observed.lastOutputAt = now();
          if (observed.ackAt || observed.appendSent) observed.spokenAfterAck += event.delta;
          if (observed.secondAt !== null) observed.spokenAfterSecond += event.delta;
        }
        if (event.type === 'session.output_audio.delta' && speechLevel(event.delta) >= SPEECH_RMS) {
          observed.lastOutputAt = now();
          if (Number.isFinite(event.start_ms) && Number.isFinite(event.end_ms) && event.end_ms > event.start_ms) {
            observed.voicedSegments.push([event.start_ms, event.end_ms]);
            observed.voicedOutputMs += event.end_ms - event.start_ms;
          }
        }
        controller?.handleEvent(event);
      },
    });
    // Watch what the controller sends without changing it.
    const send = sideband.send.bind(sideband);
    sideband.send = (event) => {
      record('sent', event);
      if (event.type === 'response.item.create') observed.outputSent = true;
      if (event.type === 'session.commentary.append') observed.appendSent = event.event_id;
      return send(event);
    };
    controller = createLiveCall({
      call, sideband,
      tasks: {
        submit: async (task) => { observed.task = observed.task ?? task; observed.tasks.push(task); return { taskId: stub.submit(call, task) }; },
        refresh: async (taskId) => {
          const status = stub.status(call, taskId);
          return status?.state === 'done' && resultText ? { ...status, result: resultText } : status;
        },
      },
      logger: { log: (m) => print(`  ${m}`), error: (m) => print(`  ${m}`) },
      ref: 'probe',
    });
    try {
      await sideband.attach();
      check('sideband attached', true);
    } catch (err) {
      check('sideband attached', false, err.code || err.message);
      return result;
    }

    await delay(timing.leadInMs);
    promptAt = now();
    print(`  prompt: ${(promptPcm.length / (SAMPLE_RATE * 2)).toFixed(1)} s of audio${args.text ? ` (${args.text})` : ''}`);

    const waitUntil = async (predicate) => {
      while (!predicate()) {
        if (now() >= deadline || closedEvent) return false;
        await delay(100);
      }
      return true;
    };
    if (args.bargeInText) {
      // A long answer, then the barge-in spoken over it.
      const talking = await waitUntil(() => observed.voicedOutputMs >= timing.bargeAfterMs);
      check('the model is answering at length', talking, `${observed.voicedOutputMs} ms of voiced output`);
      if (talking) {
        const bargeAt = inputSentMs;
        playing = thenPcm;
        promptOffset = 0;
        promptAt = now();
        print(`  barge-in: ${(thenPcm.length / (SAMPLE_RATE * 2)).toFixed(1)} s of audio (${args.bargeInText}) at ${bargeAt} ms on the timeline${args.bargeInInstruction ? ', with the instruction' : ''}`);
        if (args.bargeInInstruction) setTimeout(() => controller.bargeIn(), timing.bargeDetectMs).unref?.();
        const quiet = await waitUntil(() => now() - promptAt >= 1_500 && now() - observed.lastOutputAt >= timing.spokenQuietMs);
        result.bargeOverrunMs = overrunAfter(observed.voicedSegments, bargeAt);
        check('the model stopped after the barge-in', quiet, `it talked ${result.bargeOverrunMs} ms over the caller`);
      }
      return result;
    }
    check('the model delegated', await waitUntil(() => observed.delegated));
    check('the backend called ask_agent with a task', await waitUntil(() => observed.task !== null), observed.task ? `${observed.task.length} chars` : '');
    check('the backend got the task id back', await waitUntil(() => observed.outputSent));
    check('the stub result went out as commentary', await waitUntil(() => observed.appendSent !== null));
    const acked = await waitUntil(() => observed.ackAt !== null);
    check('the commentary was acknowledged', acked);
    const spoken = await waitUntil(() => observed.spokenAfterAck.trim() && now() - observed.lastOutputAt >= timing.spokenQuietMs);
    check('the model spoke the result', spoken, spoken ? `${observed.spokenAfterAck.trim().length} chars of transcript` : '');
    if (thenPcm && spoken) {
      await delay(timing.leadInMs);
      playing = thenPcm;
      promptOffset = 0;
      promptAt = now();
      observed.secondAt = promptAt;
      print(`  second prompt: ${(thenPcm.length / (SAMPLE_RATE * 2)).toFixed(1)} s of audio (${second})`);
      if (args.thenText) {
        check('the second request: the model delegated', await waitUntil(() => observed.delegations >= 2), `${observed.delegations} delegations`);
        check('the second request: the backend called ask_agent', await waitUntil(() => observed.tasks.length >= 2), observed.tasks[1] ? `${observed.tasks[1].length} chars` : '');
      } else {
        const answered = await waitUntil(() => observed.spokenAfterSecond.trim() && now() - observed.lastOutputAt >= timing.spokenQuietMs);
        check('the follow-up: the model answered', answered, answered ? `${observed.spokenAfterSecond.trim().length} chars of transcript` : '');
        const heard = observed.spokenAfterSecond.toLowerCase().includes(args.expect.toLowerCase());
        check('the follow-up: the answer has the expected text', heard, heard ? '' : `not in: ${observed.spokenAfterSecond.trim().slice(0, 200)}`);
        check('the follow-up: no new task', observed.tasks.length === 1, `${observed.tasks.length} tasks, ${observed.delegations} delegations`);
      }
    }
  } finally {
    if (micTimer) clearInterval(micTimer);
    if (result.sessionId) {
      const close = controller && sideband?.isOpen() ? controller.close({ waitMs: timing.closeWaitMs }) : null;
      if (!close) primary.send({ type: 'session.close' });
      const closed = close ? await close : null;
      for (let waited = 0; !closedEvent && !closed?.confirmed && waited < timing.closeWaitMs; waited += 100) await delay(100);
      const usage = closed?.confirmed ? closed.seconds : closedEvent?.usage?.seconds;
      result.usageSeconds = Number.isFinite(usage) ? usage : null;
      check('the session closed', Boolean(closed?.confirmed || closedEvent), result.usageSeconds !== null ? `${result.usageSeconds} s billed` : 'unconfirmed');
    }
    sideband?.close();
    primary.close();
    if (args.out) {
      const dir = path.resolve(args.out);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
      fs.writeFileSync(path.join(dir, 'reply.wav'), wav(Buffer.concat(outputAudio)));
      print(`  wrote ${path.join(dir, 'events.jsonl')} and reply.wav`);
    }
  }
  result.ok = checks.every((c) => c.ok);
  print(result.ok ? 'probe passed' : 'probe FAILED');
  return result;
}

/**
 * A WebRTC offer with one audio track and no data channel, as a browser
 * would send it, with fresh ICE credentials and a random DTLS fingerprint.
 * Live answers it without media flowing; nothing ever connects to it.
 */
function syntheticOffer() {
  const hex = (n) => crypto.randomBytes(n).toString('hex');
  const fingerprint = crypto.randomBytes(32).toString('hex').toUpperCase().match(/../g).join(':');
  return [
    'v=0', `o=- ${BigInt(`0x${hex(7)}`)} 2 IN IP4 127.0.0.1`, 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=rtcp:9 IN IP4 0.0.0.0',
    `a=ice-ufrag:${hex(4)}`, `a=ice-pwd:${hex(12)}`, 'a=ice-options:trickle', `a=fingerprint:sha-256 ${fingerprint}`,
    'a=setup:actpass', 'a=mid:0', 'a=sendrecv', 'a=rtcp-mux', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
  ].join('\r\n').concat('\r\n');
}

/**
 * --webrtc-check: the talk service's own WebRTC create, from a synthetic
 * audio-only offer, then an immediate close. `deps` is for tests:
 * { fetch, apiBase, WebSocket, sidebandBase, timing, print }.
 */
async function runWebrtcCheck(args, deps = {}) {
  const print = deps.print || ((line) => console.log(line));
  const timing = { ...DEFAULT_TIMING, ...(deps.timing || {}) };
  const fetchImpl = deps.fetch || globalThis.fetch;
  const apiBase = deps.apiBase || live.API_BASE;
  const WebSocketImpl = deps.WebSocket || globalThis.WebSocket;
  const key = live.readOpenAIKey(args.keyFile);
  const prompts = JSON.parse(fs.readFileSync(PROMPTS, 'utf8'));
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail });
    print(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const session = live.buildSessionConfig({
    prompts,
    call: { callerName: 'Ivan', chatLabel: 'probe', context: '' },
    settings: { voice: args.voice, idleTimeoutS: args.standby ? CHECK_IDLE_TIMEOUT_S : null },
    backendModel: args.backendModel,
    now: Date.now(),
  });
  const what = `${args.standby ? `wake_policy with idle_timeout_s ${CHECK_IDLE_TIMEOUT_S}` : 'wake_policy alone (the call default)'}, data channel locked, offer without a data channel`;
  let created;
  try {
    created = await live.createLiveSession({ key, session, offer: syntheticOffer(), fetchImpl, apiBase });
  } catch (err) {
    const api = [err.apiCode, err.apiParam].filter(Boolean).join(' ');
    const offerRefused = typeof err.apiParam === 'string' && err.apiParam.startsWith('transport');
    check('Live accepted the engine\'s WebRTC session', false, `${err.code}${api ? ` ${api}` : ''}${offerRefused ? ' (the synthetic offer was refused: this says nothing of the session settings)' : ''}`);
    return { ok: false, checks, sessionId: null };
  }
  check('Live accepted the engine\'s WebRTC session', true, what);
  // Close it at once: over a sideband of our own, else by hangup.
  let closed = null;
  try {
    const sideband = live.createSideband({
      sessionId: created.sessionId, getKey: () => key, WebSocketImpl, base: deps.sidebandBase || live.SIDEBAND_BASE,
      onEvent: (event) => { if (event.type === 'session.closed') closed = event; },
      logger: { log: () => {}, error: () => {} }, reattachDelaysMs: [],
    });
    await sideband.attach();
    sideband.send({ type: 'session.close', event_id: 'probe_close' });
    for (let waited = 0; !closed && waited < timing.closeWaitMs; waited += 100) await delay(100);
    sideband.close();
  } catch {
    // No sideband: the hangup below.
  }
  const hungUp = closed ? false : await live.hangupLiveSession({ key, sessionId: created.sessionId, fetchImpl, apiBase });
  const seconds = closed?.usage?.seconds;
  check('the session closed', Boolean(closed) || hungUp, closed ? `${Number.isFinite(seconds) ? `${seconds} s billed` : 'closed'}` : hungUp ? 'hung up' : 'not confirmed');
  const ok = checks.every((c) => c.ok);
  print(ok ? 'webrtc check passed' : 'webrtc check FAILED');
  return { ok, checks, sessionId: created.sessionId };
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); } catch (err) {
    console.error(err.message);
    console.error('usage: talk-openai-probe.js --key-file <file> (--audio <file> | --elevenlabs-key-file <file> [--text "<prompt>"]'
      + ' [--then-text "<prompt>" | --follow-up-text "<question>" --expect "<text>"]) [--result-file <file>] [--voice marin] [--backend-model gpt-6-luna] [--out <dir>] [--max-s 90]');
    console.error('       talk-openai-probe.js --key-file <file> --webrtc-check [--standby] [--voice marin] [--backend-model gpt-6-luna]');
    process.exitCode = 2;
    return;
  }
  try {
    const result = args.webrtcCheck ? await runWebrtcCheck(args) : await runProbe(args);
    process.exitCode = result.ok ? 0 : 1;
  } catch (err) {
    console.error(err.code === 'OPENAI_KEY_UNAVAILABLE' ? `the key file cannot be used (${err.cause}): it must be this user's, mode 0600` : err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { parseArgs, runProbe, runWebrtcCheck, syntheticOffer, decodeAudio, overrunAfter, DEFAULT_TEXT, HARD_MAX_S };
