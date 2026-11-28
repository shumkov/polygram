'use strict';

/**
 * The ElevenLabs provider, through the real synthesize() boundary with fetch
 * and ffmpeg stubbed: no network call is made. What must hold:
 *   - the request is the documented one (voice in the path, MP3 format in the
 *     query, text and model in the JSON body) and carries no language_code,
 *     because replies mix Russian and English and the model detects it;
 *   - the key travels only in the xi-api-key header, never in the URL, and
 *     redirects are refused;
 *   - error responses map to the closed codes from the provider's error code
 *     alone, never its message;
 *   - the MP3 goes through ffmpeg as forced MP3 input to OGG/Opus.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { synthesize, resolveTtsProvider } = require('../lib/telegram/tts');
const elevenlabs = require('../lib/telegram/tts-elevenlabs');

const KEY = 'sk_elevenlabs_test_0123456789abcdef';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tts-11-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function keyFile(t) {
  const file = path.join(tmpDir(t), 'elevenlabs.key');
  fs.writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
  return file;
}

// A valid OGG/Opus stream of `sec` seconds, written where ffmpeg would.
function oggPage(granule, payload, headerType = 0) {
  const segments = [];
  let left = payload.length;
  while (left >= 255) { segments.push(255); left -= 255; }
  segments.push(left);
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'latin1');
  header[5] = headerType;
  header.writeBigInt64LE(BigInt(granule), 6);
  header[26] = segments.length;
  return Buffer.concat([header, Buffer.from(segments), payload]);
}
function fakeOgg(sec) {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1; head[9] = 1;
  head.writeUInt16LE(312, 10);
  return Buffer.concat([oggPage(0, head, 2), oggPage(312 + sec * 48000, Buffer.alloc(40, 7), 4)]);
}

function fakeSpawn() {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const input = args[args.indexOf('-i') + 1];
    calls.push({ cmd, args, opts, input: fs.readFileSync(input) });
    setImmediate(() => {
      fs.writeFileSync(args[args.length - 1], fakeOgg(3));
      child.emit('close', 0, null);
    });
    return child;
  };
  return { spawnImpl, calls };
}

const MP3 = Buffer.from('ID3\u0004\u0000fake-mp3-frames', 'latin1');

function fetchReturning(calls, response) {
  return async (url, init) => {
    calls.push({ url, init });
    return typeof response === 'function' ? response() : response;
  };
}

const audioResponse = () => new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
const errorResponse = (status, detail) => () => new Response(JSON.stringify({ detail }), {
  status, headers: { 'content-type': 'application/json' },
});

// The default refuses the network, so a test that forgets its stub fails
// instead of calling the real API.
const noNetwork = async () => { throw new Error('test must not reach the network'); };

function run(t, { fetchImpl = noNetwork, config = {}, spawnImpl = fakeSpawn().spawnImpl, text = 'Заказ в Shopify обновлён.' } = {}) {
  return synthesize(text, {
    provider: resolveTtsProvider({ provider: 'elevenlabs' }),
    config: { provider: 'elevenlabs', apiKeyFile: keyFile(t), ...config },
    dir: tmpDir(t),
    fetchImpl,
    spawnImpl,
  });
}

describe('ElevenLabs request', () => {
  test('defaults: George, eleven_flash_v2_5, MP3 64 kbps, no language_code, key only in xi-api-key', async (t) => {
    const calls = [];
    await run(t, { fetchImpl: fetchReturning(calls, audioResponse) });
    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url, 'https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_64');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['xi-api-key'], KEY);
    assert.equal(init.headers['content-type'], 'application/json');
    assert.ok(!url.includes(KEY));
    assert.ok(!init.headers.Authorization);
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { text: 'Заказ в Shopify обновлён.', model_id: 'eleven_flash_v2_5' });
    assert.ok(!('language_code' in body));
    assert.ok(!init.body.includes(KEY));
    assert.ok(init.signal instanceof AbortSignal);
  });

  test('voiceId and model come from voice.reply when set', async (t) => {
    const calls = [];
    await run(t, {
      fetchImpl: fetchReturning(calls, audioResponse),
      config: { voiceId: 'AbC123xyz', model: 'eleven_multilingual_v2' },
    });
    assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/AbC123xyz?output_format=mp3_44100_64');
    assert.equal(JSON.parse(calls[0].init.body).model_id, 'eleven_multilingual_v2');
  });

  test('a voiceId or model that could change the URL or body is refused before any request', async (t) => {
    for (const config of [
      { voiceId: '../v1/user' }, { voiceId: 'abc?x=1' }, { voiceId: '' }, { voiceId: 42 },
      { model: 'bad model' }, { model: '' },
    ]) {
      const calls = [];
      await assert.rejects(run(t, { fetchImpl: fetchReturning(calls, audioResponse), config }), { code: 'not-configured' });
      assert.equal(calls.length, 0, JSON.stringify(config));
    }
  });
});

describe('ElevenLabs errors map to closed codes', () => {
  const cases = [
    ['a revoked key (401) is http-401, not a configuration problem', 401, { status: 'invalid_api_key', message: `bad ${KEY}` }, 'http-401'],
    ['a forbidden key (403) is http-403', 403, { status: 'missing_permissions', message: 'no' }, 'http-403'],
    ['out of characters (401 quota_exceeded) is quota-exhausted', 401, { status: 'quota_exceeded', message: 'quota' }, 'quota-exhausted'],
    ['out of credits (newer code field) is quota-exhausted', 402, { code: 'insufficient_credits', message: 'credits' }, 'quota-exhausted'],
    ['a 429 carrying a quota code is quota-exhausted', 429, { status: 'quota_exceeded' }, 'quota-exhausted'],
    ['rate limiting (429 without a quota code) stays http-429', 429, { status: 'too_many_concurrent_requests' }, 'http-429'],
    ['an unknown voice is http-404', 404, { status: 'voice_not_found', message: 'A voice with the voice_id … was not found.' }, 'http-404'],
    ['a server error is http-500', 500, { status: 'internal_error' }, 'http-500'],
  ];
  for (const [name, status, detail, code] of cases) {
    test(name, async (t) => {
      const err = await run(t, { fetchImpl: fetchReturning([], errorResponse(status, detail)) }).catch((e) => e);
      assert.equal(err.code, code);
      assert.equal(err.message, `tts ${code}`, 'the provider message is never carried');
    });
  }

  test('a non-JSON error body still maps by status', async (t) => {
    const fetchImpl = fetchReturning([], () => new Response('<html>Bad gateway</html>', { status: 502 }));
    await assert.rejects(run(t, { fetchImpl }), { code: 'http-502' });
  });

  test('a 200 that is not audio is a bad response', async (t) => {
    const fetchImpl = fetchReturning([], () => new Response('{"detail":"x"}', { status: 200, headers: { 'content-type': 'application/json' } }));
    await assert.rejects(run(t, { fetchImpl }), { code: 'bad-response' });
  });

  test('an empty audio body is empty', async (t) => {
    const fetchImpl = fetchReturning([], () => new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    await assert.rejects(run(t, { fetchImpl }), { code: 'empty' });
  });

  test('only the error code field is read', () => {
    assert.equal(elevenlabs.errorCodeOf({ detail: { status: 'quota_exceeded', message: 'x' } }), 'quota_exceeded');
    assert.equal(elevenlabs.errorCodeOf({ detail: { code: 'insufficient_credits' } }), 'insufficient_credits');
    assert.equal(elevenlabs.errorCodeOf({ detail: 'quota_exceeded' }), null);
    assert.equal(elevenlabs.errorCodeOf({ detail: { message: 'quota_exceeded' } }), null);
    assert.equal(elevenlabs.errorCodeOf({ detail: { status: 'has spaces and quota' } }), null);
    assert.equal(elevenlabs.errorCodeOf(null), null);
  });
});

describe('ElevenLabs audio through ffmpeg', () => {
  test('the MP3 is fed to ffmpeg as forced MP3 input and comes out as OGG/Opus', async (t) => {
    const { spawnImpl, calls } = fakeSpawn();
    const out = await run(t, { fetchImpl: fetchReturning([], audioResponse), spawnImpl });
    const { args, input } = calls[0];
    const inputPath = args[args.indexOf('-i') + 1];
    assert.ok(inputPath.endsWith('tts-input.mp3'));
    assert.deepEqual(args.slice(args.indexOf('-i') - 2, args.indexOf('-i')), ['-f', 'mp3']);
    assert.deepEqual(input, MP3);
    assert.ok(args.includes('libopus'));
    assert.equal(args[args.length - 2], 'ogg');
    assert.ok(out.oggPath.endsWith('voice-reply.ogg'));
    assert.equal(out.durationSec, 3);
  });
});
