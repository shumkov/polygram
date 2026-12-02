'use strict';

// A GPT-Live call through the talk service end to end, against a fake Live
// API (POST /v1/live/sessions, hangup) and a fake sideband WebSocket. What
// must hold: a chat on GPT-Live never mints an ElevenLabs token; the page
// gets an SDP answer and nothing of the key or the configuration; a task the
// model hands over reaches the daemon and its result is spoken; every call
// end closes the session; a restart closes what the last run left open.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTalkServer } = require('../lib/talk/server');
const { createOpenAIEngine } = require('../lib/talk/openai-engine');
const { startFakeWsServer } = require('./_helpers/fake-ws-server');

const CALL_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const KEY = 'sk-test-0123456789abcdefghijklmnop';
const PROMPTS = require('../voice-call/openai-live.json');
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const OFFER_DC = `${OFFER}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 0.0.0.0\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

const waitFor = async (check, ms = 4000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A fake Live API: `live.sessions` lists created session bodies, `live.respond`
 * picks the answer to a create, `live.hangups` lists hung-up ids. The
 * sideband server answers session.close with session.closed.
 */
async function fakeLive(t, { closeReplies = true } = {}) {
  // hangupStatuses: the answers to successive hangups (then 200).
  const live = { sessions: [], hangups: [], hangupStatuses: [], respond: null, seq: 0 };
  const sideband = await startFakeWsServer((conn) => {
    conn.onMessage((msg) => {
      if (msg.type === 'session.close' && closeReplies) conn.send({ type: 'session.closed', event_id: `closed_${Date.now()}`, reason: 'close_requested', usage: { seconds: 12 } });
    });
  });
  t.after(() => sideband.close());
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/live/sessions') {
      const body = JSON.parse(init.body);
      live.sessions.push({ body, headers: init.headers, redirect: init.redirect });
      if (live.respond) return live.respond(body);
      live.seq += 1;
      return new Response(JSON.stringify({ session: { id: `live_${live.seq}` }, transport: { type: 'webrtc', sdp: ANSWER } }), { status: 201 });
    }
    const hang = /^\/v1\/live\/sessions\/([^/]+)\/hangup$/.exec(u.pathname);
    if (hang) { live.hangups.push(hang[1]); return new Response(null, { status: live.hangupStatuses.shift() ?? 200 }); }
    return new Response(null, { status: 404 });
  };
  return { live, sideband, fetchImpl };
}

async function harness(t, { fake, engine = true, stateDir, validate = {}, daemon = {}, stub = false, timing = {} } = {}) {
  const f = fake || await fakeLive(t);
  const dir = tempDir(t, 'talk-openai-srv-');
  const keyFile = path.join(dir, 'openai.key');
  fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web', 'index.html'), '<!doctype html><title>t</title>');
  const calls = { validate: [], mint: 0, submit: [], status: [], end: [] };
  const logs = [];
  const logger = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
  const sessionsDir = stateDir || path.join(dir, 'state', 'openai-sessions');
  const openai = engine ? createOpenAIEngine({
    keyFile, prompts: PROMPTS, stateDir: sessionsDir, fetchImpl: f.fetchImpl,
    sidebandBase: f.sideband.url('').replace(/\/$/, ''), apiBase: 'https://api.openai.test', logger,
    timing: { closeWaitMs: 500, reattachDelaysMs: [20], closeRetryDelaysMs: [20, 40], ...timing },
  }) : null;
  const { createStubTasks } = require('../lib/talk/stub-tasks');
  const { server, registry, leftovers, shutdown } = createTalkServer({
    staticDir: path.join(dir, 'web'),
    daemon: {
      validateCall: async (input) => {
        calls.validate.push(input);
        return { callId: CALL_ID, chatLabel: 'Ivan DM', callerName: 'Ivan', context: '[x] Ivan: hi', superseded: [], engine: 'openai', openai: { voice: 'marin', idleTimeoutS: 60 }, ...validate };
      },
      submitTask: async (input) => { calls.submit.push(input); return daemon.submitTask ? daemon.submitTask(input) : { taskId: input.taskId }; },
      taskStatus: async (input) => { calls.status.push(input); return daemon.taskStatus ? daemon.taskStatus(input) : { state: 'pending' }; },
      endCall: async (input) => { calls.end.push(input); return { duplicate: false, jobSubmitted: true }; },
    },
    minter: { mint: async () => { calls.mint += 1; return 'conversation-token'; } },
    stubTasks: stub ? createStubTasks({ delayMs: 50 }) : null,
    openai,
    logger,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const start = () => post('/api/call/start', { initData: 'init', startToken: 'token' });
  const connect = (sdp = OFFER) => post('/api/call/connect', { callId: CALL_ID, sdp });
  return { ...f, calls, logs, registry, leftovers, shutdown, post, start, connect, sessionsDir, keyFile };
}

const sidebandConn = (h, i = 0) => h.sideband.connections[i];

describe('starting a GPT-Live call', () => {
  test('call/start names the engine and mints no ElevenLabs token; call/connect returns only the SDP answer', async (t) => {
    const h = await harness(t);
    const started = await h.start();
    assert.equal(started.status, 200);
    assert.deepEqual(started.body, { engine: 'openai', callId: CALL_ID, chatLabel: 'Ivan DM' });
    assert.equal(h.calls.mint, 0);
    const res = await h.connect();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { answer: ANSWER });
    // The session: our model, our voice, our prompt; the key in a header only.
    const [created] = h.live.sessions;
    assert.equal(created.headers.authorization, `Bearer ${KEY}`);
    assert.equal(created.redirect, 'error');
    assert.equal(created.body.session.model, 'gpt-live-1.1');
    assert.equal(created.body.session.audio.output.voice, 'marin');
    assert.equal(created.body.session.idle_timeout_s, 60);
    assert.deepEqual(created.body.transport, { type: 'webrtc', sdp: OFFER });
    assert.match(created.body.session.input[0].content[0].text, /\[x\] Ivan: hi|\(x\) Ivan: hi/);
    // The sideband is attached before the answer goes back.
    assert.equal(sidebandConn(h).req.url, '/v1/live/sessions/live_1/attach');
    assert.equal(sidebandConn(h).req.headers.authorization, `Bearer ${KEY}`);
    // The session id waits on disk until the session is closed.
    assert.equal(fs.readdirSync(h.sessionsDir).length, 1);
    for (const line of h.logs) assert.ok(!line.includes(KEY) && !line.includes('Shumabit, Ivan'), line);
  });

  test('connect needs a live GPT-Live call, an SDP offer, and happens once', async (t) => {
    const h = await harness(t);
    assert.equal((await h.connect()).status, 404, 'before call/start');
    await h.start();
    assert.equal((await h.post('/api/call/connect', { callId: CALL_ID, sdp: 'hello' })).status, 400);
    assert.equal((await h.post('/api/call/connect', { callId: CALL_ID, sdp: `v=0${'a'.repeat(40 * 1024)}` })).status, 400);
    assert.equal((await h.post('/api/call/connect', { callId: CALL_ID, sdp: `v=0${'a'.repeat(60 * 1024)}` })).status, 413);
    assert.equal((await h.connect()).status, 200);
    assert.equal((await h.connect()).status, 409);
    assert.equal(h.live.sessions.length, 1);
    const g = await harness(t, { validate: { engine: 'elevenlabs', openai: undefined } });
    assert.equal((await g.start()).body.engine, 'elevenlabs');
    assert.equal((await g.connect()).status, 400, 'an ElevenLabs call has no GPT-Live session');
    assert.equal(g.live.sessions.length, 0);
  });

  test('an offer Live refuses is offer-rejected and the call stays open for one retry with a data channel', async (t) => {
    const h = await harness(t);
    await h.start();
    h.live.respond = () => new Response(JSON.stringify({ error: { code: 'invalid_sdp', param: 'transport.sdp', message: 'no data channel' } }), { status: 400 });
    const refused = await h.connect(OFFER);
    assert.deepEqual(refused, { status: 422, body: { error: 'offer-rejected' } });
    assert.ok(h.logs.some((l) => /connect failed .*code=OPENAI_REJECTED api_code=invalid_sdp api_param=transport\.sdp data_channel=0/.test(l)), h.logs.join('\n'));
    h.live.respond = null;
    const res = await h.connect(OFFER_DC);
    assert.equal(res.status, 200);
    assert.ok(h.logs.some((l) => /openai connect ref=AbCdEf data_channel=1/.test(l)));
  });

  test('a call gets two session creates at most (the offer and its data-channel retry); a third is 429 and reaches no API', async (t) => {
    // Each create bills 15 s up front, so a page stuck in a retry loop
    // must not keep creating sessions.
    const h = await harness(t);
    await h.start();
    h.live.respond = () => new Response('{}', { status: 503 });
    assert.equal((await h.connect()).status, 502);
    assert.equal((await h.connect()).status, 502);
    assert.deepEqual(await h.connect(), { status: 429, body: { error: 'too-many-attempts' } });
    assert.equal(h.live.sessions.length, 2);
  });

  test('Live down is voice-unavailable; ending that call gives its link back (not-started)', async (t) => {
    const h = await harness(t);
    await h.start();
    h.live.respond = () => new Response('{}', { status: 503 });
    assert.deepEqual(await h.connect(), { status: 502, body: { error: 'voice-unavailable' } });
    await h.post('/api/call/end', { callId: CALL_ID, trigger: 'start-failed' });
    await waitFor(() => h.calls.end.length === 1);
    assert.equal(h.calls.end[0].reason, 'not-started');
  });

  test('without POLYGRAM_TALK_OPENAI_KEY_FILE a GPT-Live chat is voice-unavailable and its link is given back', async (t) => {
    const h = await harness(t, { engine: false });
    assert.deepEqual(await h.start(), { status: 502, body: { error: 'voice-unavailable' } });
    await waitFor(() => h.calls.end.length === 1);
    assert.deepEqual(h.calls.end, [{ callId: CALL_ID, transcript: '', reason: 'not-started' }]);
    assert.equal(h.calls.mint, 0);
  });

  test('a sideband that cannot attach hangs the session up and fails the connect', async (t) => {
    const fake = await fakeLive(t);
    const refusing = await startFakeWsServer(() => {}, { rejectStatus: 403 });
    t.after(() => refusing.close());
    const h = await harness(t, { fake: { ...fake, sideband: refusing } });
    await h.start();
    assert.deepEqual(await h.connect(), { status: 502, body: { error: 'voice-unavailable' } });
    assert.deepEqual(h.live.hangups, ['live_1']);
    assert.deepEqual(fs.readdirSync(h.sessionsDir), []);
  });
});

describe('a GPT-Live call in progress', () => {
  test('a role task reaches the daemon with its role; a role the daemon refuses is refused to the model, not started', async (t) => {
    const roles = [{ name: 'ops', about: 'Operations', label: 'UMI management · ops' }];
    const h = await harness(t, {
      validate: { roles },
      daemon: { submitTask: async (input) => { if (input.taskId === 't2') throw Object.assign(new Error('not a member'), { code: 'VOICE_CALL_NOT_MEMBER' }); return { taskId: input.taskId }; } },
    });
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    const ask = (callId, delegation, args) => conn.send({
      type: 'response.event', event_id: `e_${callId}`, delegation_id: delegation,
      event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name: 'ask_agent', arguments: JSON.stringify(args) } },
    });
    ask('call_1', 'd1', { task: 'Plan this week?', role: 'ops', confirmed_by_voice: false });
    await waitFor(() => h.calls.submit.length === 1);
    assert.equal(h.calls.submit[0].role, 'ops');
    ask('call_2', 'd2', { task: 'Plan next week?', role: 'ops', confirmed_by_voice: false });
    await waitFor(() => conn.messages.some((m) => m.type === 'response.item.create' && m.item.call_id === 'call_2'));
    const out = JSON.parse(conn.messages.find((m) => m.type === 'response.item.create' && m.item.call_id === 'call_2').item.output);
    assert.deepEqual([out.status, out.reason], ['refused', 'not-member']);
  });

  test('the sideband\'s words move the call\'s silence clock; its audio levels do not', async (t) => {
    // The call ends after its silence (calls.js). A room with noise and no
    // words must not keep it alive, so only transcripts count.
    const h = await harness(t);
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    const call = h.registry.get(CALL_ID);
    call.heardAt = 0;
    const voiced = Buffer.alloc(960 * 2);
    for (let i = 0; i < 960; i += 1) voiced.writeInt16LE(i % 2 ? 4000 : -4000, i * 2);
    conn.send({ type: 'session.input_audio.append', event_id: 'a1', audio: voiced.toString('base64') });
    conn.send({ type: 'session.output_audio.delta', event_id: 'a2', delta: voiced.toString('base64') });
    conn.send({ type: 'session.output_transcript.delta', event_id: 'a3', delta: '  ' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(call.heardAt, 0, 'noise and blank transcripts are not heard');
    conn.send({ type: 'session.input_transcript.delta', event_id: 'a4', delta: 'Алло', start_ms: 0, end_ms: 400 });
    await waitFor(() => call.heardAt > 0);
    // The caller's speech-level audio marks speech in progress (it holds the
    // end at the limit a little), without counting as words.
    assert.ok(call.voiceAt > 0, 'the reflected voice was seen');
  });

  test('the model\'s ask_agent reaches the daemon, its result is spoken, and the end hands the transcript over and closes the session', async (t) => {
    let state = { state: 'pending' };
    const h = await harness(t, { daemon: { taskStatus: async () => state } });
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    conn.send({ type: 'session.input_transcript.delta', event_id: 'e1', delta: 'Проверь заказы', start_ms: 1000, end_ms: 1800 });
    conn.send({ type: 'session.output_transcript.delta', event_id: 'e2', delta: 'Сейчас посмотрю.', start_ms: 2500, end_ms: 3200 });
    conn.send({
      type: 'response.event', event_id: 'e3', delegation_id: 'item_1',
      event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'ask_agent', arguments: JSON.stringify({ task: 'Проверь новые заказы за сегодня' }) } },
    });
    await waitFor(() => h.calls.submit.length === 1);
    assert.deepEqual(h.calls.submit, [{ callId: CALL_ID, taskId: 't1', task: 'Проверь новые заказы за сегодня' }]);
    await waitFor(() => conn.messages.some((m) => m.type === 'response.create'));
    const output = conn.messages.find((m) => m.type === 'response.item.create');
    assert.deepEqual(JSON.parse(output.item.output), { status: 'started', taskId: 't1', note: 'The result comes later in this call.' });
    // The service polls GPT-Live's task itself (its page does not), and
    // each pending answer keeps the task holding a silent call open.
    await waitFor(() => h.registry.get(CALL_ID).tasks.get('t1').lastPolledAt > 0, 6000);
    state = { state: 'done', result: '14 новых заказов, два оптовых из Бангкока.' };
    await waitFor(() => conn.messages.some((m) => m.type === 'session.commentary.append'), 6000);
    const append = conn.messages.find((m) => m.type === 'session.commentary.append');
    assert.equal(append.delegation_id, null);
    assert.match(append.content, /«14 новых заказов, два оптовых из Бангкока\.»/);
    conn.send({ type: 'session.commentary.appended', event_id: 'e4', client_event_id: append.event_id, start_ms: 9000, end_ms: 9000 });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal((await h.post('/api/call/end', { callId: CALL_ID, trigger: 'end-button' })).status, 200);
    await waitFor(() => conn.messages.some((m) => m.type === 'session.close'));
    await waitFor(() => fs.readdirSync(h.sessionsDir).length === 0);
    await waitFor(() => h.calls.end.length === 1);
    assert.equal(h.calls.end[0].reason, 'page-end');
    assert.equal(h.calls.end[0].transcript, [
      'Ivan: Проверь заказы',
      'Shumabit: Сейчас посмотрю.',
      'Shumabit → agent: Проверь новые заказы за сегодня',
      '(result of task t1 arrived)',
    ].join('\n'));
    assert.ok(h.logs.some((l) => /openai session end ref=AbCdEf reason=close_requested s=12/.test(l)), h.logs.join('\n'));
  });

  test('a result that finished while the session was paused waits for the caller\'s voice; the page is told it is ready', async (t) => {
    let state = { state: 'pending' };
    const h = await harness(t, { daemon: { taskStatus: async () => state } });
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    conn.send({
      type: 'response.event', event_id: 'e1', delegation_id: 'item_1',
      event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'ask_agent', arguments: JSON.stringify({ task: 'Проверь заказы' }) } },
    });
    await waitFor(() => h.calls.submit.length === 1);
    conn.send({ type: 'session.paused', event_id: 'e2' });
    state = { state: 'done', result: '14 новых заказов.' };
    // The service polls the task every 2 s; then the page's poll says so.
    let ready = false;
    for (const until = Date.now() + 6000; !ready && Date.now() < until;) {
      ready = (await h.post('/api/call/tasks', { callId: CALL_ID })).body.resultReady === true;
      if (!ready) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(ready, true, 'the page hears a result is ready');
    assert.ok(!conn.messages.some((m) => m.type === 'session.commentary.append'), 'nothing appended into the paused session');
    conn.send({ type: 'session.resumed', event_id: 'e3' });
    await waitFor(() => conn.messages.some((m) => m.type === 'session.commentary.append'), 6000);
    assert.equal((await h.post('/api/call/tasks', { callId: CALL_ID })).body.resultReady, undefined);
  });

  // Ivan, after testing 0.72.1 (2026-12-02): Mute only stops the model
  // hearing (a result is spoken as it arrives); Pause also holds results
  // until resume (the page is told one is ready).
  async function oneTask(h) {
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    conn.send({
      type: 'response.event', event_id: 'e1', delegation_id: 'item_1',
      event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'ask_agent', arguments: JSON.stringify({ task: 'Проверь заказы' }) } },
    });
    await waitFor(() => h.calls.submit.length === 1);
    return conn;
  }

  test('mute: the session\'s input is muted and a result is still spoken', async (t) => {
    let state = { state: 'pending' };
    const h = await harness(t, { daemon: { taskStatus: async () => state } });
    const conn = await oneTask(h);
    assert.deepEqual((await h.post('/api/call/mute', { callId: CALL_ID, muted: true })).body, { ok: true, muted: true });
    await waitFor(() => conn.messages.some((m) => m.type === 'session.input_audio.mute'));
    state = { state: 'done', result: '14 новых заказов.' };
    await waitFor(() => conn.messages.some((m) => m.type === 'session.commentary.append'), 6000);
    assert.equal((await h.post('/api/call/mute', { callId: CALL_ID, muted: 'yes' })).status, 400);
    assert.equal((await h.post('/api/call/mute', { callId: 'OtherCallIdOtherCallId', muted: true })).status, 404);
  });

  test('pause: the input is muted, a result waits for resume, then it is spoken', async (t) => {
    let state = { state: 'pending' };
    const h = await harness(t, { daemon: { taskStatus: async () => state } });
    const conn = await oneTask(h);
    assert.deepEqual((await h.post('/api/call/pause', { callId: CALL_ID, paused: true })).body, { ok: true, paused: true });
    await waitFor(() => conn.messages.some((m) => m.type === 'session.input_audio.mute'));
    state = { state: 'done', result: '14 новых заказов.' };
    let ready = false;
    for (const until = Date.now() + 6000; !ready && Date.now() < until;) {
      ready = (await h.post('/api/call/tasks', { callId: CALL_ID })).body.resultReady === true;
      if (!ready) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(ready, true, 'the page hears a result is held');
    assert.ok(!conn.messages.some((m) => m.type === 'session.commentary.append'), 'nothing spoken while paused');
    await h.post('/api/call/pause', { callId: CALL_ID, paused: false });
    await waitFor(() => conn.messages.some((m) => m.type === 'session.input_audio.unmute'));
    await waitFor(() => conn.messages.some((m) => m.type === 'session.commentary.append'), 6000);
    assert.equal((await h.post('/api/call/pause', { callId: CALL_ID, paused: 1 })).status, 400);
    assert.equal((await h.post('/api/call/pause', { callId: 'OtherCallIdOtherCallId', paused: true })).status, 404);
  });

  // Ivan (0.72.x): the page's barge-in reaches the session.
  test('barge-in: the page\'s report tells the session to stop and listen', async (t) => {
    const h = await harness(t);
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    assert.deepEqual((await h.post('/api/call/barge-in', { callId: CALL_ID })).body, { ok: true });
    await waitFor(() => conn.messages.some((m) => m.type === 'session.instructions.append'));
    assert.equal((await h.post('/api/call/barge-in', { callId: 'OtherCallIdOtherCallId' })).status, 404);
  });

  test('OpenAI ending the session ends the call (voice-ended); the page then hears the call is gone', async (t) => {
    const h = await harness(t);
    await h.start();
    await h.connect();
    sidebandConn(h).send({ type: 'session.closed', event_id: 'c1', reason: 'expired', usage: { seconds: 3600 } });
    await waitFor(() => h.calls.end.length === 1);
    assert.equal(h.calls.end[0].reason, 'voice-ended');
    assert.equal((await h.post('/api/call/ping', { callId: CALL_ID })).status, 404);
    await waitFor(() => fs.readdirSync(h.sessionsDir).length === 0);
  });

  test('a sideband lost for good ends the call (voice-lost) and hangs the session up', async (t) => {
    const fake = await fakeLive(t);
    let n = 0;
    const flaky = await startFakeWsServer((conn) => { n += 1; if (n === 1) setTimeout(() => conn.close(1011), 50); else conn.close(1011); });
    t.after(() => flaky.close());
    const h = await harness(t, { fake: { ...fake, sideband: flaky } });
    await h.start();
    assert.equal((await h.connect()).status, 200);
    await waitFor(() => h.calls.end.length === 1);
    assert.equal(h.calls.end[0].reason, 'voice-lost');
    await waitFor(() => h.live.hangups.length === 1);
    assert.deepEqual(h.live.hangups, ['live_1']);
  });

  test('a hangup that fails is tried again in the service with backoff, three times in all; then the id is forgotten', async (t) => {
    // Without a retry an open session kept billing until the next restart.
    const fake = await fakeLive(t);
    let n = 0;
    const flaky = await startFakeWsServer((conn) => { n += 1; if (n === 1) setTimeout(() => conn.close(1011), 50); else conn.close(1011); });
    t.after(() => flaky.close());
    const h = await harness(t, { fake: { ...fake, sideband: flaky }, timing: { closeRetryDelaysMs: [30, 60] } });
    h.live.hangupStatuses.push(503, 502);
    await h.start();
    assert.equal((await h.connect()).status, 200);
    await waitFor(() => h.calls.end.length === 1);
    await waitFor(() => h.live.hangups.length === 3);
    await waitFor(() => fs.readdirSync(h.sessionsDir).length === 0);
    assert.ok(h.logs.some((l) => /openai session end ref=AbCdEf reason=hangup s=- tries=3/.test(l)), h.logs.join('\n'));
  });

  test('stub tasks work on GPT-Live too: the canned result is spoken', async (t) => {
    const h = await harness(t, { stub: true });
    await h.start();
    await h.connect();
    const conn = sidebandConn(h);
    conn.send({
      type: 'response.event', event_id: 'e1', delegation_id: 'item_1',
      event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'ask_agent', arguments: '{"task":"ping"}' } },
    });
    await waitFor(() => conn.messages.some((m) => m.type === 'session.commentary.append'), 6000);
    assert.match(conn.messages.find((m) => m.type === 'session.commentary.append').content, /This is a test result for the task/);
    assert.equal(h.calls.submit.length, 0);
  });

  test('a call dropped while its session is being created still gets it closed, and service stop waits for that', async (t) => {
    const h = await harness(t);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    h.live.respond = async () => {
      await held;
      return new Response(JSON.stringify({ session: { id: 'live_late' }, transport: { type: 'webrtc', sdp: ANSWER } }), { status: 201 });
    };
    await h.start();
    const connecting = h.connect();
    await waitFor(() => h.live.sessions.length === 1);
    const stopping = h.shutdown(4000);
    release();
    await stopping;
    // Closed before the service would exit: over its sideband, or hung up.
    const closedOverSideband = h.sideband.connections.some((c) => c.messages.some((m) => m.type === 'session.close'));
    assert.ok(closedOverSideband || h.live.hangups.includes('live_late'), 'the late session was closed');
    assert.deepEqual(fs.readdirSync(h.sessionsDir), []);
    assert.equal((await connecting).status, 404);
  });

  test('at service stop a session that does not answer session.close is hung up within the stop\'s wait', async (t) => {
    // polygram-talk exits 8 s after SIGTERM: a 5 s close wait plus retries
    // would leave the session open until the next start.
    const fake = await fakeLive(t, { closeReplies: false });
    const h = await harness(t, { fake, timing: { closeWaitMs: undefined } });
    await h.start();
    await h.connect();
    const t0 = Date.now();
    await h.shutdown(3500);
    assert.deepEqual(h.live.hangups, ['live_1']);
    assert.ok(Date.now() - t0 < 3500, `took ${Date.now() - t0} ms`);
    assert.deepEqual(fs.readdirSync(h.sessionsDir), []);
  });

  test('service stop closes the open session before exit', async (t) => {
    const h = await harness(t);
    await h.start();
    await h.connect();
    await h.shutdown(2000);
    assert.ok(sidebandConn(h).messages.some((m) => m.type === 'session.close'));
    assert.deepEqual(fs.readdirSync(h.sessionsDir), []);
    assert.equal(h.calls.end[0]?.reason, 'service-stop');
  });
});

describe('restart', () => {
  test('a session the last run left open is closed at the next start, then forgotten', async (t) => {
    const fake = await fakeLive(t);
    const first = await harness(t, { fake, closeReplies: true });
    await first.start();
    await first.connect();
    // The service dies without closing: the id stays on disk.
    assert.equal(fs.readdirSync(first.sessionsDir).length, 1);
    const second = await harness(t, { fake, stateDir: first.sessionsDir });
    await second.leftovers;
    const attach = fake.sideband.connections.at(-1);
    assert.equal(attach.req.url, '/v1/live/sessions/live_1/attach');
    assert.ok(attach.messages.some((m) => m.type === 'session.close'));
    assert.deepEqual(fs.readdirSync(first.sessionsDir), []);
  });

  test('a leftover whose sideband will not attach is hung up instead', async (t) => {
    const fake = await fakeLive(t);
    const dir = tempDir(t, 'talk-openai-left-');
    const sessionsDir = path.join(dir, 'openai-sessions');
    const refusing = await startFakeWsServer(() => {}, { rejectStatus: 404 });
    t.after(() => refusing.close());
    // Seed a leftover through an engine of its own.
    const seeder = await harness(t, { fake, stateDir: sessionsDir });
    await seeder.start();
    await seeder.connect();
    const second = await harness(t, { fake: { ...fake, sideband: refusing }, stateDir: sessionsDir });
    await second.leftovers;
    assert.deepEqual(fake.live.hangups, ['live_1']);
    assert.deepEqual(fs.readdirSync(sessionsDir), []);
  });
});
