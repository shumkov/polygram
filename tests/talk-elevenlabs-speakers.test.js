'use strict';

// ElevenLabs Agents & server-wide speaker label integration: /api/call/audio
// guards and rate limits, silence-end isolation, submitTask flush/settle and
// "Name: <task>" prefixing under the caller (with confirmedByVoice preserved
// and no-label fallback on diarizer errors), llm-shim dynamic speaker
// labelling, ask-who system note delivery, server-side name_speaker
// interception, quietTurn on name_speaker-only turns, and diarizer cleanup.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTalkServer } = require('../lib/talk/server');
const shim = require('../lib/talk/llm-shim');
const { createSpeakerTracker } = require('../lib/talk/speakers');
const { renderTranscript } = require('../lib/talk/finalize');

const STATIC_DIR = path.join(__dirname, '..', 'voice-call', 'web');
const CALL_ID = 'AbCdEfGhIjKlMnOpQrStUv';

function sseStream(chunks) {
  const text = chunks.map((c) => (typeof c === 'string' ? c : `data: ${JSON.stringify(c)}\n\n`)).join('') + 'data: [DONE]\n\n';
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function startServer(t, { engine = 'elevenlabs', diarizerFactory = null, llmFetch = null, daemonOverrides = {}, logs = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-el-spk-'));
  const secretFile = path.join(dir, 'llm.secret');
  const proxyFile = path.join(dir, 'proxy.json');
  fs.writeFileSync(secretFile, 's3cr3t-talk-llm-token-123456\n', { mode: 0o600 });
  fs.writeFileSync(proxyFile, JSON.stringify({ enabled: true, base_url: 'http://127.0.0.1:1', client_key: 'proxy-key-1234567890' }), { mode: 0o600 });
  let clock = 100_000;
  const submitted = [];
  const ended = [];
  const daemon = {
    validateCall: async () => ({
      callId: CALL_ID,
      chatLabel: 'UMI · instagram',
      callerName: 'Ivan',
      context: '',
      superseded: [],
      silenceEndS: 600,
      maxDurationS: 3600,
      place: { kind: 'topic', label: 'UMI · instagram', role: { name: 'instagram', about: 'IG' } },
      engine,
      ...(engine === 'openai' ? { openai: { voice: 'marin', idleTimeoutS: 60 } } : {}),
    }),
    submitTask: async (req) => { submitted.push(req); return { taskId: req.taskId }; },
    taskStatus: async () => ({ state: 'pending' }),
    endCall: async (req) => { ended.push(req); return { duplicate: false, jobSubmitted: true }; },
    ...daemonOverrides,
  };
  const openai = engine === 'openai' ? {
    connect: async () => ({ answer: 'v=0\r\n' }),
    end: async () => {},
    closeLeftovers: async () => {},
    drain: async () => {},
  } : null;
  const talk = createTalkServer({
    staticDir: STATIC_DIR,
    daemon,
    minter: { mint: async () => 'conv_tok' },
    openai,
    diarizerFactory,
    llm: {
      secretFile,
      cliproxyConfigFile: proxyFile,
      prompt: 'Talker prompt.',
      fetchImpl: llmFetch || (async () => sseStream([{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Ок.' }, finish_reason: 'stop' }] }])),
    },
    now: () => clock,
    logger: { log: (m) => logs?.push(m), error() {} },
  });
  await new Promise((resolve) => talk.server.listen(0, '127.0.0.1', resolve));
  const { port } = talk.server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await talk.shutdown(100);
    await new Promise((resolve) => talk.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const post = (p, body, headers = {}) => fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const start = async () => {
    const res = await post('/api/call/start', { initData: 'i', startToken: 't' });
    assert.equal(res.status, 200);
    return res.json();
  };
  return { talk, post, start, submitted, ended, setNow: (ms) => { clock = ms; }, now: () => clock };
}

describe('/api/call/audio endpoint', () => {
  test('accepts valid 16 kHz PCM chunks, feeds diarizer, never moves heardAt, and enforces guards + rate limit', async (t) => {
    const fed = [];
    let closed = 0;
    const h = await startServer(t, {
      diarizerFactory: () => ({
        feed: (pcm, meta) => fed.push({ bytes: pcm.length, ...meta }),
        commit: () => {},
        settle: async () => {},
        close: () => { closed += 1; },
      }),
    });
    await h.start();
    const call = h.talk.registry.peek(CALL_ID);
    const heardBefore = call.heardAt;

    h.setNow(h.now() + 5000);
    const pcm = Buffer.alloc(16_000, 7).toString('base64'); // 500 ms at 16 kHz (~21.3 KB JSON)
    const ok = await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm, talkerSpeaking: false });
    assert.equal(ok.status, 200);
    assert.equal(fed.length, 1);
    assert.equal(fed[0].bytes, 16_000);
    assert.equal(fed[0].rate, 16000);
    assert.equal(fed[0].talkerSpeaking, false);
    assert.equal(call.heardAt, heardBefore, '/api/call/audio must never move heardAt');

    // Bad rate, empty/odd/over-cap PCM, unknown call.
    assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 8000, pcm })).status, 400);
    assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm: '' })).status, 400);
    assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm: Buffer.alloc(3).toString('base64') })).status, 400);
    assert.equal((await h.post('/api/call/audio', { callId: 'OtherCallIdOtherCallId', rate: 16000, pcm })).status, 404);
    // Over 48 KB body cap -> 413.
    assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm: 'A'.repeat(50_000) })).status, 413);

    // Rate limit: 25 chunks / 5 s -> 26th in same window returns 429.
    const tiny = Buffer.alloc(320).toString('base64');
    for (let i = 0; i < 24; i += 1) {
      assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm: tiny })).status, 200);
    }
    assert.equal((await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm: tiny })).status, 429);

    // Ending the call closes the diarizer.
    await h.post('/api/call/end', { callId: CALL_ID });
    assert.equal(closed, 1);
  });

  test('rejects /api/call/audio for OpenAI GPT-Live calls', async (t) => {
    const h = await startServer(t, { engine: 'openai' });
    await h.start();
    const res = await h.post('/api/call/audio', { callId: CALL_ID, rate: 16000, pcm: Buffer.alloc(320).toString('base64') });
    assert.equal(res.status, 400);
  });
});

describe('submitTask speaker labels under caller and graceful no-label fallback', () => {
  test('companion request goes out under the caller with "Дина: " label and keeps confirmedByVoice; unnamed uses "Unknown speaker: "', async (t) => {
    let settleResolve;
    let committed = 0;
    let triggerUtterance = null;
    const h = await startServer(t, {
      diarizerFactory: ({ onUtterance }) => {
        triggerUtterance = onUtterance;
        return {
          feed: () => {},
          commit: () => { committed += 1; },
          settle: () => new Promise((resolve) => { settleResolve = resolve; }),
          close: () => {},
        };
      },
    });
    await h.start();
    triggerUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);

    // Unnamed companion speaks: task goes out under the caller with "Unknown speaker: " prefix and confirmedByVoice preserved.
    const pending1 = h.post('/api/task', {
      callId: CALL_ID,
      task: 'Отправь Насте прайс',
      confirmedByVoice: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(committed, 1);
    assert.equal(h.submitted.length, 0, 'submit waits for diarizer settle');
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Отправь Насте прайс', durationSec: 1.5 }]);
    settleResolve();
    const res1 = await pending1;
    assert.equal(res1.status, 200);
    assert.deepEqual(h.submitted[0], {
      callId: CALL_ID,
      taskId: 't1',
      task: 'Unknown speaker: Отправь Насте прайс',
      confirmedByVoice: true,
    });

    // Named companion (Дина) speaks: task goes out under the caller with "Дина: " prefix and confirmedByVoice preserved.
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.0 }]);
    const pending2 = h.post('/api/task', {
      callId: CALL_ID,
      task: 'Отправь Насте прайс',
      confirmedByVoice: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    settleResolve();
    const res2 = await pending2;
    assert.equal(res2.status, 200);
    assert.deepEqual(h.submitted[1], {
      callId: CALL_ID,
      taskId: 't2',
      task: 'Дина: Отправь Насте прайс',
      confirmedByVoice: true,
    });

    // Caller speaks again: unprefixed task, confirmedByVoice preserved.
    triggerUtterance([{ speakerId: 'speaker_0', text: 'Проверь остатки', durationSec: 1.0 }]);
    const pending3 = h.post('/api/task', {
      callId: CALL_ID,
      task: 'Проверь остатки',
      confirmedByVoice: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    settleResolve();
    const res3 = await pending3;
    assert.equal(res3.status, 200);
    assert.deepEqual(h.submitted[2], {
      callId: CALL_ID,
      taskId: 't3',
      task: 'Проверь остатки',
      confirmedByVoice: true,
    });
  });

  test('does not submit to daemon if call ended while awaiting diarizer settle', async (t) => {
    let settleResolve;
    const h = await startServer(t, {
      diarizerFactory: () => ({
        feed: () => {},
        commit: () => {},
        settle: () => new Promise((resolve) => { settleResolve = resolve; }),
        close: () => {},
      }),
    });
    await h.start();
    const pending = h.post('/api/task', { callId: CALL_ID, task: 'Check orders' });
    await new Promise((r) => setTimeout(r, 15));
    await h.post('/api/call/end', { callId: CALL_ID });
    settleResolve();
    const res = await pending;
    assert.equal(res.status, 404);
    assert.equal(h.submitted.length, 0);
  });

  test('diarizer failure, settle timeout, or rate-cap skip falls back to no label with call and confirmation unaffected', async (t) => {
    let triggerUtterance = null;
    let triggerError = null;
    let settleResult = { settled: true, timedOut: false };
    const h = await startServer(t, {
      diarizerFactory: ({ onUtterance, onError }) => {
        triggerUtterance = onUtterance;
        triggerError = onError;
        return {
          feed: () => {},
          commit: () => {},
          settle: async () => settleResult,
          close: () => {},
        };
      },
    });
    await h.start();
    triggerUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.2 }]);

    // 1. Settle times out -> no label prefix, call and confirmedByVoice unaffected.
    settleResult = { settled: false, timedOut: true };
    const r1 = await h.post('/api/task', {
      callId: CALL_ID,
      task: 'Caller request during slow diarize',
      confirmedByVoice: true,
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(h.submitted[0], {
      callId: CALL_ID,
      taskId: 't1',
      task: 'Caller request during slow diarize',
      confirmedByVoice: true,
    });

    // 2. Diarizer skips/errors (onError) -> no label prefix, call and confirmedByVoice unaffected.
    settleResult = { settled: true, timedOut: false };
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Ещё вопрос', durationSec: 1.2 }]);
    triggerError('OPENAI_DIARIZE_SKIPPED');
    const r2 = await h.post('/api/task', {
      callId: CALL_ID,
      task: 'Request during diarizer outage',
      confirmedByVoice: true,
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(h.submitted[1], {
      callId: CALL_ID,
      taskId: 't2',
      task: 'Request during diarizer outage',
      confirmedByVoice: true,
    });
  });
});

describe('ElevenLabs llm-shim speaker labelling, ask-who note, name_speaker interception and quietTurn', () => {
  test('labels multi-speaker turns dynamically, injects ask-who once, intercepts name_speaker, and silences post-speech name_speaker', async (t) => {
    const upstreamBodies = [];
    let onUtterance = null;
    let responseIndex = 0;
    const responses = [
      // Turn 1 (Ivan alone)
      sseStream([{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Привет, Иван!' }, finish_reason: 'stop' }] }]),
      // Turn 2 (Unknown speaker persistent -> ask-who note injected)
      sseStream([{ choices: [{ index: 0, delta: { role: 'assistant', content: 'О, а кто это?' }, finish_reason: 'stop' }] }]),
      // Turn 3 (Companion says "Это Дина" -> talker calls name_speaker)
      sseStream([
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'Привет, Дина!' } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_ns1', type: 'function', function: { name: 'name_speaker', arguments: '{"name":"Дина"}' } }] }, finish_reason: 'tool_calls' }] },
      ]),
      // Turn 4 (After naming, history turns show Дина:)
      sseStream([{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Проверяю.' }, finish_reason: 'stop' }] }]),
    ];
    let commits = 0;
    const h = await startServer(t, {
      diarizerFactory: (opts) => {
        onUtterance = opts.onUtterance;
        return {
          feed: () => {},
          commit: () => { commits += 1; },
          settle: async () => {},
          close: () => {},
        };
      },
      llmFetch: async (url, init) => {
        upstreamBodies.push(JSON.parse(init.body));
        return responses[responseIndex++];
      },
    });
    const started = await h.start();
    const call = h.talk.registry.peek(CALL_ID);
    const llmPost = (messages) => h.post('/llm/v1/chat/completions', {
      elevenlabs_extra_body: { callRef: started.callRef },
      messages,
      tools: [
        { type: 'function', function: { name: 'ask_agent', parameters: { type: 'object', properties: { task: { type: 'string' } } } } },
        { type: 'function', function: { name: 'name_speaker', parameters: { type: 'object', properties: { name: { type: 'string' } } } } },
      ],
    }, { authorization: 'Bearer s3cr3t-talk-llm-token-123456' });

    // Turn 1: single speaker -> NO speaker prefix clutter.
    onUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    assert.equal((await llmPost([{ role: 'user', content: 'Привет' }])).status, 200);
    assert.equal(upstreamBodies[0].messages.at(-1).content, 'Привет');
    assert.equal(commits, 1);

    // Turn 2: persistent unknown speaker (two utterances with real words, 5 s
    // of speech) -> prefixed & ask-who note in system prompt.
    onUtterance([{ speakerId: 'speaker_1', text: 'Слушай, у меня вопрос', durationSec: 2.5 }]);
    onUtterance([{ speakerId: 'speaker_1', text: 'Подскажи пожалуйста сколько вчера было продаж в магазине', durationSec: 2.5 }]);
    assert.equal((await llmPost([
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Привет, Иван!' },
      { role: 'user', content: 'Подскажи сколько было продаж' },
    ])).status, 200);
    assert.match(upstreamBodies[1].messages[0].content, /new unnamed voice/i);
    assert.equal(upstreamBodies[1].messages[1].content, 'Ivan: Привет');
    assert.equal(upstreamBodies[1].messages[3].content, 'Unknown speaker: Подскажи сколько было продаж');

    // Turn 3: companion introduces herself; talker replies and calls name_speaker("Дина").
    onUtterance([{ speakerId: 'speaker_1', text: 'Дина', durationSec: 0.8 }]);
    const res3 = await llmPost([
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Привет, Иван!' },
      { role: 'user', content: 'Подскажи сколько было продаж' },
      { role: 'assistant', content: 'О, а кто это?' },
      { role: 'user', content: 'Дина' },
    ]);
    assert.equal(res3.status, 200);
    await res3.text();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(call.speakers.taskSpeakerLabel(), 'Дина');

    // quietTurn must stay quiet after talker spoke + called name_speaker alone!
    const qt = shim.quietTurn({
      messages: [
        { role: 'user', content: 'Дина' },
        { role: 'assistant', content: 'Привет, Дина!', tool_calls: [{ id: 'call_ns1', function: { name: 'name_speaker', arguments: '{"name":"Дина"}' } }] },
        { role: 'tool', tool_call_id: 'call_ns1', content: 'Noted.' },
      ],
      tools: [],
      call,
      model: 'claude-haiku-5-5',
    });
    assert.equal(qt?.kind, 'quiet');

    // Turn 4: history turns now retroactively show Дина:, and ask-who note is gone!
    assert.equal((await llmPost([
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Привет, Иван!' },
      { role: 'user', content: 'Подскажи сколько было продаж' },
      { role: 'assistant', content: 'О, а кто это?' },
      { role: 'user', content: 'Дина' },
      { role: 'assistant', content: 'Привет, Дина!' },
      { role: 'user', content: 'Проверь остатки' },
    ])).status, 200);
    assert.doesNotMatch(upstreamBodies[3].messages[0].content, /new unnamed voice/i);
    assert.equal(upstreamBodies[3].messages[3].content, 'Дина: Подскажи сколько было продаж');
    assert.equal(upstreamBodies[3].messages[5].content, 'Дина: Дина');
    assert.match(renderTranscript(call), /Ivan: Привет\nShumabit: Привет, Иван!\nДина: Подскажи сколько было продаж/);
  });

  test('resultNote names the task speaker when present', () => {
    const note = shim.resultNote('t1', { task: 'Check orders', state: 'done', result: 'Five orders.', speakerName: 'Дина' }, 'Ivan');
    assert.match(note, /Дина/);
    assert.doesNotMatch(note, /Ivan/);
  });

  test('historical unbound caller turns are not retroactively overwritten when a companion speaks later', () => {
    const tracker = createSpeakerTracker({ callerName: 'Ivan' });
    const call = {
      callerName: 'Ivan',
      chatLabel: 'DM',
      tasks: new Map(),
      speakers: tracker,
      turnSpeakers: new Map(),
    };
    tracker.observeUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    tracker.observeUtterance([{ speakerId: 'speaker_1', text: 'Это Дина, проверь заказы', durationSec: 2.0 }]);
    call.turnSpeakers.set(1, 'speaker_1');
    const { payload } = shim.buildUpstreamRequest({
      body: {
        messages: [
          { role: 'user', content: 'Первая реплика до диаризации' },
          { role: 'assistant', content: 'Привет!' },
          { role: 'user', content: 'Это Дина, проверь заказы' },
        ],
      },
      call,
      prompt: 'Talker.',
      model: 'claude-haiku-5-5',
    });
    assert.equal(payload.messages[1].content, 'Ivan: Первая реплика до диаризации');
    assert.equal(payload.messages[3].content, 'Дина: Это Дина, проверь заказы');
    assert.equal(call.turnSpeakers.get(0), undefined, 'unbound historical turn must not be bound to speaker_1');
  });

  test('corrects ElevenLabs turnSpeakers when delayed diarization labels land after /llm arrived', async (t) => {
    const upstreamBodies = [];
    let onUtterance = null;
    let busy = false;
    const h = await startServer(t, {
      diarizerFactory: (opts) => {
        onUtterance = opts.onUtterance;
        return {
          feed: () => {},
          commit: () => { busy = true; },
          isBusy: () => busy,
          settle: async () => ({ settled: true, timedOut: false }),
          close: () => {},
        };
      },
      llmFetch: async (url, init) => {
        upstreamBodies.push(JSON.parse(init.body));
        return sseStream([{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Ок.' }, finish_reason: 'stop' }] }]);
      },
    });
    const started = await h.start();
    const call = h.talk.registry.peek(CALL_ID);
    const llmPost = (messages) => h.post('/llm/v1/chat/completions', {
      elevenlabs_extra_body: { callRef: started.callRef },
      messages,
      tools: [],
    }, { authorization: 'Bearer s3cr3t-talk-llm-token-123456' });

    await llmPost([{ role: 'user', content: 'Привет' }]);
    busy = false;
    onUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    assert.equal(call.turnSpeakers.get(0), 'speaker_0');

    await llmPost([
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Ок.' },
      { role: 'user', content: 'Это Дина, сколько заказов?' },
    ]);
    busy = false;
    onUtterance([{ speakerId: 'speaker_1', text: 'Это Дина, сколько заказов?', durationSec: 2.0 }]);
    assert.equal(call.turnSpeakers.get(1), 'speaker_1', 'delayed diarization must backfill the real speaker for turn 1');

    await llmPost([
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Ок.' },
      { role: 'user', content: 'Это Дина, сколько заказов?' },
      { role: 'assistant', content: 'Ок.' },
      { role: 'user', content: 'Спасибо' },
    ]);
    assert.equal(upstreamBodies[2].messages[1].content, 'Ivan: Привет');
    assert.equal(upstreamBodies[2].messages[3].content, 'Дина: Это Дина, сколько заказов?');
    assert.match(renderTranscript(call), /Ivan: Привет\nShumabit: Ок\.\nДина: Это Дина, сколько заказов\?/);
  });
});

// Prod incident, /talk 2026-12-03: the GPT-Live talker spoke as another
// person in the room. Both talkers carry the same identity rule.
describe('ElevenLabs talker instructions: one voice, Shumabit only', () => {
  test('never speak as, for or in the voice of anyone else; no name label on its own replies', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'voice-call', 'agent.json'), 'utf8'));
    const prompt = agent.conversation_config.agent.prompt.prompt;
    assert.match(prompt, /one voice: your own/);
    assert.match(prompt, /Never speak as, for or in the voice of anyone else/);
    assert.match(prompt, /never use another person's first person/i);
    assert.match(prompt, /Other voices you hear are real people you are listening to/);
    assert.match(prompt, /Never start a reply with a name or a "Name:" label/);
  });
});

// A false «О, а кто это?» on 0.73.1 left only "speaker prompt sent" lines;
// the call's end now logs the ask-who counts (no names, no words).
describe('ask-who counts at the end of a call', () => {
  test('logs prompts sent and stale, utterances ignored as echo, and voices that never persisted', async (t) => {
    const logs = [];
    let onUtterance = null;
    const h = await startServer(t, {
      logs,
      diarizerFactory: (opts) => {
        onUtterance = opts.onUtterance;
        return { feed: () => {}, commit: () => {}, settle: async () => {}, close: () => {} };
      },
    });
    await h.start();
    onUtterance([{ speakerId: 'speaker_0', text: 'Привет, слушай', durationSec: 1.5 }], { echo: false, endAt: h.now() });
    // The bot's own voice back through the microphone: a "new" voice, twice.
    onUtterance([{ speakerId: 'speaker_1', text: 'Нашёл пять заказов за сегодня', durationSec: 3.0 }], { echo: true, endAt: h.now() });
    onUtterance([{ speakerId: 'speaker_1', text: 'Подробности уже в чате', durationSec: 3.0 }], { echo: true, endAt: h.now() });
    // Someone else says one short thing.
    onUtterance([{ speakerId: 'speaker_2', text: 'Ага, понятно', durationSec: 1.0 }], { echo: false, endAt: h.now() });
    await h.post('/api/call/end', { callId: CALL_ID });
    const line = logs.find((m) => m.startsWith('[talk] speakers '));
    assert.ok(line, logs.join('\n'));
    assert.match(line, /voices=3 prompts_sent=0 prompts_stale=0 echo_suppressed=2 persistence_suppressed=1$/);
    assert.doesNotMatch(line, /Ivan|заказ|Ага/);
  });
});
