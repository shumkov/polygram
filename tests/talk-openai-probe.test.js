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

const { parseArgs, runProbe, runWebrtcCheck } = require('../scripts/talk-openai-probe');
const { startFakeWsServer } = require('./_helpers/fake-ws-server');

const KEY = 'sk-test-0123456789abcdefghijklmnop';
const TIMING = { connectTimeoutMs: 2000, leadInMs: 50, stubDelayMs: 100, spokenQuietMs: 200, closeWaitMs: 1000 };

function keyFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'openai.key');
  fs.writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
  return { file, dir };
}

/** A fake Live API that delegates, takes the task id back and speaks the result. */
async function fakeLive(t, { delegate = true, startError = null } = {}) {
  const seen = { primary: [], sideband: [] };
  let sideband = null;
  let primary = null;
  const server = await startFakeWsServer((conn) => {
    if (conn.req.url === '/v1/live/sessions') {
      primary = conn;
      conn.onMessage((msg) => {
        seen.primary.push(msg);
        if (msg.type === 'session.start') {
          conn.send(startError ? { type: 'error', event_id: 'err', error: startError } : { type: 'session.started', event_id: 's1', session: { id: 'live_probe' } });
        }
        if (msg.type === 'session.close') conn.send({ type: 'session.closed', event_id: 'closed', reason: 'close_requested', usage: { seconds: 31 } });
      });
      return;
    }
    sideband = conn;
    conn.onMessage((msg) => {
      seen.sideband.push(msg);
      if (msg.type === 'session.instructions.append' && delegate) {
        conn.send({ type: 'session.delegation.created', event_id: 'd1', delegation: { id: 'item_1', target: 'responses', type: 'delegation' } });
        conn.send({
          type: 'response.event', event_id: 'r1', delegation_id: 'item_1',
          event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'ask_agent', arguments: '{"task":"Check the new orders today"}' } },
        });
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
    const { file, dir } = keyFile(t);
    const out = path.join(dir, 'out');
    const lines = [];
    const result = await runProbe(parseArgs(['--key-file', file, '--out', out, '--max-s', '30']), { ...fake.deps, print: (l) => lines.push(l) });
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
    // The microphone streamed silence the whole time.
    assert.ok(fake.seen.primary.some((m) => m.type === 'session.input_audio.append'));
    // The stub result, framed as data.
    assert.match(fake.seen.sideband.find((m) => m.type === 'session.commentary.append').content, /This is a test result for the task/);
    assert.ok(fs.existsSync(path.join(out, 'reply.wav')));
    assert.ok(fs.readFileSync(path.join(out, 'events.jsonl'), 'utf8').includes('session.commentary.appended'));
    for (const line of lines) assert.ok(!line.includes(KEY), line);
    assert.ok(!fs.readFileSync(path.join(out, 'events.jsonl'), 'utf8').includes(KEY));
  });

  test('a model that never delegates fails that step, and the session is still closed', async (t) => {
    const fake = await fakeLive(t, { delegate: false });
    const { file } = keyFile(t);
    const lines = [];
    // A clock 100 times faster, so the 20 s cap passes in a fifth of a second.
    const t0 = Date.now();
    const fast = () => t0 + (Date.now() - t0) * 100;
    const result = await runProbe(parseArgs(['--key-file', file, '--max-s', '20']), { ...fake.deps, print: (l) => lines.push(l), now: fast });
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
    const { file } = keyFile(t);
    const lines = [];
    const result = await runProbe(parseArgs(['--key-file', file]), { ...fake.deps, print: (l) => lines.push(l) });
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
    assert.equal(parseArgs(['--key-file', '/k']).text, 'Please check how many new orders came in today.');
  });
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

  test('without --standby neither standby field is sent', async (t) => {
    const { file } = keyFile(t);
    const api = fakeApi();
    await runWebrtcCheck(parseArgs(['--key-file', file, '--webrtc-check']), { fetch: api.fetchImpl, apiBase: 'https://api.openai.test', sidebandBase: 'ws://127.0.0.1:9', timing: { closeWaitMs: 100 }, print: () => {} });
    const { session } = api.requests[0].body;
    assert.equal('wake_policy' in session, false);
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
