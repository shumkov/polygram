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

const { parseArgs, runProbe } = require('../scripts/talk-openai-probe');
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

  test('a refused session.start reports OpenAI\'s code and stops', async (t) => {
    const fake = await fakeLive(t, { startError: { type: 'invalid_request_error', code: 'unknown_parameter', param: 'session.wake_policy', message: 'm' } });
    const { file } = keyFile(t);
    const lines = [];
    const result = await runProbe(parseArgs(['--key-file', file, '--standby']), { ...fake.deps, print: (l) => lines.push(l) });
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks, [{ name: 'session started', ok: false, detail: 'unknown_parameter session.wake_policy' }]);
    const start = fake.seen.primary.find((m) => m.type === 'session.start').session;
    assert.deepEqual(start.wake_policy, { type: 'speech' });
    assert.equal(start.idle_timeout_s, 5);
  });

  test('arguments: an absolute key file, one prompt kind, a bounded duration', () => {
    assert.throws(() => parseArgs([]), /--key-file/);
    assert.throws(() => parseArgs(['--key-file', 'rel.key']), /absolute/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--audio', 'a.wav', '--text', 'x']), /not both/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--max-s', '600']), /--max-s/);
    assert.throws(() => parseArgs(['--key-file', '/k', '--voice', 'Bad Voice']), /--voice/);
    assert.equal(parseArgs(['--key-file', '/k']).text, 'Please check how many new orders came in today.');
  });
});
