'use strict';

// The OpenAI voice audition is run by hand on the VPS with a real, paid key,
// so everything that would waste money or leak the key has to be right
// before that first run: the request shapes each engine expects, the key
// travelling only in the Authorization header, the spend cap aborting the
// run, and one engine's failure not costing the other engine's samples.
// These tests drive the script over real sockets against a fake server.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { startFakeWsServer } = require('./_helpers/fake-ws-server');
const { parseArgs, runAudition, synthesizeElevenLabs, INSTRUCTIONS, HARD_MAX_AUDIO_S } = require('../scripts/talk-openai-audition');

const KEY = 'sk-test-SECRET-key-0123456789';
const RATE = 24000;
const TIMING = {
  chunkMs: 20, pace: 1, quietMs: 150, firstAudioTimeoutMs: 800, greetingQuietMs: 60,
  greetingMaxMs: 1000, connectTimeoutMs: 2000, closeWaitMs: 500, responseTimeoutMs: 2000,
};

// PCM16 of `seconds` length; `level` 0 is silence.
const pcm = (seconds, level = 1000) => {
  const buf = Buffer.alloc(Math.round(RATE * seconds) * 2);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(level, i);
  return buf;
};
const b64 = (buf) => buf.toString('base64');

let dir;
let keyFile;
let out;
let printed;
const fakeCodec = () => {
  const calls = { encode: [], decode: [] };
  return {
    calls,
    decode: async (file) => { calls.decode.push(file); return pcm(0.1); },
    encode: async (data, file) => { calls.encode.push(file); fs.writeFileSync(file, data); },
  };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-audition-'));
  keyFile = path.join(dir, 'openai.key');
  fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  out = path.join(dir, 'out');
  // A recorded prompt is used as is, so most tests need no ElevenLabs.
  fs.mkdirSync(path.join(out, 'inputs'), { recursive: true });
  fs.writeFileSync(path.join(out, 'inputs', 'ru-tasks.pcm'), pcm(0.1));
  printed = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const baseArgs = (extra = []) => parseArgs(['--openai-key-file', keyFile, '--out', out, '--prompts', 'ru-tasks', ...extra]);
const readSummary = () => JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8'));
const everythingWritten = () => {
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
  walk(out);
  return files.map((f) => fs.readFileSync(f, 'latin1')).join('\n') + printed.join('\n');
};

// GPT-Live behaves like a person on the line: it hears the prompt, waits for
// the silence after it, then speaks; it never says when it is done. Like
// the real service, it streams output audio continuously in real time from
// the moment the session starts, silence included (seen on the VPS: one
// 100 ms delta every 100 ms before anything was said).
const FRAME_MS = 20;
const FRAME_BYTES = (RATE * FRAME_MS / 1000) * 2;
const frames = (buf) => { const out = []; for (let o = 0; o < buf.length; o += FRAME_BYTES) out.push(buf.subarray(o, o + FRAME_BYTES)); return out; };

function liveServer({ answer = pcm(0.5), greeting = null, error = null } = {}) {
  return (conn) => {
    let heardSpeech = false;
    let answered = false;
    let timer = null;
    const queue = [];
    const stream = () => {
      if (greeting) {
        queue.push(...frames(greeting));
        conn.send({ type: 'session.output_transcript.delta', delta: 'Привет, Иван!' });
      }
      timer = setInterval(() => {
        conn.send({ type: 'session.output_audio.delta', delta: b64(queue.shift() || Buffer.alloc(FRAME_BYTES)) });
      }, FRAME_MS);
    };
    conn.onMessage((msg) => {
      if (msg.type === 'session.start') {
        if (error) { conn.send({ type: 'error', error: { type: 'invalid_request_error', code: error, message: 'nope' } }); return; }
        conn.send({ type: 'session.started', session: { id: 'live_sess_1', status: 'active' } });
        stream();
      } else if (msg.type === 'session.input_audio.append') {
        const loud = Buffer.from(msg.audio, 'base64').some((b) => b !== 0);
        if (loud) heardSpeech = true;
        else if (heardSpeech && !answered) {
          answered = true;
          conn.send({ type: 'session.input_transcript.delta', delta: 'Привет! Какие у меня задачи?', start_ms: 0, end_ms: 900 });
          queue.push(...frames(answer));
          if (answer.length) {
            conn.send({ type: 'session.output_transcript.delta', delta: 'В 11 звонок ' });
            conn.send({ type: 'session.output_transcript.delta', delta: 'с поставщиком льна.' });
          }
        }
      } else if (msg.type === 'session.close') {
        clearInterval(timer);
        conn.send({ type: 'session.closed', usage: { seconds: 2 } });
        conn.close();
      }
    });
  };
}

function realtimeServer({ answer = pcm(0.4) } = {}) {
  return (conn) => {
    conn.send({ type: 'session.created', session: { id: 'rt_sess_1' } });
    conn.onMessage((msg) => {
      if (msg.type === 'session.update') conn.send({ type: 'session.updated', session: msg.session });
      else if (msg.type === 'response.create') {
        conn.send({ type: 'response.output_audio.delta', delta: b64(answer) });
        conn.send({ type: 'response.output_audio_transcript.delta', delta: 'Hi Ivan' });
        conn.send({ type: 'response.output_audio_transcript.done', transcript: 'Hi Ivan, three things today.' });
        conn.send({ type: 'response.done', response: { status: 'completed', usage: { output_token_details: { audio_tokens: 42 } } } });
      }
    });
  };
}

describe('GPT-Live sample', () => {
  test('starts a fixed session, streams the prompt like a microphone and saves the answer with its measurements', async () => {
    const srv = await startFakeWsServer(liveServer());
    const codec = fakeCodec();
    try {
      await runAudition(baseArgs(['--engines', 'live', '--live-voices', 'marin']), { urls: { live: srv.url('/v1/live/sessions') }, codec, timing: TIMING, print: (l) => printed.push(l) });
    } finally { await srv.close(); }

    const [conn] = srv.connections;
    assert.equal(conn.req.headers.authorization, `Bearer ${KEY}`);
    assert.equal(conn.req.url, '/v1/live/sessions', 'the key and model never go in the URL');
    const start = conn.messages[0];
    assert.equal(start.type, 'session.start');
    assert.equal(start.session.model, 'gpt-live-1.1');
    assert.deepEqual(start.session.audio, { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } });
    assert.ok(start.session.instructions.startsWith(INSTRUCTIONS));
    assert.match(start.session.instructions, /stay silent until Ivan speaks/i, 'a full-duplex model is asked not to talk first');
    assert.ok(!('delegation' in start.session), 'no delegation: the audition hears the voice model alone');

    // The whole prompt went out, then silence, then a close.
    const appended = conn.messages.filter((m) => m.type === 'session.input_audio.append').map((m) => Buffer.from(m.audio, 'base64'));
    const loudBytes = appended.filter((b) => b.some((x) => x !== 0)).reduce((n, b) => n + b.length, 0);
    assert.equal(loudBytes, pcm(0.1).length);
    assert.ok(appended.at(-1).every((x) => x === 0), 'the microphone keeps sending silence after the prompt');
    assert.equal(conn.messages.at(-1).type, 'session.close');

    const file = path.join(out, 'gpt-live-1.1-marin-ru-tasks.ogg');
    assert.deepEqual(codec.calls.encode, [file]);
    assert.deepEqual(fs.readFileSync(file), pcm(0.5), 'the spoken answer, without the silence the stream carries around it');
    const summary = readSummary();
    assert.equal(summary.aborted, null);
    const [s] = summary.samples;
    assert.equal(s.file, 'gpt-live-1.1-marin-ru-tasks.ogg');
    assert.equal(s.durationS, 0.5);
    assert.equal(s.transcript, 'В 11 звонок с поставщиком льна.');
    assert.equal(s.inputTranscript, 'Привет! Какие у меня задачи?');
    assert.deepEqual(s.usage, { seconds: 2 });
    assert.equal(s.greetingS, 0);
    assert.equal(s.greetingFile, null);
    assert.equal(s.sessionId, 'live_sess_1');
    assert.ok(Number.isInteger(s.firstAudioMs) && s.firstAudioMs >= 0 && s.firstAudioMs < 300, `latency ${s.firstAudioMs}`);
    assert.equal(summary.totalAnswerS, 0.5);

    // The event log keeps the transcript timing fields for the engine design
    // but not the audio, and nothing anywhere holds the key.
    const events = fs.readFileSync(path.join(out, 'events', 'gpt-live-1.1-marin-ru-tasks.jsonl'), 'utf8');
    assert.match(events, /"end_ms":900/);
    assert.match(events, /"delta":"<960 bytes, rms 1000>"/);
    assert.match(events, /"delta":"<960 bytes, rms 0>"/);
    assert.ok(!everythingWritten().includes(KEY));
  });

  test('a model that never answers gives an error sample, not a hang or a silent file', async () => {
    const srv = await startFakeWsServer(liveServer({ answer: Buffer.alloc(0) }));
    const codec = fakeCodec();
    try {
      await runAudition(baseArgs(['--engines', 'live', '--live-voices', 'marin']), { urls: { live: srv.url('/') }, codec, timing: TIMING, print: (l) => printed.push(l) });
    } finally { await srv.close(); }
    const [s] = readSummary().samples;
    assert.equal(s.error, 'no spoken answer');
    assert.equal(s.file, null);
    assert.equal(codec.calls.encode.length, 0);
  });

  test('a greeting before the prompt is let finish, saved on its own and kept out of the answer and the budget', async () => {
    const srv = await startFakeWsServer(liveServer({ greeting: pcm(0.6, 2000), answer: pcm(0.3) }));
    const codec = fakeCodec();
    try {
      await runAudition(baseArgs(['--engine', 'live', '--live-voices', 'cedar', '--max-audio-s', '0.5']), { urls: { live: srv.url('/') }, codec, timing: TIMING, print: (l) => printed.push(l) });
    } finally { await srv.close(); }
    const conn = srv.connections[0];
    const appends = conn.messages.filter((m) => m.type === 'session.input_audio.append');
    const firstLoud = appends.findIndex((m) => Buffer.from(m.audio, 'base64').some((b) => b !== 0));
    assert.ok(firstLoud * TIMING.chunkMs >= 600, `the prompt waited for the greeting to end (started after ${firstLoud * TIMING.chunkMs} ms)`);
    const summary = readSummary();
    assert.equal(summary.aborted, null, 'the 0.6 s greeting does not count against the 0.5 s budget');
    const [s] = summary.samples;
    assert.equal(s.greetingS, 0.6);
    assert.equal(s.greetingTranscript, 'Привет, Иван!');
    assert.equal(s.greetingFile, 'gpt-live-1.1-cedar-ru-tasks-greeting.ogg');
    assert.deepEqual(fs.readFileSync(path.join(out, s.greetingFile)), pcm(0.6, 2000));
    assert.deepEqual(fs.readFileSync(path.join(out, s.file)), pcm(0.3));
    assert.equal(s.transcript, 'В 11 звонок с поставщиком льна.');
    assert.equal(summary.totalAnswerS, 0.3);
  });
});

describe('gpt-realtime sample', () => {
  test('turns server VAD off, commits the prompt, asks for an audio response and saves it', async () => {
    const srv = await startFakeWsServer(realtimeServer());
    const codec = fakeCodec();
    try {
      await runAudition(baseArgs(['--engines', 'realtime', '--realtime-voices', 'cedar']), { urls: { realtime: srv.url('/v1/realtime?model=gpt-realtime-2.1') }, codec, timing: TIMING, print: (l) => printed.push(l) });
    } finally { await srv.close(); }

    const [conn] = srv.connections;
    assert.equal(conn.req.headers.authorization, `Bearer ${KEY}`);
    assert.equal(conn.req.url, '/v1/realtime?model=gpt-realtime-2.1');
    const types = conn.messages.map((m) => m.type);
    assert.equal(types[0], 'session.update');
    assert.deepEqual(types.slice(-2), ['input_audio_buffer.commit', 'response.create']);
    const { session } = conn.messages[0];
    assert.equal(session.type, 'realtime');
    assert.deepEqual(session.output_modalities, ['audio']);
    assert.equal(session.audio.input.turn_detection, null, 'manual commit only: VAD would answer on its own');
    assert.equal(session.audio.output.voice, 'cedar');
    const sent = Buffer.concat(conn.messages.filter((m) => m.type === 'input_audio_buffer.append').map((m) => Buffer.from(m.audio, 'base64')));
    assert.deepEqual(sent, pcm(0.1));

    assert.deepEqual(fs.readFileSync(path.join(out, 'gpt-realtime-2.1-cedar-ru-tasks.ogg')), pcm(0.4));
    const [s] = readSummary().samples;
    assert.equal(s.transcript, 'Hi Ivan, three things today.', 'the final transcript wins over the deltas');
    assert.equal(s.status, 'completed');
    assert.deepEqual(s.usage, { output_token_details: { audio_tokens: 42 } });
    assert.ok(!everythingWritten().includes(KEY));
  });
});

describe('spend and failure containment', () => {
  test('the run aborts at the audio budget and opens no further sessions', async () => {
    const srv = await startFakeWsServer(realtimeServer({ answer: pcm(1) }));
    const codec = fakeCodec();
    try {
      await assert.rejects(
        runAudition(baseArgs(['--engines', 'realtime', '--realtime-voices', 'marin,cedar,ash', '--max-audio-s', '0.5']), { urls: { realtime: srv.url('/') }, codec, timing: TIMING, print: (l) => printed.push(l) }),
        (err) => err.code === 'budget-exceeded',
      );
    } finally { await srv.close(); }
    assert.equal(srv.connections.length, 1, 'the second and third voices never connect');
    const summary = readSummary();
    assert.match(summary.aborted, /audio budget exceeded/);
    assert.equal(codec.calls.encode.length, 0);
  });

  test('the budget also stops GPT-Live mid-answer', async () => {
    const srv = await startFakeWsServer(liveServer({ answer: pcm(1) }));
    try {
      await assert.rejects(
        runAudition(baseArgs(['--engines', 'live', '--live-voices', 'marin,cedar', '--max-audio-s', '0.4']), { urls: { live: srv.url('/') }, codec: fakeCodec(), timing: TIMING, print: (l) => printed.push(l) }),
        (err) => err.code === 'budget-exceeded',
      );
    } finally { await srv.close(); }
    assert.equal(srv.connections.length, 1);
    assert.equal(srv.connections[0].messages.at(-1).type, 'session.close', 'the paid session is closed, not left running');
  });

  test('a refused session or a rejected handshake costs that sample only; the next engine still runs', async () => {
    const live = await startFakeWsServer(liveServer({ error: 'model_not_found' }));
    const rejected = await startFakeWsServer(() => {}, { rejectStatus: 401 });
    const rt = await startFakeWsServer(realtimeServer());
    try {
      await runAudition(baseArgs(['--live-voices', 'marin', '--realtime-voices', 'marin,cedar']), {
        urls: { live: live.url('/') }, codec: fakeCodec(), timing: TIMING, print: (l) => printed.push(l),
        // The first realtime voice hits the 401 server, the second the working one.
        WebSocket: class extends WebSocket {
          constructor(url, opts) {
            const first = !rejected.connections.length;
            super(url.startsWith('wss://') ? (first ? rejected : rt).url('/v1/realtime?model=gpt-realtime-2.1') : url, opts);
          }
        },
      });
    } finally { await Promise.all([live.close(), rejected.close(), rt.close()]); }
    const samples = readSummary().samples;
    assert.equal(samples.length, 3);
    assert.match(samples[0].error, /session.start refused: invalid_request_error: model_not_found/);
    assert.match(samples[1].error, /WebSocket connection failed/);
    assert.equal(samples[2].file, 'gpt-realtime-2.1-cedar-ru-tasks.ogg');
    assert.ok(!everythingWritten().includes(KEY));
  });
});

describe('arguments', () => {
  test('the audio budget cannot be raised above three minutes', () => {
    assert.equal(baseArgs().maxAudioS, HARD_MAX_AUDIO_S);
    assert.equal(HARD_MAX_AUDIO_S, 180);
    assert.throws(() => baseArgs(['--max-audio-s', '181']), /at most 180/);
    assert.throws(() => baseArgs(['--max-audio-s', '0']), /above 0/);
  });

  test('--engine runs one engine only', () => {
    assert.deepEqual(baseArgs(['--engine', 'live']).engines, ['live']);
    assert.deepEqual(baseArgs(['--engine', 'realtime']).engines, ['realtime']);
    assert.throws(() => baseArgs(['--engine', 'live,realtime']), /one engine/);
  });

  test('defaults cover both engines, three voices each, three prompts', () => {
    const args = parseArgs(['--openai-key-file', keyFile, '--out', out]);
    assert.deepEqual(args.engines, ['live', 'realtime']);
    assert.equal(args.voices.live[0], 'marin');
    assert.equal(args.voices.live.length, 3);
    assert.deepEqual(args.voices.realtime.slice(0, 2), ['marin', 'cedar']);
    assert.equal(args.voices.realtime.length, 3);
    assert.deepEqual(args.prompts, ['ru-tasks', 'ru-orders', 'en-plate']);
  });

  test('refuses missing keys, unknown engines, prompts and odd voice names', () => {
    assert.throws(() => parseArgs(['--out', out]), /--openai-key-file is required/);
    assert.throws(() => baseArgs(['--engines', 'whisper']), /unknown engine/);
    assert.throws(() => baseArgs(['--prompts', 'fr-hello']), /unknown prompt/);
    assert.throws(() => baseArgs(['--live-voices', 'marin,../x']), /bad item/);
  });

  test('a key file with more than one token is refused before any connection', async () => {
    fs.writeFileSync(keyFile, 'sk-one sk-two\n');
    await assert.rejects(runAudition(baseArgs(), { codec: fakeCodec(), print: () => {} }), /exactly one key/);
  });
});

describe('prompt synthesis', () => {
  test('ElevenLabs gets the key in the xi-api-key header only and the synthesis is reused on the next run', async () => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) }); res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(Buffer.from('ID3fake-mp3')); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const elevenKey = path.join(dir, 'eleven.key');
    fs.writeFileSync(elevenKey, 'xi-SECRET-eleven\n');
    fs.rmSync(path.join(out, 'inputs', 'ru-tasks.pcm'));
    const srv = await startFakeWsServer(realtimeServer());
    const codec = fakeCodec();
    const deps = { urls: { realtime: srv.url('/') }, codec, timing: TIMING, print: (l) => printed.push(l), elevenlabs: { base: `http://127.0.0.1:${server.address().port}` } };
    try {
      const args = baseArgs(['--engines', 'realtime', '--realtime-voices', 'marin', '--elevenlabs-key-file', elevenKey]);
      await runAudition(args, deps);
      await runAudition(args, deps);
    } finally { server.close(); await srv.close(); }
    assert.equal(requests.length, 1, 'the second run uses the saved input');
    assert.equal(requests[0].headers['xi-api-key'], 'xi-SECRET-eleven');
    assert.ok(!requests[0].url.includes('SECRET'));
    assert.equal(requests[0].body.text, 'Привет! Какие у меня задачи на сегодня?');
    assert.equal(fs.readFileSync(path.join(out, 'inputs', 'ru-tasks.mp3'), 'utf8'), 'ID3fake-mp3');
    assert.deepEqual(codec.calls.decode, [path.join(out, 'inputs', 'ru-tasks.mp3')]);
    assert.ok(!everythingWritten().includes('xi-SECRET-eleven'));
  });

  test('a redirect from ElevenLabs is refused, so the key is never replayed elsewhere', async () => {
    let followed = false;
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/elsewhere')) { followed = true; res.end('x'); return; }
      res.writeHead(302, { location: '/elsewhere' }); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(synthesizeElevenLabs('hi', 'k', { base: `http://127.0.0.1:${server.address().port}` }));
    } finally { server.close(); }
    assert.equal(followed, false);
  });

  test('without a recording or an ElevenLabs key the run stops before opening a paid session', async () => {
    fs.rmSync(path.join(out, 'inputs', 'ru-tasks.pcm'));
    const srv = await startFakeWsServer(realtimeServer());
    try {
      await assert.rejects(runAudition(baseArgs(['--engines', 'realtime']), { urls: { realtime: srv.url('/') }, codec: fakeCodec(), timing: TIMING, print: () => {} }), /no recording for prompt ru-tasks/);
    } finally { await srv.close(); }
    assert.equal(srv.connections.length, 0);
  });
});

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('the saved answer is a real OGG/Opus file', { skip: hasFfmpeg ? false : 'ffmpeg not installed' }, async () => {
  const srv = await startFakeWsServer(realtimeServer({ answer: pcm(0.3) }));
  try {
    await runAudition(baseArgs(['--engines', 'realtime', '--realtime-voices', 'marin']), { urls: { realtime: srv.url('/') }, timing: TIMING, print: () => {} });
  } finally { await srv.close(); }
  const ogg = fs.readFileSync(path.join(out, 'gpt-realtime-2.1-marin-ru-tasks.ogg'));
  assert.equal(ogg.subarray(0, 4).toString('latin1'), 'OggS');
  assert.ok(ogg.includes(Buffer.from('OpusHead')));
});
