'use strict';

// ElevenLabs Agents & server-wide speaker integration: /api/call/audio guards
// and rate limits, silence-end isolation, submitTask flush/settle/live-check
// and unknown-speaker confirmation stripping, llm-shim dynamic speaker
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

async function startServer(t, { engine = 'elevenlabs', diarizerFactory = null, llmFetch = null, daemonOverrides = {} } = {}) {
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
      knownSpeakers: ['Ivan', 'Dina'],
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
    logger: { log() {}, error() {} },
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
    const started = await h.start();
    // knownSpeakers must NEVER be exposed to the page!
    assert.equal(started.knownSpeakers, undefined);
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

describe('submitTask flush/settle, unknown-speaker confirmation stripping, and page speaker spoofing', () => {
  test('ignores page-supplied speaker, flushes diarizer before submitting, and forces confirmedByVoice false for unknown speaker', async (t) => {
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

    // Page attempts to spoof speaker and send confirmedByVoice: true while an unknown voice just spoke!
    const pending = h.post('/api/task', {
      callId: CALL_ID,
      task: 'Отправь Насте прайс',
      confirmedByVoice: true,
      speaker: { kind: 'caller' },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(committed, 1);
    assert.equal(h.submitted.length, 0, 'submit waits for diarizer settle');
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Отправь Насте прайс', durationSec: 1.5 }]);
    settleResolve();
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(h.submitted.length, 1);
    assert.deepEqual(h.submitted[0].speaker, { kind: 'unknown' });
    assert.equal(h.submitted[0].confirmedByVoice, undefined, 'unknown speaker cannot confirm outward/paid steps');

    // Named companion also gets confirmedByVoice stripped by talk server.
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
    assert.equal(h.submitted.length, 2);
    assert.deepEqual(h.submitted[1].speaker, { kind: 'named', name: 'Дина' });
    assert.equal(h.submitted[1].confirmedByVoice, undefined, 'named companion cannot confirm outward/paid steps by voice');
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

  test('falls back to caller default (clears stale companion) when settle times out or diarizer skips due to rate cap', async (t) => {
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
    // Caller speaks, then companion Dina speaks (making Dina the active speaker).
    triggerUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Это Дина', durationSec: 1.2 }]);

    // 1. Settle times out -> falls back to caller identity WITHOUT confirmedByVoice.
    settleResult = { settled: false, timedOut: true };
    const r1 = await h.post('/api/task', {
      callId: CALL_ID,
      task: 'Caller request during slow diarize',
      confirmedByVoice: true,
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(h.submitted[0].speaker, { kind: 'caller', degraded: true }, 'settle timeout must fall back to degraded caller');
    assert.equal(h.submitted[0].confirmedByVoice, undefined, 'settle timeout fallback must strip confirmedByVoice');

    // 2. Dina speaks again, then diarizer skips due to rate cap (onError) -> caller identity WITHOUT confirmedByVoice.
    settleResult = { settled: true, timedOut: false };
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Ещё вопрос', durationSec: 1.2 }]);
    triggerError('OPENAI_DIARIZE_SKIPPED');
    const r2 = await h.post('/api/task', {
      callId: CALL_ID,
      task: 'Caller request during rate cap',
      confirmedByVoice: true,
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(h.submitted[1].speaker, { kind: 'caller', degraded: true }, 'rate-cap skip must fall back to degraded caller');
    assert.equal(h.submitted[1].confirmedByVoice, undefined, 'rate-cap skip fallback must strip confirmedByVoice');
  });

  test('second voice claiming caller name gets { kind: caller, claimed: true } and stripped confirmedByVoice', async (t) => {
    let triggerUtterance = null;
    const h = await startServer(t, {
      diarizerFactory: ({ onUtterance }) => {
        triggerUtterance = onUtterance;
        return {
          feed: () => {},
          commit: () => {},
          settle: async () => ({ settled: true, timedOut: false }),
          close: () => {},
        };
      },
    });
    await h.start();
    triggerUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    // Second voice introduces themselves using the caller's name ("Привет, я Иван.").
    triggerUtterance([{ speakerId: 'speaker_1', text: 'Привет, я Иван.', durationSec: 1.5 }]);
    const r1 = await h.post('/api/task', {
      callId: CALL_ID,
      task: 'Transfer funds now',
      confirmedByVoice: true,
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(h.submitted[0].speaker, { kind: 'caller', claimed: true });
    assert.equal(h.submitted[0].confirmedByVoice, undefined, 'claimed caller must never get confirmedByVoice');

    // First voice (real caller) still keeps full caller confirmation.
    triggerUtterance([{ speakerId: 'speaker_0', text: 'Да, отправляй', durationSec: 1.0 }]);
    const r2 = await h.post('/api/task', {
      callId: CALL_ID,
      task: 'Send invoice',
      confirmedByVoice: true,
    });
    assert.equal(r2.status, 200);
    assert.equal(h.submitted[1].speaker, undefined);
    assert.equal(h.submitted[1].confirmedByVoice, true);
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

    // Turn 2: persistent unknown speaker -> prefixed & ask-who note in system prompt.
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
    // Wait a tick for async settle+nameSpeaker to finish.
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(call.speakers.taskSpeaker(), { kind: 'named', name: 'Дина' });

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
    // Transcript renders per-speaker labels too.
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
    // Turn 0 arrived before diarization produced any segment -> turnSpeakers has no entry for 0.
    // Later, caller speaks (speaker_0) and companion speaks (speaker_1).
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

    // Turn 0: caller speaks; /llm fires BEFORE diarizer finishes -> later labels land as speaker_0.
    await llmPost([{ role: 'user', content: 'Привет' }]);
    busy = false;
    onUtterance([{ speakerId: 'speaker_0', text: 'Привет', durationSec: 1.0 }]);
    assert.equal(call.turnSpeakers.get(0), 'speaker_0');

    // Turn 1: companion speaks; /llm fires BEFORE diarizer finishes (~2.5 s lag).
    // Turn 1 must NOT be permanently stamped with stale speaker_0; once speaker_1 lands, turn 1 is corrected!
    await llmPost([
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Ок.' },
      { role: 'user', content: 'Это Дина, сколько заказов?' },
    ]);
    busy = false;
    onUtterance([{ speakerId: 'speaker_1', text: 'Это Дина, сколько заказов?', durationSec: 2.0 }]);
    assert.equal(call.turnSpeakers.get(1), 'speaker_1', 'delayed diarization must backfill the real speaker for turn 1');

    // Turn 2: subsequent LLM history and transcript show Дина on turn 1, not stale Ivan.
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
