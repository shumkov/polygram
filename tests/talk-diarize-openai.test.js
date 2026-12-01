'use strict';

// OpenAI gpt-4o-transcribe-diarize adapter: VAD utterance buffering, echo
// gating, dynamic reference slicing & enrollment (up to 4 speakers), short
// first-speaker prefix deduplication, provisional unknown ID, settle() fast
// path, per-call caps, circuit breaker, and RAM wipe on close().

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createOpenAIDiarizer, encodeWav, pcmRms } = require('../lib/talk/diarize-openai');

function voicedPcm(durationMs, rate = 16000, amplitude = 4000) {
  const samples = Math.floor((rate * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i * 0.15) * amplitude), i * 2);
  }
  return buf;
}

function silentPcm(durationMs, rate = 16000) {
  return Buffer.alloc(Math.floor((rate * durationMs) / 1000) * 2);
}

describe('WAV and RMS helpers', () => {
  test('encodeWav writes a valid 44-byte RIFF PCM16 mono header', () => {
    const pcm = voicedPcm(100, 24000);
    const wav = encodeWav(pcm, 24000);
    assert.equal(wav.length, 44 + pcm.length);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt32LE(24), 24000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.ok(pcmRms(pcm) > 2000);
    assert.equal(pcmRms(silentPcm(100, 24000)), 0);
  });
});

describe('createOpenAIDiarizer', () => {
  test('enrolls speaker_0 from clean >=2s utterance, detects new speaker_1, and sends known_speaker_names[]/references[]', async () => {
    let clock = 10_000;
    const requests = [];
    const utterances = [];
    const responses = [
      { segments: [{ speaker: 'A', text: 'Привет, проверь заказы', start: 0.0, end: 2.4 }] },
      { segments: [{ speaker: 'A', text: 'А сколько было продаж?', start: 0.0, end: 2.3 }] },
      { segments: [{ speaker: 'speaker_0', text: 'И остатки тоже', start: 0.0, end: 1.5 }] },
      { segments: [{ speaker: 'speaker_1', text: 'Да, спасибо', start: 0.0, end: 1.2 }] },
    ];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs) => utterances.push(segs),
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.authorization, 'Bearer sk-test-key-12345678901234567890');
        const names = init.body.getAll('known_speaker_names[]');
        const refs = init.body.getAll('known_speaker_references[]');
        requests.push({ model: init.body.get('model'), format: init.body.get('response_format'), chunking: init.body.get('chunking_strategy'), names, refs });
        return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    // Fast path: settle() returns immediately when nothing buffered/in-flight.
    await diarizer.settle(3000);
    assert.equal(requests.length, 0);

    // Utterance 1: Ivan speaks 2.4 s, then 700 ms silence closes utterance.
    diarizer.feed(voicedPcm(2400, 24000), { rate: 24000, at: clock });
    clock += 2400;
    diarizer.feed(silentPcm(700, 24000), { rate: 24000, at: clock });
    await diarizer.settle(3000);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, 'gpt-4o-transcribe-diarize');
    assert.equal(requests[0].format, 'diarized_json');
    assert.equal(requests[0].chunking, 'auto');
    assert.deepEqual(requests[0].names, []);
    assert.equal(utterances[0][0].speakerId, 'speaker_0');

    // Utterance 2: Dina speaks 2.3 s -> request includes speaker_0 ref, API returns "A" -> mapped to speaker_1 and enrolled!
    clock += 1000;
    diarizer.feed(voicedPcm(2300, 24000), { rate: 24000, at: clock });
    clock += 2300;
    diarizer.feed(silentPcm(700, 24000), { rate: 24000, at: clock });
    await diarizer.settle(3000);
    assert.deepEqual(requests[1].names, ['speaker_0']);
    assert.equal(requests[1].refs.length, 1);
    assert.match(requests[1].refs[0], /^data:audio\/wav;base64,/);
    assert.equal(utterances[1][0].speakerId, 'speaker_1');

    // Utterance 3 & 4: both speaker_0 and speaker_1 references are sent.
    clock += 1000;
    diarizer.feed(voicedPcm(1500, 24000), { rate: 24000, at: clock });
    diarizer.commit();
    await diarizer.settle(3000);
    assert.deepEqual(requests[2].names, ['speaker_0', 'speaker_1']);
    assert.equal(utterances[2][0].speakerId, 'speaker_0');

    clock += 1000;
    diarizer.feed(voicedPcm(1200, 24000), { rate: 24000, at: clock });
    diarizer.commit();
    await diarizer.settle(3000);
    assert.equal(utterances[3][0].speakerId, 'speaker_1');

    diarizer.close();
  });

  test('short first utterance (<2s) prepends prefix without double-emitting prefix segments', async () => {
    let clock = 1000;
    const utterances = [];
    const responses = [
      // First short utterance (1.0 s) — too short to enroll yet.
      { segments: [{ speaker: 'A', text: 'Привет', start: 0.0, end: 1.0 }] },
      // Second utterance has 1.0 s prefix + 0.3 s silence + 1.5 s new speech.
      {
        segments: [
          { speaker: 'A', text: 'Привет', start: 0.0, end: 1.0 },
          { speaker: 'A', text: 'Как дела сегодня', start: 1.3, end: 2.8 },
        ],
      },
    ];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs) => utterances.push(segs),
      fetchImpl: async () => new Response(JSON.stringify(responses.shift()), { status: 200 }),
    });

    diarizer.feed(voicedPcm(1000, 16000), { rate: 16000, at: clock });
    clock += 1000;
    diarizer.feed(silentPcm(700, 16000), { rate: 16000, at: clock });
    await diarizer.settle(3000);
    assert.equal(utterances.length, 1);
    assert.equal(utterances[0][0].speakerId, 'speaker_0');

    clock += 1000;
    diarizer.feed(voicedPcm(1500, 16000), { rate: 16000, at: clock });
    clock += 1500;
    diarizer.feed(silentPcm(700, 16000), { rate: 16000, at: clock });
    await diarizer.settle(3000);
    assert.equal(utterances.length, 2);
    // Prefix segment ("Привет") must NOT be emitted a second time!
    assert.equal(utterances[1].length, 1);
    assert.equal(utterances[1][0].text, 'Как дела сегодня');
    assert.equal(utterances[1][0].speakerId, 'speaker_0');
    diarizer.close();
  });

  test('provisional unknown ID reuses speaker_1 across short utterances until enrolled (no ID multiplication)', async () => {
    let clock = 1000;
    const utterances = [];
    const responses = [
      { segments: [{ speaker: 'A', text: 'Первый спикер долго говорит тут', start: 0.0, end: 2.5 }] },
      { segments: [{ speaker: 'A', text: 'Коротко раз', start: 0.0, end: 1.1 }] },
      { segments: [{ speaker: 'A', text: 'Коротко два', start: 0.0, end: 1.1 }] },
    ];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs) => utterances.push(segs),
      fetchImpl: async () => new Response(JSON.stringify(responses.shift()), { status: 200 }),
    });
    for (const ms of [2500, 1100, 1100]) {
      diarizer.feed(voicedPcm(ms, 16000), { rate: 16000, at: clock });
      clock += ms;
      diarizer.feed(silentPcm(700, 16000), { rate: 16000, at: clock });
      await diarizer.settle(3000);
      clock += 1000;
    }
    assert.equal(utterances[0][0].speakerId, 'speaker_0');
    assert.equal(utterances[1][0].speakerId, 'speaker_1');
    assert.equal(utterances[2][0].speakerId, 'speaker_1');
    diarizer.close();
  });

  test('echo gating flushes open utterance on talkerSpeaking start and ignores talker audio', async () => {
    let clock = 1000;
    let calls = 0;
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ segments: [{ speaker: 'A', text: 'Привет', start: 0, end: 0.9 }] }), { status: 200 });
      },
    });
    diarizer.feed(voicedPcm(900, 16000), { rate: 16000, talkerSpeaking: false, at: clock });
    clock += 900;
    // Talker starts speaking -> flushes the 900 ms user utterance, and ignores echo frames!
    diarizer.feed(voicedPcm(2000, 16000), { rate: 16000, talkerSpeaking: true, at: clock });
    await diarizer.settle(3000);
    assert.equal(calls, 1);
    clock += 2500;
    diarizer.feed(silentPcm(700, 16000), { rate: 16000, talkerSpeaking: false, at: clock });
    await diarizer.settle(3000);
    assert.equal(calls, 1, 'echo audio during talkerSpeaking must never trigger diarization');
    diarizer.close();
  });

  test('HTTP 429 triggers 60s circuit breaker and calls onError once', async () => {
    let clock = 1000;
    let calls = 0;
    const errors = [];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onError: (code) => errors.push(code),
      logger: { log() {}, error() {} },
      fetchImpl: async () => {
        calls += 1;
        return new Response('{}', { status: 429 });
      },
    });
    diarizer.feed(voicedPcm(1000, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    await diarizer.settle(3000);
    assert.equal(calls, 1);
    assert.deepEqual(errors, ['OPENAI_DIARIZE_HTTP_429']);
    // During 60 s cooldown, further audio does NOT hit the API.
    clock += 5000;
    diarizer.feed(voicedPcm(1000, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    await diarizer.settle(3000);
    assert.equal(calls, 1);
    // After 60 s cooldown, requests resume.
    clock += 61_000;
    diarizer.feed(voicedPcm(1000, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    await diarizer.settle(3000);
    assert.equal(calls, 2);
    diarizer.close();
  });

  test('does not orphan speaker_0 when speaker_1 enrolls before speaker_0 reaches 2s', async () => {
    let clock = 1000;
    const utterances = [];
    const reqs = [];
    const responses = [
      // Turn 1: caller says a short 0.9 s greeting -> speaker_0 un-enrolled in shortCallerChunks.
      { segments: [{ speaker: 'A', text: 'Привет', start: 0.0, end: 0.9 }] },
      // Turn 2: companion speaks 2.5 s -> speaker_1 enrolls first!
      { segments: [
        { speaker: 'A', text: 'Привет', start: 0.0, end: 0.9 },
        { speaker: 'B', text: 'Привет, я хочу проверить заказы за вчера', start: 1.2, end: 3.7 },
      ] },
      // Turn 3: caller speaks 1.5 s -> shortCallerChunks MUST still prepend so caller maps back to speaker_0!
      { segments: [
        { speaker: 'A', text: 'Привет', start: 0.0, end: 0.9 },
        { speaker: 'A', text: 'Да, давай посмотрим', start: 1.2, end: 2.7 },
      ] },
    ];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs) => utterances.push(segs),
      fetchImpl: async (url, init) => {
        reqs.push(init.body.getAll('known_speaker_names[]'));
        return new Response(JSON.stringify(responses.shift()), { status: 200 });
      },
    });
    for (const ms of [900, 2500, 1500]) {
      diarizer.feed(voicedPcm(ms, 16000), { rate: 16000, at: clock });
      clock += ms;
      diarizer.feed(silentPcm(700, 16000), { rate: 16000, at: clock });
      await diarizer.settle(3000);
      clock += 1000;
    }
    assert.deepEqual(utterances.map((u) => u[0].speakerId), ['speaker_0', 'speaker_1', 'speaker_0']);
    // After turn 3 (0.9 + 1.5 = 2.4 s), speaker_0 is now enrolled alongside speaker_1.
    diarizer.feed(voicedPcm(1000, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    // Push one more response for turn 4.
    responses.push({ segments: [{ speaker: 'speaker_0', text: 'Ок', start: 0, end: 1.0 }] });
    await diarizer.settle(3000);
    assert.deepEqual(reqs[3].sort(), ['speaker_0', 'speaker_1']);
    diarizer.close();
  });

  test('maps merged prefix+continuation segment back to speaker_0 without duplicating prefix audio', async () => {
    let clock = 1000;
    const utterances = [];
    const wavSizes = [];
    const responses = [
      // Short caller utterance (0.9 s) -> prefixSec will be 1.2 s on turn 2.
      { segments: [{ speaker: 'A', text: 'Привет', start: 0.0, end: 0.9 }] },
      // Model merges prefix [0..0.9] + 0.3s gap + continuation [1.2..2.5] into one segment [0.0..2.5].
      { segments: [{ speaker: 'A', text: 'Привет, как дела сегодня?', start: 0.0, end: 2.5 }] },
      { segments: [{ speaker: 'speaker_0', text: 'Отлично', start: 0.0, end: 0.8 }] },
    ];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs) => utterances.push(segs),
      fetchImpl: async (url, init) => {
        const refs = init.body.getAll('known_speaker_references[]');
        wavSizes.push(refs.map((r) => Buffer.from(r.split(',')[1], 'base64').length));
        return new Response(JSON.stringify(responses.shift()), { status: 200 });
      },
    });
    for (const ms of [900, 1300, 800]) {
      diarizer.feed(voicedPcm(ms, 16000), { rate: 16000, at: clock });
      clock += ms;
      diarizer.feed(silentPcm(700, 16000), { rate: 16000, at: clock });
      await diarizer.settle(3000);
      clock += 1000;
    }
    assert.equal(utterances[1][0].speakerId, 'speaker_0', 'merged prefix segment stays speaker_0');
    // Enrolled clip should be 0.9s + 1.3s = 2.2s (~70,444 bytes), NOT 0.9s + 2.5s = 3.4s (~108,844 bytes).
    assert.equal(wavSizes[2].length, 1);
    assert.ok(wavSizes[2][0] < 80_000, `expected clamped slice without prefix duplication, got ${wavSizes[2][0]} bytes`);
    diarizer.close();
  });

  test('short 300 ms confirmation stashed across silence/echo flush is still diarized on commit()', async () => {
    let clock = 1000;
    const utterances = [];
    let calls = 0;
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onUtterance: (segs) => utterances.push(segs),
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ segments: [{ speaker: 'A', text: 'Да', start: 0, end: 0.3 }] }), { status: 200 });
      },
    });
    // Short 300 ms "Да" followed by talkerSpeaking: true (echo flush before ask_agent commit).
    diarizer.feed(voicedPcm(300, 24000), { rate: 24000, talkerSpeaking: false, at: clock });
    clock += 300;
    diarizer.feed(voicedPcm(200, 24000), { rate: 24000, talkerSpeaking: true, at: clock });
    await diarizer.settle(3000);
    assert.equal(calls, 0, 'automatic flush ignores <450 ms clip');
    // Now ask_agent calls commit() + settle() within 5 s -> stashed 300 ms confirmation MUST be diarized!
    clock += 800;
    diarizer.commit();
    await diarizer.settle(3000);
    assert.equal(calls, 1);
    assert.equal(utterances[0][0].text, 'Да');
    diarizer.close();
  });

  test('aborting or timing out during a stalled response body unblocks diarizer and enforces byte cap', async () => {
    let clock = 1000;
    const errors = [];
    let readAbortFired = false;
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onError: (code) => errors.push(code),
      logger: { log() {}, error() {} },
      fetchImpl: async (url, init) => {
        if (errors.length === 0) {
          // Response headers arrive immediately, then body stalls until aborted by timeout/close.
          const stream = new ReadableStream({
            start(controller) {
              init.signal.addEventListener('abort', () => {
                readAbortFired = true;
                controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              });
            },
          });
          return new Response(stream, { status: 200 });
        }
        // Second call returns >64 KB streaming body -> must be cancelled and rejected.
        const big = new Uint8Array(70 * 1024).fill(65);
        return new Response(big, { status: 200 });
      },
    });
    diarizer.feed(voicedPcm(800, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    // Wait briefly for headers to resolve, then close() must still abort the body read!
    await new Promise((r) => setTimeout(r, 20));
    diarizer.close();
    await diarizer.settle(200);
    assert.equal(readAbortFired, true, 'close() must abort stalled body read');

    // Separate diarizer: test >64 KB response rejection & 3 consecutive failures cooldown.
    let calls = 0;
    const errs2 = [];
    const d2 = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onError: (code) => errs2.push(code),
      logger: { log() {}, error() {} },
      fetchImpl: async () => {
        calls += 1;
        return new Response(new Uint8Array(70 * 1024).fill(65), { status: 200 });
      },
    });
    for (let i = 0; i < 4; i += 1) {
      d2.feed(voicedPcm(800, 16000), { rate: 16000, at: clock });
      d2.commit();
      await d2.settle(3000);
      clock += 1000;
    }
    assert.equal(calls, 3, '3 consecutive failures enter 60 s cooldown');
    assert.deepEqual(errs2, ['OPENAI_DIARIZE_BAD_RESPONSE', 'OPENAI_DIARIZE_BAD_RESPONSE', 'OPENAI_DIARIZE_BAD_RESPONSE', 'OPENAI_DIARIZE_SKIPPED']);
    d2.close();
  });

  test('serializes requests (1 in-flight + 1 queued latest), reports isBusy, and caps references at MAX_ENROLLED = 2', async () => {
    let clock = 1000;
    const waiters = [];
    const seenKnownCounts = [];
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      fetchImpl: async (url, init) => {
        seenKnownCounts.push(init.body.getAll('known_speaker_names[]').length);
        return new Promise((resolve) => {
          waiters.push((segs) => resolve(new Response(JSON.stringify({ segments: segs }), { status: 200 })));
        });
      },
    });
    assert.equal(diarizer.isBusy(), false);
    // Queue 3 utterances while #1 is in flight -> #2 is dropped, #3 runs after #1!
    for (let i = 0; i < 3; i += 1) {
      diarizer.feed(voicedPcm(7000, 16000), { rate: 16000, at: clock });
      diarizer.commit();
      clock += 8000;
    }
    assert.equal(diarizer.isBusy(), true);
    assert.equal(waiters.length, 1);
    // Multi-speaker response: speaker A [0..2.2] and speaker B [2.2..4.5] -> both slice & enroll cleanly.
    waiters.shift()([
      { speaker: 'A', text: 'Первая реплика', start: 0.0, end: 2.2 },
      { speaker: 'B', text: 'Вторая реплика', start: 2.2, end: 4.5 },
    ]);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(waiters.length, 1, 'only latest queued utterance runs next');
    waiters.shift()([
      { speaker: 'C', text: 'Третий', start: 0.0, end: 2.2 },
      { speaker: 'D', text: 'Четвёртый', start: 2.2, end: 4.5 },
    ]);
    await diarizer.settle(3000);
    assert.equal(diarizer.isBusy(), false);
    // Feed one more utterance: enrolled count must cap at 2 to bound per-request reference billing.
    diarizer.feed(voicedPcm(800, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seenKnownCounts.at(-1), 2, 'MAX_ENROLLED caps known_speaker_names[] at 2');
    waiters.shift()([{ speaker: 'speaker_0', text: 'Финал', start: 0, end: 0.8 }]);
    await diarizer.settle(3000);
    diarizer.close();
  });

  test('settle reports timedOut on slow requests and skipped requests (cooldown/rate cap) invoke onError', async () => {
    let clock = 100_000;
    const errors = [];
    let release;
    const diarizer = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onError: (code) => errors.push(code),
      logger: { log() {}, error() {} },
      fetchImpl: () => new Promise((resolve) => {
        release = () => resolve(new Response(JSON.stringify({ segments: [{ speaker: 'A', text: 'Ок', start: 0, end: 0.8 }] }), { status: 200 }));
      }),
    });
    // Idle settle returns { settled: true, timedOut: false }.
    assert.deepEqual(await diarizer.settle(50), { settled: true, timedOut: false });

    // Slow request -> settle(20) reports timedOut: true!
    diarizer.feed(voicedPcm(800, 16000), { rate: 16000, at: clock });
    diarizer.commit();
    const slow = await diarizer.settle(20);
    assert.deepEqual(slow, { settled: false, timedOut: true });
    release();
    assert.deepEqual(await diarizer.settle(500), { settled: true, timedOut: false });
    diarizer.close();

    // Per-minute rate cap (20/min): the 21st request is skipped and MUST fire onError('OPENAI_DIARIZE_SKIPPED').
    const capErrors = [];
    const d2 = createOpenAIDiarizer({
      getKey: () => 'sk-test-key-12345678901234567890',
      now: () => clock,
      onError: (code) => capErrors.push(code),
      logger: { log() {}, error() {} },
      fetchImpl: async () => new Response(JSON.stringify({ segments: [{ speaker: 'A', text: 'Ок', start: 0, end: 0.8 }] }), { status: 200 }),
    });
    for (let i = 0; i < 21; i += 1) {
      d2.feed(voicedPcm(800, 16000), { rate: 16000, at: clock });
      d2.commit();
      await d2.settle(500);
      clock += 1000;
    }
    assert.deepEqual(capErrors, ['OPENAI_DIARIZE_SKIPPED']);
    d2.close();
  });
});
