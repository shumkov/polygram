'use strict';

// A Google Meet bot through the real talk server, with a fake daemon, a fake
// Recall and a fake GPT-Live. What must hold: a requested meeting is claimed
// once and its bot is sent with our page (single-use token in the fragment,
// never the callId); the page's token works once; its GPT-Live session is a
// meeting session; the bot's name heard on the sideband arms the gate; only
// signed webhooks are read; "Shumabit, leave" in the chat ends the meeting,
// the bot leaves and the transcript goes to the daemon.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createTalkServer, PAGE_CSP } = require('../lib/talk/server');
const { createOpenAIEngine } = require('../lib/talk/openai-engine');
const { startFakeWsServer } = require('./_helpers/fake-ws-server');

const CALL_ID = 'MeEtCaLlIdMeEtCaLlId01';
const REQ = 'req_abcdefghijklmnop';
const BOT_ID = '3f6c1c4e-8a52-4f53-9a1e-2b7d3c9e0a11';
const KEY = 'sk-test-0123456789abcdefghijklmnop';
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 0.0.0.0\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const SECRET_BYTES = crypto.randomBytes(24);
const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;

const waitFor = async (check, ms = 4000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

function signed(body) {
  const id = `msg_${crypto.randomBytes(4).toString('hex')}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', SECRET_BYTES).update(`${id}.${ts}.${body}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
}

async function harness(t, { mode = 'chat', chatRefuse = () => false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-meet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'openai.key');
  fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const secretFile = path.join(dir, 'recall-webhook.secret');
  fs.writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  const web = path.join(dir, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>call</title>');
  fs.writeFileSync(path.join(web, 'meet-bot.html'), '<!doctype html><title>meet</title>');

  const sessions = [];
  const sideband = await startFakeWsServer((conn) => {
    conn.onMessage((msg) => {
      if (msg.type === 'session.close') conn.send({ type: 'session.closed', event_id: `c_${Date.now()}`, reason: 'close_requested', usage: { seconds: 5 } });
    });
  });
  t.after(() => sideband.close());
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/live/sessions') {
      sessions.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ session: { id: 'live_1' }, transport: { type: 'webrtc', sdp: ANSWER } }), { status: 201 });
    }
    return new Response(null, { status: 200 });
  };
  const openai = createOpenAIEngine({
    keyFile, prompts: require('../voice-call/openai-live.json'), meetPrompts: require('../voice-call/meet-live.json'),
    stateDir: path.join(dir, 'state', 'openai-sessions'), fetchImpl,
    sidebandBase: sideband.url('').replace(/\/$/, ''), apiBase: 'https://api.openai.test', logger: { log() {}, error() {} },
    timing: { closeWaitMs: 300, reattachDelaysMs: [20], closeRetryDelaysMs: [20] },
  });

  const daemonCalls = { claim: [], update: [], mode: [], end: [], submit: [] };
  let taskState = { state: 'pending' };
  let pollAnswer = { requests: [{ requestId: REQ, link: 'https://meet.google.com/abc-defg-hij' }], active: [], stops: [] };
  let polls = 0;
  const daemon = {
    meetPoll: async () => { polls += 1; return pollAnswer; },
    meetClaim: async ({ requestId }) => {
      daemonCalls.claim.push(requestId);
      // A claimed meeting is polled back in the mode it was claimed in, as
      // the daemon stores it.
      pollAnswer = { requests: [], active: [{ requestId: REQ, mode }], stops: [] };
      return {
        callId: CALL_ID, link: 'https://meet.google.com/abc-defg-hij', mode, modeLocked: false, tasksAllowed: true,
        chatLabel: 'Ivan DM', callerName: 'Ivan', place: { kind: 'private', label: 'Ivan DM', role: null },
        roles: [{ name: 'ops', about: 'Operations', label: 'UMI management · ops' }],
        context: '[2026-12-02 08:55 UTC] Ivan (caller): план на декабрь',
        silenceEndS: 600, maxDurationS: 3600, engine: 'openai', openai: { voice: 'cinder', idleTimeoutS: 30 },
      };
    },
    meetUpdate: async (input) => { daemonCalls.update.push(input); return { recorded: true }; },
    meetMode: async (input) => { daemonCalls.mode.push(input); return { stored: true }; },
    submitTask: async (input) => { daemonCalls.submit.push(input); return { taskId: input.taskId }; },
    taskStatus: async () => taskState,
    endCall: async (input) => { daemonCalls.end.push(input); return { duplicate: false, jobSubmitted: true }; },
  };
  const recallCalls = { create: [], leave: [], chat: [] };
  const logs = [];
  const recall = {
    createBot: async (args) => { recallCalls.create.push(args); return { botId: BOT_ID }; },
    leave: async (botId) => { recallCalls.leave.push(botId); },
    sendChat: async (botId, text, opts) => {
      recallCalls.chat.push({ text, opts });
      if (chatRefuse(text, opts)) throw Object.assign(new Error('refused'), { code: 'RECALL_HTTP_400' });
    },
    status: async () => ({ state: 'in-call', code: 'in_call_recording', subCode: null }),
  };
  const { server, shutdown } = createTalkServer({
    staticDir: web, daemon, minter: { mint: async () => 'x' }, openai,
    stateDir: path.join(dir, 'state'),
    meet: {
      recall, publicBase: 'https://chat.umi.store/talk', webhookSecretFile: secretFile, stateDir: path.join(dir, 'state', 'meet-calls'),
      pollMs: 20, statusMs: { joining: 30, inCall: 1000 },
    },
    logger: { log: (line) => logs.push(line), error: (line) => logs.push(line) },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await shutdown(500).catch(() => {}); await new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body, headers = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { base, post, logs, daemonCalls, recallCalls, sessions, sideband, shutdown, polls: () => polls, setPoll: (a) => { pollAnswer = a; }, setTask: (x) => { taskState = x; } };
}

const event = (name, inner) => JSON.stringify({ event: name, data: { data: inner, bot: { id: BOT_ID, metadata: {} } } });

test('a meeting from request to "Shumabit, leave"', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.recallCalls.create.length === 1);
  assert.deepEqual(h.daemonCalls.claim, [REQ]);
  const [bot] = h.recallCalls.create;
  assert.equal(bot.meetingUrl, 'https://meet.google.com/abc-defg-hij');
  assert.equal(bot.botName, 'Shumabit (AI)');
  assert.match(bot.pageUrl, /^https:\/\/chat\.umi\.store\/talk\/meet\/bot\/#[A-Za-z0-9_-]{32}$/);
  assert.ok(!bot.pageUrl.includes(CALL_ID) && !bot.eventsUrl.includes(CALL_ID), 'the callId never leaves the service');
  await waitFor(() => h.daemonCalls.update.length === 1);
  assert.deepEqual(h.daemonCalls.update[0], { callId: CALL_ID, botId: BOT_ID });

  // The page and its token, once.
  const page = await fetch(`${h.base}/meet/bot/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /meet/);
  const token = bot.pageUrl.split('#')[1];
  const traded = await h.post('/api/meet/token', { token });
  assert.equal(traded.status, 200);
  assert.equal((await h.post('/api/meet/token', { token })).status, 404);
  const { pageKey } = traded.body;

  // A meeting session: meeting prompts, the home chat's recent text, ask_agent only, the call's voice.
  const connected = await h.post('/api/meet/connect', { pageKey, sdp: OFFER });
  assert.deepEqual(connected.body, { answer: ANSWER });
  const [session] = h.sessions;
  assert.match(session.session.instructions, /## This meeting/);
  assert.equal(session.session.input.length, 1);
  assert.match(session.session.input[0].content[0].text, /Ivan \(caller\): план на декабрь/);
  assert.deepEqual(session.session.delegation.responses.tools.map((x) => x.name), ['ask_agent']);
  assert.equal(session.session.audio.output.voice, 'cinder');
  await waitFor(() => h.sideband.connections.length === 1);

  // The bot's name heard by GPT-Live arms the gate.
  h.sideband.connections[0].send({ type: 'session.input_transcript.delta', event_id: 'in_1', delta: 'Шумабит, сколько у нас денег?', start_ms: 0, end_ms: 900 });
  const next = await h.post('/api/meet/next', { pageKey });
  assert.deepEqual(next.body, { commands: ['arm'], working: false });

  // Webhooks: unsigned refused; a signed speaker change becomes a note to GPT-Live.
  const speech = event('participant_events.speech_on', { participant: { id: 7, name: 'Dina' }, data: null });
  const unsigned = await fetch(`${h.base}/meet/events/${bot.eventsUrl.split('/').pop()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: speech });
  assert.equal(unsigned.status, 401);
  const hook = `/meet/events/${bot.eventsUrl.split('/').pop()}`;
  assert.equal((await h.post(hook, speech, signed(speech))).status, 200);
  await waitFor(() => h.sideband.connections[0].messages.some((m) => m.type === 'session.thinking.append' && /Dina/.test(m.content)));

  // The disclosure is posted and pinned once the bot is in the call.
  await waitFor(() => h.recallCalls.chat.some((c) => c.opts?.pin === true));

  // "Shumabit, leave" in the Meet chat: the bot leaves, the call ends.
  const leave = event('participant_events.chat_message', { participant: { id: 9, name: 'Guest' }, data: { text: 'Шумабит, выйди', to: 'everyone' } });
  assert.equal((await h.post(hook, leave, signed(leave))).status, 200);
  await waitFor(() => h.recallCalls.leave.includes(BOT_ID));
  await waitFor(() => h.daemonCalls.end.some((e) => e.callId === CALL_ID && e.reason === 'asked-to-leave'));
  assert.equal((await h.post('/api/meet/next', { pageKey })).status, 410);
});

test('/meet stop from Telegram ends a running meeting', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.daemonCalls.update.length === 1);
  h.setPoll({ requests: [], active: [], stops: [{ requestId: REQ, botId: BOT_ID }] });
  await waitFor(() => h.daemonCalls.end.some((e) => e.reason === 'stopped'));
  assert.ok(h.recallCalls.leave.includes(BOT_ID));
});

test('after a crash, a restart sends the leftover bots away and ends their calls', async (t) => {
  const { createMeetManager } = require('../lib/talk/meet/manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-meet-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'abc.json'), JSON.stringify({ callId: CALL_ID, botId: BOT_ID }), { mode: 0o600 });
  const left = [];
  const ended = [];
  const manager = createMeetManager({
    daemon: { endCall: async (input) => { ended.push(input); return {}; }, meetPoll: async () => ({ requests: [], active: [], stops: [] }) },
    registry: { size: () => 0, sweep() {} },
    openai: null,
    recall: { leave: async (botId) => { left.push(botId); } },
    submitTask: async () => ({}), refreshTask: async () => null,
    publicBase: 'https://chat.umi.store/talk', stateDir: dir, pollMs: 60_000,
    logger: { log() {}, error() {} },
  });
  await manager.start();
  manager.stop();
  assert.deepEqual(left, [BOT_ID]);
  assert.deepEqual(ended, [{ callId: CALL_ID, transcript: '', reason: 'service-restart' }]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('talk mode: the page\'s gate is opened on its first poll, and again after it failed closed', async (t) => {
  const h = await harness(t, { mode: 'talk' });
  await waitFor(() => h.recallCalls.create.length === 1);
  const token = h.recallCalls.create[0].pageUrl.split('#')[1];
  const { pageKey } = (await h.post('/api/meet/token', { token })).body;
  // The daemon's poll reports the meeting's stored mode while it runs: let
  // it come round after the claim before the page's first poll, so the
  // order is fixed rather than left to timing.
  const seen = h.polls();
  await waitFor(() => h.polls() >= seen + 2);
  assert.deepEqual(h.daemonCalls.mode, [], 'the poll did not switch the meeting\'s mode');
  assert.deepEqual((await h.post('/api/meet/next', { pageKey, gate: 'closed' })).body.commands, ['open']);
  assert.deepEqual((await h.post('/api/meet/next', { pageKey, gate: 'closed' })).body.commands, ['open']);
});

test('a disclosure Meet will not pin goes unpinned; one it will not take at all ends the meeting', async (t) => {
  const pinRefused = await harness(t, { chatRefuse: (text, opts) => opts?.pin === true });
  await waitFor(() => pinRefused.recallCalls.chat.some((c) => /AI assistant/.test(c.text) && !c.opts?.pin));
  assert.ok(pinRefused.daemonCalls.end.every((e) => e.reason !== 'no-disclosure'));
  const refused = await harness(t, { chatRefuse: () => true });
  await waitFor(() => refused.daemonCalls.end.some((e) => e.reason === 'no-disclosure'));
  assert.ok(refused.recallCalls.leave.includes(BOT_ID));
});

test('the call page\'s API never reaches a meeting', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.daemonCalls.update.length === 1);
  assert.equal((await h.post('/api/call/ping', { callId: CALL_ID })).status, 404);
  assert.equal((await h.post('/api/task', { callId: CALL_ID, task: 'x' })).status, 404);
  assert.equal((await h.post('/api/call/end', { callId: CALL_ID })).status, 404);
  assert.ok(h.daemonCalls.end.every((e) => e.reason !== 'page-end'));
});

test('a service stop waits for the bots to leave, without a goodbye line', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.daemonCalls.update.length === 1);
  const chatsBefore = h.recallCalls.chat.length;
  await h.shutdown(2000);
  assert.ok(h.recallCalls.leave.includes(BOT_ID), 'the bot has left before the stop resolves');
  assert.ok(!h.recallCalls.chat.slice(chatsBefore).some((c) => /Leaving/.test(c.text)));
});

test('a mode switched in the meeting is not undone by the next poll; a Telegram switch still applies', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.daemonCalls.update.length === 1);
  const hook = `/meet/events/${h.recallCalls.create[0].eventsUrl.split('/').pop()}`;
  const talk = event('participant_events.chat_message', { participant: { id: 9, name: 'Ivan' }, data: { text: 'Shumabit, join the conversation', to: 'everyone' } });
  await h.post(hook, talk, signed(talk));
  await waitFor(() => h.daemonCalls.mode.some((x) => x.mode === 'talk'));
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!h.daemonCalls.mode.some((x) => x.mode === 'chat'), 'the poll still said chat: no switch back');
  h.setPoll({ requests: [], active: [{ requestId: REQ, mode: 'listen' }], stops: [] });
  await waitFor(() => h.daemonCalls.mode.some((x) => x.mode === 'listen'));
});

test('the bot\'s own chat lines coming back under another name are not questions', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.recallCalls.chat.some((c) => c.opts?.pin === true));
  const hook = `/meet/events/${h.recallCalls.create[0].eventsUrl.split('/').pop()}`;
  const echo = event('participant_events.chat_message', { participant: { id: 3, name: 'Shumabit (AI) (Guest)' }, data: { text: h.recallCalls.chat.find((c) => c.opts?.pin).text, to: 'everyone' } });
  await h.post(hook, echo, signed(echo));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(h.daemonCalls.submit, []);
});

test('ask_agent from an addressed turn reaches the daemon labelled with the asker; its result goes to the Meet chat', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.recallCalls.create.length === 1);
  const bot = h.recallCalls.create[0];
  const { pageKey } = (await h.post('/api/meet/token', { token: bot.pageUrl.split('#')[1] })).body;
  await h.post('/api/meet/connect', { pageKey, sdp: OFFER });
  await waitFor(() => h.sideband.connections.length === 1);
  const hook = `/meet/events/${bot.eventsUrl.split('/').pop()}`;
  const speech = event('participant_events.speech_on', { participant: { id: 7, name: 'Dina Shumkova' }, data: null });
  await h.post(hook, speech, signed(speech));
  const conn = h.sideband.connections[0];
  conn.send({ type: 'session.input_transcript.delta', event_id: 'in_1', delta: 'Шума бит, что у Опса в плане на декабрь?', start_ms: 0, end_ms: 1500 });
  await waitFor(() => conn.messages.length > 0);
  conn.send({ type: 'response.event', event_id: 'ev_1', delegation_id: 'd1',
    event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'ask_agent', arguments: JSON.stringify({ task: 'Что у Опса в плане на декабрь?', confirmed_by_voice: true }) } } });
  await waitFor(() => h.daemonCalls.submit.length === 1);
  assert.equal(h.daemonCalls.submit[0].callId, CALL_ID);
  assert.equal(h.daemonCalls.submit[0].task, 'Dina Shumkova: Что у Опса в плане на декабрь?');
  assert.equal(h.daemonCalls.submit[0].confirmedByVoice, undefined, 'Dina is not the starter: her yes confirms nothing');
  const ivan = event('participant_events.speech_on', { participant: { id: 8, name: 'Ivan Shumkov' }, data: null });
  await h.post(hook, ivan, signed(ivan));
  await new Promise((r) => setTimeout(r, 50));
  conn.send({ type: 'response.event', event_id: 'ev_2', delegation_id: 'd2',
    event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c2', name: 'ask_agent', arguments: JSON.stringify({ task: 'Отправь Насте прайс', confirmed_by_voice: true }) } } });
  await waitFor(() => h.daemonCalls.submit.length === 2);
  assert.equal(h.daemonCalls.submit[1].confirmedByVoice, true, 'Ivan brought the bot: his yes after the read-back confirms');
  await waitFor(() => conn.messages.some((m) => m.type === 'response.item.create' && /started/.test(m.item.output)));
  // The tile shows the open task.
  const seen = [];
  while (!seen.includes('status:working') && seen.length < 5) seen.push(...(await h.post('/api/meet/next', { pageKey, gate: 'armed' })).body.commands);
  assert.ok(seen.includes('status:working'), JSON.stringify(seen));
  h.setTask({ state: 'done', result: 'В декабре: запуск зимней коллекции и инвентаризация.' });
  await waitFor(() => h.recallCalls.chat.some((c) => /зимней коллекции/.test(c.text) && /Telegram/.test(c.text)), 8000);
});

test('a role asked in a meeting: the daemon gets the role, the session lists it, the chat line names it and its topic', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.recallCalls.create.length === 1);
  const bot = h.recallCalls.create[0];
  const { pageKey } = (await h.post('/api/meet/token', { token: bot.pageUrl.split('#')[1] })).body;
  await h.post('/api/meet/connect', { pageKey, sdp: OFFER });
  await waitFor(() => h.sideband.connections.length === 1);
  assert.match(h.sessions[0].session.instructions, /- ops: Operations/);
  const conn = h.sideband.connections[0];
  // The bot's name in what GPT-Live heard opens the addressed window.
  conn.send({ type: 'session.input_transcript.delta', event_id: 'in_1', delta: 'Шумабит, спроси Опс, какой план на неделю?', start_ms: 0, end_ms: 1500 });
  await new Promise((r) => setTimeout(r, 100));
  conn.send({ type: 'response.event', event_id: 'ev_1', delegation_id: 'd1',
    event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'ask_agent', arguments: JSON.stringify({ task: 'Какой план на неделю?', role: 'ops', confirmed_by_voice: false }) } } });
  await waitFor(() => h.daemonCalls.submit.length === 1);
  assert.equal(h.daemonCalls.submit[0].role, 'ops');
  h.setTask({ state: 'done', result: 'Запуск зимней коллекции 10-го.' });
  await waitFor(() => h.recallCalls.chat.some((c) => /^Ops: Запуск зимней коллекции/.test(c.text)), 8000);
  const line = h.recallCalls.chat.find((c) => /^Ops: /.test(c.text)).text;
  assert.match(line, /\(full answer in Telegram: UMI management · ops\)$/);
});

const directives = (policy) => new Map(String(policy || '').split(';').map((d) => d.trim()).filter(Boolean)
  .map((d) => [d.split(/\s+/)[0], d.split(/\s+/).slice(1).join(' ')]));

test('the bot page\'s policy leaves Recall\'s microphone code alone; the strict one only reports', async (t) => {
  // Recall's browser supplies the page's microphone with code of its own.
  // Under the call page's policy getUserMedia threw a SecurityError there
  // (code 18: a worker its code builds from a blob: URL is refused by
  // worker-src 'self', and Chrome before 134 throws for it), so the bot sat
  // in the meeting with "error: 18" and never connected its voice.
  const h = await harness(t);
  const res = await fetch(`${h.base}/meet/bot/`);
  assert.equal(res.status, 200);
  const enforced = directives(res.headers.get('content-security-policy'));
  for (const name of ['default-src', 'script-src', 'script-src-elem', 'worker-src', 'child-src', 'connect-src', 'media-src']) {
    assert.equal(enforced.get(name), undefined, `${name} would limit what Recall adds to the page`);
  }
  // Nobody frames, re-bases or posts the page anywhere.
  assert.equal(enforced.get('frame-ancestors'), "'none'");
  assert.equal(enforced.get('object-src'), "'none'");
  assert.equal(enforced.get('base-uri'), "'none'");
  assert.equal(enforced.get('form-action'), "'none'");
  // The strict policy still runs, report-only: the page reports what it
  // would refuse, which says what Recall's code does.
  const strict = directives(res.headers.get('content-security-policy-report-only'));
  assert.equal(strict.get('worker-src'), "'self'");
  assert.equal(strict.get('script-src'), "'self'");
  assert.equal(strict.get('connect-src'), "'self'");

  // The call page keeps its policy, also when asked for under the bot's path.
  for (const p of ['/', '/meet/bot/index.html']) {
    const page = await fetch(`${h.base}${p}`);
    assert.equal(page.status, 200, p);
    assert.equal(page.headers.get('content-security-policy'), PAGE_CSP, p);
    assert.equal(page.headers.get('content-security-policy-report-only'), null, p);
  }
});

test('the bot page\'s error and policy reports reach the service log, without its key and bounded', async (t) => {
  const h = await harness(t);
  await waitFor(() => h.recallCalls.create.length === 1);
  const token = h.recallCalls.create[0].pageUrl.split('#')[1];
  const { pageKey } = (await h.post('/api/meet/token', { token })).body;
  const sent = await h.post('/api/meet/report', {
    pageKey,
    events: [
      {
        type: 'error', name: 'SecurityError', code: 18,
        message: `Failed to construct 'Worker': denied "${pageKey}"`,
        stack: 'SecurityError: Failed to construct \'Worker\'\n    at MediaDevices.getUserMedia (<anonymous>:4:15)\n    at main (https://chat.umi.store/talk/meet/bot/meet-bot.js:86:52)',
        ua: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0 Safari/537.36', at: 1,
      },
      { type: 'csp', directive: 'worker-src', blocked: 'blob', source: 'https://chat.umi.store/talk/meet/bot/meet-bot.js', line: 86, enforced: false, at: 2 },
    ],
  });
  assert.equal(sent.status, 200);
  const error = h.logs.find((l) => l.startsWith('[meet] page error'));
  assert.ok(error, h.logs.join('\n'));
  assert.match(error, /^\[meet\] page error ref=MeEtCa name=SecurityError code=18 /);
  assert.match(error, /at MediaDevices\.getUserMedia \(<anonymous>:4:15\) \| at main \(https:\/\/chat\.umi\.store\/talk\/meet\/bot\/meet-bot\.js:86:52\)/);
  assert.match(error, /Chrome\/131\.0\.0\.0/);
  assert.ok(!error.includes(pageKey), 'the page key never reaches the log');
  assert.ok(!/[\r\n]/.test(error), 'one line per report');
  const csp = h.logs.find((l) => l.startsWith('[meet] page csp'));
  assert.equal(csp, '[meet] page csp ref=MeEtCa worker-src blocked=blob source=https://chat.umi.store/talk/meet/bot/meet-bot.js:86 report-only');

  // A page that keeps reporting fills the log only so far.
  for (let i = 0; i < 4; i += 1) {
    await h.post('/api/meet/report', { pageKey, events: Array.from({ length: 50 }, () => ({ type: 'csp', directive: 'connect-src', blocked: 'wss://x.example', enforced: true })) });
  }
  assert.equal(h.logs.filter((l) => /^\[meet\] page (error|csp) /.test(l)).length, 20);
});
