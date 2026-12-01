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
});
