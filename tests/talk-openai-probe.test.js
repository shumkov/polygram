'use strict';

// The GPT-Live probe Ivan runs on the VPS before a phone call. Against a
// fake Live WebSocket and sideband it must walk the whole delegation round
// trip with the engine's own code, report each step, close the session it
// opened even when a step fails, and never print the key.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, runProbe, runWebrtcCheck, decodeAudio, overrunAfter } = require('../scripts/talk-openai-probe');
const { startFakeWsServer } = require('./_helpers/fake-ws-server');

const KEY = 'sk-test-0123456789abcdefghijklmnop';
const TIMING = { connectTimeoutMs: 2000, leadInMs: 50, stubDelayMs: 100, spokenQuietMs: 200, closeWaitMs: 1000 };

const ELEVENLABS_KEY = 'xi-test-key-0123456789';

function keyFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'openai.key');
  fs.writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
  const elevenlabs = path.join(dir, 'elevenlabs.key');
  fs.writeFileSync(elevenlabs, `${ELEVENLABS_KEY}\n`, { mode: 0o600 });
  return { file, dir, elevenlabs };
}

// Half a second of speech-level audio: what the prompt decodes to here.
const SPOKEN = (() => {
  const pcm = Buffer.alloc(24000);
  for (let i = 0; i < 12000; i += 1) pcm.writeInt16LE(i % 2 ? 4000 : -4000, i * 2);
  return pcm;
})();

/** ElevenLabs text-to-speech, faked: MP3 bytes for the text it was given. */
function fakeTts() {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(Buffer.from('ID3-fake-mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  return { requests, fetchImpl };
}

// The probe's prompt as a test runs it: spoken by the fake ElevenLabs,
// decoded to SPOKEN without ffmpeg.
const spokenPrompt = (tts) => ({ fetch: tts.fetchImpl, decodeAudio: async () => SPOKEN });

/** A fake Live API that delegates, takes the task id back and speaks the result. */
async function fakeLive(t, { delegate = true, startError = null, askOnTurn = () => true, answerOnTurn = () => null, talkOnFirstTurn = false } = {}) {
  const seen = { primary: [], sideband: [] };
  let sideband = null;
  let primary = null;
  // Each new run of voiced microphone audio is a turn the model delegates.
  let inSpeech = false;
  let turn = 0;
  const server = await startFakeWsServer((conn) => {
    if (conn.req.url === '/v1/live/sessions') {
      primary = conn;
      conn.onMessage((msg) => {
        seen.primary.push(msg);
        if (msg.type === 'session.start') {
          conn.send(startError ? { type: 'error', event_id: 'err', error: startError } : { type: 'session.started', event_id: 's1', session: { id: 'live_probe' } });
        }
        // GPT-Live delegates from speech: the first voiced chunk of each
        // turn. A turn whose backend does not ask (askOnTurn false) ends with
        // text only.
        if (msg.type === 'session.input_audio.append') {
          const voiced = Buffer.from(msg.audio, 'base64').some((b) => b !== 0);
          // A long spoken answer (no delegation): 3 s of voiced output.
          if (voiced && !inSpeech && talkOnFirstTurn && turn === 0) {
            turn += 1;
            const pcm = Buffer.alloc(4800);
            for (let i = 0; i < 2400; i += 1) pcm.writeInt16LE(i % 2 ? 4000 : -4000, i * 2);
            for (let i = 0; i < 30; i += 1) {
              sideband?.send({ type: 'session.output_audio.delta', event_id: `oa${i}`, delta: pcm.toString('base64'), start_ms: 1000 + i * 100, end_ms: 1100 + i * 100 });
            }
          }
          if (voiced && !inSpeech && delegate) {
            turn += 1;
            const id = `item_${turn}`;
            sideband?.send({ type: 'session.delegation.created', event_id: `d${turn}`, delegation: { id, target: 'responses', type: 'delegation' } });
            sideband?.send({ type: 'response.event', event_id: `rc${turn}`, delegation_id: id, event: { type: 'response.created', response: { id: `resp_${turn}` } } });
            if (askOnTurn(turn)) {
              sideband?.send({
                type: 'response.event', event_id: `r${turn}`, delegation_id: id,
                event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call_${turn}`, name: 'ask_agent', arguments: JSON.stringify({ task: `Check the new orders today (${turn})` }) } },
              });
            }
            sideband?.send({ type: 'response.event', event_id: `rd${turn}`, delegation_id: id, event: { type: 'response.completed', response: { id: `resp_${turn}` } } });
            const answer = answerOnTurn(turn);
            if (answer) sideband?.send({ type: 'session.output_transcript.delta', event_id: `ans${turn}`, delta: answer, start_ms: 9000, end_ms: 9500 });
          }
          inSpeech = voiced;
        }
        if (msg.type === 'session.close') conn.send({ type: 'session.closed', event_id: 'closed', reason: 'close_requested', usage: { seconds: 31 } });
      });
      return;
    }
    sideband = conn;
    conn.onMessage((msg) => {
      seen.sideband.push(msg);
      // After a tool's output the backend answers in text, which ends the
      // delegation, as Live's does.
      if (msg.type === 'response.create') {
        const id = `item_${turn}`;
        conn.send({ type: 'response.event', event_id: `tc${turn}`, delegation_id: id, event: { type: 'response.created', response: { id: `resp_${turn}_text` } } });
        conn.send({ type: 'response.event', event_id: `td${turn}`, delegation_id: id, event: { type: 'response.completed', response: { id: `resp_${turn}_text` } } });
      }
      if (msg.type === 'session.commentary.append') {
        conn.send({ type: 'session.commentary.appended', event_id: 'a1', client_event_id: msg.event_id, start_ms: 5000, end_ms: 5000 });
        conn.send({ type: 'session.output_transcript.delta', event_id: 'o1', delta: 'This is a test result.', start_ms: 5100, end_ms: 6000 });
      }
      if (msg.type === 'session.close') {
        conn.send({ type: 'session.closed', event_id: 'closed2', reason: 'close_requested', usage: { seconds: 31 } });
        primary?.send({ type: 'session.closed', event_id: 'closed3', reason: 'close_requested', usage: { seconds: 31 } });
      }
    });
  });
  t.after(() => server.close());
  return { server, seen, deps: { liveUrl: server.url('/v1/live/sessions'), sidebandBase: server.url('').replace(/\/$/, ''), timing: TIMING } };
}

describe('talk-openai-probe', () => {
  test('a full round trip passes every check and closes the session with its usage', async (t) => {
    const fake = await fakeLive(t);
    const keys = keyFile(t);
    const { file, dir } = keys;
    const out = path.join(dir, 'out');
    const lines = [];
    const tts = fakeTts();
    const result = await runProbe(parseArgs(['--key-file', file, '--elevenlabs-key-file', keys.elevenlabs, '--out', out, '--max-s', '30']), { ...fake.deps, ...spokenPrompt(tts), print: (l) => lines.push(l) });
    assert.equal(result.ok, true, lines.join('\n'));
    assert.equal(result.sessionId, 'live_probe');
    assert.equal(result.usageSeconds, 31);
    assert.deepEqual(result.checks.map((c) => c.name), [
      'session started', 'sideband attached', 'the model delegated', 'the backend called ask_agent with a task',
      'the backend got the task id back', 'the stub result went out as commentary', 'the commentary was acknowledged',
      'the model spoke the result', 'the session closed',
    ]);
    // The engine's configuration, as a WebSocket takes it.
    const start = fake.seen.primary.find((m) => m.type === 'session.start').session;
    assert.equal(start.model, 'gpt-live-1.1');
    assert.equal(start.delegation.responses.model, 'gpt-6-luna');
    assert.deepEqual(start.audio, { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } });
    assert.equal(start.client, undefined);
    assert.equal(start.wake_policy, undefined);
    // The prompt was spoken into the microphone; nothing was typed to the model.
    assert.ok(fake.seen.primary.some((m) => m.type === 'session.input_audio.append' && Buffer.from(m.audio, 'base64').some((b) => b !== 0)));
    assert.ok(!fake.seen.sideband.some((m) => m.type === 'session.instructions.append'));
    // ElevenLabs read the default prompt, with its key in the header only.
    const [speech] = tts.requests;
    assert.match(speech.url, /^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/[A-Za-z0-9]+\?/);
    assert.equal(speech.init.headers['xi-api-key'], ELEVENLABS_KEY);
    assert.equal(speech.init.redirect, 'error');
    assert.equal(speech.body.text, 'Проверь, пожалуйста, сколько новых заказов пришло сегодня.');
    for (const line of lines) assert.ok(!line.includes(ELEVENLABS_KEY), line);
    // The stub result, framed as data.
    assert.match(fake.seen.sideband.find((m) => m.type === 'session.commentary.append').content, /This is a test result for the task/);
    assert.ok(fs.existsSync(path.join(out, 'reply.wav')));
    assert.ok(fs.readFileSync(path.join(out, 'events.jsonl'), 'utf8').includes('session.commentary.appended'));
    for (const line of lines) assert.ok(!line.includes(KEY), line);
    assert.ok(!fs.readFileSync(path.join(out, 'events.jsonl'), 'utf8').includes(KEY));
  });

  // Ivan's call on 0.68.1 broke on a second request, after a delivered
  // result: --then-text speaks one more prompt once the first result was
  // spoken, and checks that it too reached ask_agent.
  test('--then-text: a second request after the first result is checked to reach ask_agent too', async (t) => {
    const fake = await fakeLive(t);
    const keys = keyFile(t);
    const lines = [];
    const tts = fakeTts();
    const args = parseArgs(['--key-file', keys.file, '--elevenlabs-key-file', keys.elevenlabs, '--then-text', 'Посчитай расходы на рекламу за ноябрь', '--max-s', '30']);
    const result = await runProbe(args, { ...fake.deps, ...spokenPrompt(tts), print: (l) => lines.push(l) });
    assert.equal(result.ok, true, lines.join('\n'));
    assert.deepEqual(result.checks.map((c) => c.name).slice(-3), ['the second request: the model delegated', 'the second request: the backend called ask_agent', 'the session closed']);
    assert.deepEqual(tts.requests.map((r) => r.body.text), ['Проверь, пожалуйста, сколько новых заказов пришло сегодня.', 'Посчитай расходы на рекламу за ноябрь']);
    assert.ok(lines.some((l) => /openai delegation ref=probe n=2 tools=ask_agent outcome=task/.test(l)), lines.join('\n'));
  });

  test('--then-text: a second delegation that starts nothing fails its check', async (t) => {
    const fake = await fakeLive(t, { askOnTurn: (turn) => turn === 1 });
    const keys = keyFile(t);
    const lines = [];
    const args = parseArgs(['--key-file', keys.file, '--elevenlabs-key-file', keys.elevenlabs, '--then-text', 'Посчитай', '--max-s', '20']);
    const result = await runProbe(args, { ...fake.deps, ...spokenPrompt(fakeTts()), print: (l) => lines.push(l) });
    assert.equal(result.ok, false);
    assert.equal(result.checks.find((c) => c.name === 'the second request: the backend called ask_agent')?.ok, false, lines.join('\n'));
    assert.ok(lines.some((l) => /openai delegation ref=probe n=2 tools=none outcome=none/.test(l)), lines.join('\n'));
  });

  // Ivan, 2026-12-02: "there is no dialogue". --result-file gives the stub
  // a long answer, and --follow-up-text asks about it once it was spoken:
  // the answer must hold the --expect text (only in the whole answer) and
  // start no task.
  test('--follow-up-text: a question about the delivered result is answered from it, with no new task', async (t) => {
    const fake = await fakeLive(t, { askOnTurn: (turn) => turn === 1, answerOnTurn: (turn) => (turn === 2 ? 'Пятая кампания — Songkran Promo.' : null) });
    const keys = keyFile(t);
    const resultFile = path.join(keys.dir, 'result.txt');
    fs.writeFileSync(resultFile, 'Кампании за ноябрь: 1. Loy Krathong, 2. Black Friday, 3. Rainy Days, 4. Summer Sale, 5. Songkran Promo.');
    const lines = [];
    const tts = fakeTts();
    const args = parseArgs(['--key-file', keys.file, '--elevenlabs-key-file', keys.elevenlabs, '--result-file', resultFile,
      '--follow-up-text', 'А какая была пятая кампания?', '--expect', 'Songkran', '--max-s', '30']);
    const result = await runProbe(args, { ...fake.deps, ...spokenPrompt(tts), print: (l) => lines.push(l) });
    assert.equal(result.ok, true, lines.join('\n'));
    assert.deepEqual(result.checks.map((c) => c.name).slice(-4), [
      'the follow-up: the model answered', 'the follow-up: the answer has the expected text', 'the follow-up: no new task', 'the session closed',
    ]);
    // The stub's result is the file's, so the whole answer went in as reference.
    const reference = fake.seen.sideband.filter((m) => m.type === 'session.thinking.append').map((m) => m.content).join(' ');
    assert.match(reference, /5\. Songkran Promo\./);
    assert.deepEqual(tts.requests.map((r) => r.body.text).slice(-1), ['А какая была пятая кампания?']);
  });

  test('--follow-up-text: a follow-up that starts a new task, or misses the expected text, fails', async (t) => {
    const fake = await fakeLive(t, { answerOnTurn: (turn) => (turn === 2 ? 'Сейчас уточню.' : null) });
    const keys = keyFile(t);
    const lines = [];
    const args = parseArgs(['--key-file', keys.file, '--elevenlabs-key-file', keys.elevenlabs, '--follow-up-text', 'А какая была пятая?', '--expect', 'Songkran', '--max-s', '20']);
    const result = await runProbe(args, { ...fake.deps, ...spokenPrompt(fakeTts()), print: (l) => lines.push(l) });
    assert.equal(result.ok, false);
    assert.equal(result.checks.find((c) => c.name === 'the follow-up: no new task')?.ok, false, lines.join('\n'));
    assert.equal(result.checks.find((c) => c.name === 'the follow-up: the answer has the expected text')?.ok, false, lines.join('\n'));
  });

  test('a model that never delegates fails that step, and the session is still closed', async (t) => {
    const fake = await fakeLive(t, { delegate: false });
    const { file, elevenlabs } = keyFile(t);
    const lines = [];
    // A clock 100 times faster, so the 20 s cap passes in a fifth of a second.
    const t0 = Date.now();
    const fast = () => t0 + (Date.now() - t0) * 100;
    const result = await runProbe(parseArgs(['--key-file', file, '--elevenlabs-key-file', elevenlabs, '--max-s', '20']), { ...fake.deps, ...spokenPrompt(fakeTts()), print: (l) => lines.push(l), now: fast });
    assert.equal(result.ok, false);
    assert.equal(result.checks.find((c) => c.name === 'the model delegated').ok, false);
    assert.equal(result.checks.at(-1).name, 'the session closed');
    assert.equal(result.checks.at(-1).ok, true);
  });

  test('a refused session.start reports OpenAI\'s code and stops; standby fields never go over the WebSocket', async (t) => {
    // The VPS probe on 0.63.0: session.start with standby was refused
    // (invalid_value session.idle_timeout_s); Live takes standby on WebRTC
    // and SIP sessions only.
    const fake = await fakeLive(t, { startError: { type: 'invalid_request_error', code: 'invalid_value', param: 'session.voice', message: 'm' } });
    const { file, elevenlabs } = keyFile(t);
    const lines = [];
    const result = await runProbe(parseArgs(['--key-file', file, '--elevenlabs-key-file', elevenlabs]), { ...fake.deps, ...spokenPrompt(fakeTts()), print: (l) => lines.push(l) });
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks, [{ name: 'session started', ok: false, detail: 'invalid_value session.voice' }]);
    const start = fake.seen.primary.find((m) => m.type === 'session.start').session;
    assert.equal('wake_policy' in start, false);
    assert.equal('idle_timeout_s' in start, false);
  });

  test('arguments: an absolute key file, one prompt kind, a bounded duration', () => {
    assert.throws(() => parseArgs([]), /--key-file/);
    assert.throws(() => parseArgs(['--key-file', 'rel.key']), /absolute/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--audio', 'a.wav', '--text', 'x']), /not both/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--max-s', '600']), /--max-s/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--voice', 'Bad Voice']), /--voice/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--standby']), /--standby needs --webrtc-check: Live takes standby on WebRTC and SIP sessions only/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--webrtc-check', '--audio', 'a.wav']), /sends no audio/);
    assert.equal(parseArgs(['--key-file', '/k', '--webrtc-check', '--standby']).standby, true);
    // GPT-Live does not delegate from typed text: the prompt is always spoken.
    assert.throws(() => parseArgs(['--key-file', '/k']), /a typed prompt does not make GPT-Live delegate/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--text', 'x']), /--elevenlabs-key-file/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--elevenlabs-key-file', 'rel.key']), /absolute/);
    assert.equal(parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e']).text, 'Проверь, пожалуйста, сколько новых заказов пришло сегодня.');
    assert.equal(parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--text', 'Hi']).text, 'Hi');
    assert.equal(parseArgs(['--key-file', '/k', '--audio', '/a.m4a']).text, null);
    assert.equal(parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--then-text', 'Ещё']).thenText, 'Ещё');
    assert.throws(() => parseArgs(['--key-file', '/k', '--audio', '/a.m4a', '--then-text', 'Ещё']), /--then-text needs --elevenlabs-key-file/);
    const followUp = parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--follow-up-text', 'Какая пятая?', '--expect', 'Songkran', '--result-file', '/r.txt']);
    assert.deepEqual([followUp.followUpText, followUp.expect, followUp.resultFile], ['Какая пятая?', 'Songkran', '/r.txt']);
    assert.throws(() => parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--follow-up-text', 'Какая?']), /--follow-up-text needs --expect/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--follow-up-text', 'А?', '--expect', 'x', '--then-text', 'Б']), /--then-text or --follow-up-text, not both/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--result-file', 'r.txt']), /--result-file must be an absolute path/);
  });
});

test('ElevenLabs MP3 bytes decode through ffmpeg\'s stdin to 24 kHz mono PCM16', { skip: require('node:child_process').spawnSync('ffmpeg', ['-version']).status !== 0 && 'ffmpeg not installed' }, async (t) => {
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-probe-mp3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sine.mp3');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'mp3', file]);
  const pcm = await decodeAudio(fs.readFileSync(file));
  // One second, give or take the MP3 frame padding.
  assert.ok(Math.abs(pcm.length / 48000 - 1) < 0.1, String(pcm.length));
});

describe('talk-openai-probe --webrtc-check', () => {
  // The talk service's own WebRTC create, checked without a browser: what a
  // phone call would send, minus the media.
  function fakeApi({ status = 201, error = null } = {}) {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
      if (String(url).endsWith('/hangup')) return new Response(null, { status: 200 });
      if (status !== 201) return new Response(JSON.stringify({ error }), { status });
      return new Response(JSON.stringify({ session: { id: 'live_check' }, transport: { type: 'webrtc', sdp: 'v=0\r\nanswer\r\n' } }), { status: 201 });
    };
    return { requests, fetchImpl };
  }

  test('with --standby the create carries the engine\'s config with standby, an offer with no data channel; the session is closed at once', async (t) => {
    const { file } = keyFile(t);
    const api = fakeApi();
    const sideband = await startFakeWsServer((conn) => conn.onMessage((msg) => {
      if (msg.type === 'session.close') conn.send({ type: 'session.closed', event_id: 'c', reason: 'close_requested', usage: { seconds: 15 } });
    }));
    t.after(() => sideband.close());
    const lines = [];
    const result = await runWebrtcCheck(parseArgs(['--key-file', file, '--webrtc-check', '--standby']), {
      fetch: api.fetchImpl, apiBase: 'https://api.openai.test', sidebandBase: sideband.url('').replace(/\/$/, ''), timing: { closeWaitMs: 1000 }, print: (l) => lines.push(l),
    });
    assert.equal(result.ok, true, lines.join('\n'));
    const [create] = api.requests;
    assert.equal(create.url, 'https://api.openai.test/v1/live/sessions');
    const { session, transport } = create.body;
    assert.deepEqual(session.wake_policy, { type: 'speech' });
    assert.equal(session.idle_timeout_s, 60);
    assert.deepEqual(session.client, { data_channel: { allowed_client_events: [], allowed_server_events: [] } });
    assert.equal(session.delegation.responses.model, 'gpt-6-luna');
    assert.equal(transport.type, 'webrtc');
    assert.match(transport.sdp, /^v=0\r\n[\s\S]*m=audio /);
    assert.doesNotMatch(transport.sdp, /m=application/);
    assert.ok(sideband.connections[0].messages.some((m) => m.type === 'session.close'));
    assert.match(lines.join('\n'), /PASS the session closed — 15 s billed/);
    for (const line of lines) assert.ok(!line.includes(KEY));
  });

  test('without --standby the create sends the call default: wake_policy alone, no idle timeout', async (t) => {
    const { file } = keyFile(t);
    const api = fakeApi();
    await runWebrtcCheck(parseArgs(['--key-file', file, '--webrtc-check']), { fetch: api.fetchImpl, apiBase: 'https://api.openai.test', sidebandBase: 'ws://127.0.0.1:9', timing: { closeWaitMs: 100 }, print: () => {} });
    const { session } = api.requests[0].body;
    assert.deepEqual(session.wake_policy, { type: 'speech' });
    assert.equal('idle_timeout_s' in session, false);
  });

  test('a refusal names OpenAI\'s code and parameter; a refused synthetic offer is said to prove nothing of the settings', async (t) => {
    const { file } = keyFile(t);
    for (const [error, expect] of [
      [{ code: 'invalid_value', param: 'session.idle_timeout_s', message: 'm' }, /FAIL Live accepted the engine's WebRTC session — OPENAI_REJECTED invalid_value session\.idle_timeout_s$/],
      [{ code: 'invalid_sdp', param: 'transport.sdp', message: 'm' }, /synthetic offer was refused/],
    ]) {
      const api = fakeApi({ status: 400, error });
      const lines = [];
      const result = await runWebrtcCheck(parseArgs(['--key-file', file, '--webrtc-check', '--standby']), { fetch: api.fetchImpl, apiBase: 'https://api.openai.test', print: (l) => lines.push(l) });
      assert.equal(result.ok, false);
      assert.match(lines[0], expect);
      assert.equal(api.requests.length, 1, 'nothing to close');
    }
  });

  test('a created session the sideband cannot reach is hung up', async (t) => {
    const { file } = keyFile(t);
    const api = fakeApi();
    const refusing = await startFakeWsServer(() => {}, { rejectStatus: 404 });
    t.after(() => refusing.close());
    const lines = [];
    const result = await runWebrtcCheck(parseArgs(['--key-file', file, '--webrtc-check']), {
      fetch: api.fetchImpl, apiBase: 'https://api.openai.test', sidebandBase: refusing.url('').replace(/\/$/, ''), timing: { closeWaitMs: 100 }, print: (l) => lines.push(l),
    });
    assert.equal(result.ok, true, lines.join('\n'));
    assert.equal(api.requests.at(-1).url, 'https://api.openai.test/v1/live/sessions/live_check/hangup');
  });
});

// Ivan (0.72.x): he could not interrupt the talker. --barge-in-text speaks
// over a long answer and measures, on the session timeline, how long the
// model kept talking over the caller; --barge-in-instruction also sends
// the service's barge-in instruction 300 ms in, as the page would.
describe('talk-openai-probe: barge-in', () => {
  test('the overrun is the model\'s voiced output after the barge-in until its first gap', () => {
    const segs = [[0, 900], [900, 1800], [1800, 2400], [3100, 3600]];
    assert.equal(overrunAfter(segs, 1000), 1400, 'until 2400; the reply after a gap does not count');
    assert.equal(overrunAfter(segs, 2500), 0, 'already quiet');
    assert.equal(overrunAfter([], 1000), 0);
  });

  test('a long answer, then the barge-in prompt over it; with the instruction flag the session is told to stop', async (t) => {
    const fake = await fakeLive(t, { delegate: false, talkOnFirstTurn: true });
    const keys = keyFile(t);
    const lines = [];
    const tts = fakeTts();
    const args = parseArgs(['--key-file', keys.file, '--elevenlabs-key-file', keys.elevenlabs, '--text', 'Расскажи подробно про Бангкок',
      '--barge-in-text', 'Стоп, подожди', '--barge-in-instruction', '--max-s', '30']);
    const result = await runProbe(args, { ...fake.deps, timing: { ...fake.deps.timing, bargeAfterMs: 1000, bargeDetectMs: 50 }, ...spokenPrompt(tts), print: (l) => lines.push(l) });
    assert.deepEqual(result.checks.map((c) => c.name).slice(2, 4), ['the model is answering at length', 'the model stopped after the barge-in'], lines.join('\n'));
    assert.equal(result.checks.find((c) => c.name === 'the model is answering at length').ok, true, lines.join('\n'));
    assert.ok(Number.isInteger(result.bargeOverrunMs), lines.join('\n'));
    assert.ok(fake.seen.sideband.some((m) => m.type === 'session.instructions.append'), 'the barge-in instruction went out');
    assert.deepEqual(tts.requests.map((r) => r.body.text), ['Расскажи подробно про Бангкок', 'Стоп, подожди']);
  });

  test('arguments: --barge-in-text needs a spoken prompt and stands alone', () => {
    assert.equal(parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--barge-in-text', 'Стоп']).bargeInText, 'Стоп');
    assert.equal(parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--barge-in-text', 'Стоп', '--barge-in-instruction']).bargeInInstruction, true);
    assert.throws(() => parseArgs(['--key-file', '/k', '--audio', '/a.m4a', '--barge-in-text', 'Стоп']), /--barge-in-text needs --elevenlabs-key-file/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--barge-in-text', 'Стоп', '--then-text', 'x']), /--barge-in-text stands alone/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--elevenlabs-key-file', '/e', '--barge-in-instruction']), /--barge-in-instruction needs --barge-in-text/);
  });
});
