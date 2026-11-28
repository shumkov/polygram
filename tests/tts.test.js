'use strict';

/**
 * TTS for voice replies talks to a paid third-party provider with a secret
 * key and runs ffmpeg on what comes back. What must hold whichever provider
 * is plugged in:
 *   - failures surface as a closed set of codes with fixed messages, so no
 *     provider body or key ever reaches logs or events;
 *   - the key travels only in a header, never in the URL;
 *   - ffmpeg runs with a fixed argv, no shell, and is killed on a timeout;
 *   - the output is a real OGG/Opus file with a duration Telegram can show.
 *
 * Providers are stubs here: none is implemented yet, and no test touches the
 * network. One test uses the local ffmpeg when it exists.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const http = require('node:http');

const {
  synthesize, resolveTtsProvider, oggOpusDurationSec, encodeOggOpus, isTtsErrorCode, PROVIDERS,
} = require('../lib/telegram/tts');

const KEY = 'tts-key-SECRET-0123456789abcdef';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tts-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function keyFile(t, content = `${KEY}\n`) {
  const dir = tmpDir(t);
  const file = path.join(dir, 'tts.key');
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

// A minimal valid OGG/Opus stream: an OpusHead page and one final page whose
// granule position encodes `sec` seconds after `preSkip`.
function oggPage(granule, payload, { headerType = 0 } = {}) {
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

function fakeOgg(sec, preSkip = 312) {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1; head[9] = 1;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48000, 12);
  return Buffer.concat([
    oggPage(0, head, { headerType: 2 }),
    oggPage(0, Buffer.from('OpusTags')),
    oggPage(preSkip + Math.round(sec * 48000), Buffer.alloc(40, 7), { headerType: 4 }),
  ]);
}

// A spawn stub that records argv and writes a valid OGG to the output path.
function fakeSpawn({ exitCode = 0, hang = false, writeOgg = true, sec = 2.5 } = {}) {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = null;
    child.kill = (sig) => { child.killed = sig; setImmediate(() => child.emit('close', null, sig)); };
    calls.push({ cmd, args, opts, child });
    if (!hang) {
      setImmediate(() => {
        if (writeOgg) fs.writeFileSync(args[args.length - 1], fakeOgg(sec));
        child.stderr.emit('data', Buffer.from('some ffmpeg warning'));
        child.emit('close', exitCode, null);
      });
    }
    return child;
  };
  return { spawnImpl, calls };
}

function stubProvider(impl) {
  return { name: 'stub', synthesizeRaw: impl };
}

const pcmProvider = stubProvider(async (text, cfg, { request }) => {
  const res = await request('https://tts.example/v1/speech', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, voice: cfg.voiceId }),
    auth: { header: 'x-api-key' },
  });
  return { audio: Buffer.from(await res.arrayBuffer()), format: 'pcm', sampleRate: 24000 };
});

// Guards against a test reaching the real network by accident.
const noNetwork = async () => { throw new Error('test must not reach the network'); };

function okFetch(calls, bytes = Buffer.alloc(48000, 1)) {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(bytes, { status: 200 });
  };
}

describe('synthesize: success', () => {
  test('PCM from the provider becomes an OGG/Opus voice note with its duration', async (t) => {
    const fetchCalls = [];
    const { spawnImpl, calls } = fakeSpawn({ sec: 2.5 });
    const dir = tmpDir(t);
    const out = await synthesize('Привет, это ответ.', {
      provider: pcmProvider,
      config: { apiKeyFile: keyFile(t), voiceId: 'v1' },
      dir, fetchImpl: okFetch(fetchCalls), spawnImpl,
    });
    assert.equal(out.oggPath, path.join(dir, 'voice-reply.ogg'));
    assert.ok(Math.abs(out.durationSec - 2.5) < 0.01);

    // The provider got the text and its settings, never the key file path.
    const body = JSON.parse(fetchCalls[0].init.body);
    assert.deepEqual(body, { text: 'Привет, это ответ.', voice: 'v1' });
    assert.equal(fetchCalls[0].init.headers['x-api-key'], KEY);
    assert.ok(!fetchCalls[0].url.includes(KEY));
    assert.equal(fetchCalls[0].init.redirect, 'error');

    // Fixed argv, no shell, stdin closed, stderr piped.
    const { cmd, args, opts } = calls[0];
    assert.equal(cmd, 'ffmpeg');
    assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'pipe']);
    assert.equal(opts.shell, undefined);
    assert.deepEqual(args.slice(0, 5), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y']);
    assert.deepEqual(args.slice(5, 11), ['-f', 's16le', '-ar', '24000', '-ac', '1']);
    assert.ok(args.includes('libopus'));
    assert.equal(args[args.indexOf('-t') + 1], '300');
    assert.equal(args[args.indexOf('-ar', 8) + 1], '48000');
    assert.equal(args[args.indexOf('-ac', 12) + 1], '1');
  });

  test('the provider sees no apiKeyFile and markup is stripped from the text', async (t) => {
    let seen = null;
    const provider = stubProvider(async (text, cfg) => {
      seen = { text, cfg };
      return { audio: Buffer.from('ID3fake'), format: 'mp3' };
    });
    const { spawnImpl, calls } = fakeSpawn();
    await synthesize('Hello <break time="5s"/> there', {
      provider, config: { apiKeyFile: keyFile(t), model: 'm1' }, dir: tmpDir(t), spawnImpl, fetchImpl: noNetwork,
    });
    assert.deepEqual(seen.cfg, { model: 'm1' });
    assert.equal(seen.text, 'Hello there');
    assert.deepEqual(calls[0].args.slice(5, 7), ['-f', 'mp3']);
  });
});

describe('synthesize: closed error codes', () => {
  const run = (t, overrides = {}) => synthesize('Some text.', {
    provider: pcmProvider,
    config: { apiKeyFile: keyFile(t) },
    dir: tmpDir(t),
    spawnImpl: fakeSpawn().spawnImpl,
    fetchImpl: okFetch([]),
    ...overrides,
  });

  test('not-configured: no provider', async (t) => {
    await assert.rejects(run(t, { provider: null }), { code: 'not-configured' });
  });

  test('not-configured: key file missing, empty or not one token; no env fallback', async (t) => {
    process.env.OPENAI_API_KEY = 'env-key-must-not-be-used';
    t.after(() => { delete process.env.OPENAI_API_KEY; });
    await assert.rejects(run(t, { config: {} }), { code: 'not-configured' });
    await assert.rejects(run(t, { config: { apiKeyFile: '/nonexistent/key' } }), { code: 'not-configured' });
    await assert.rejects(run(t, { config: { apiKeyFile: keyFile(t, '') } }), { code: 'not-configured' });
    await assert.rejects(run(t, { config: { apiKeyFile: keyFile(t, 'two tokens') } }), { code: 'not-configured' });
  });

  test('empty: nothing left to say', async (t) => {
    await assert.rejects(synthesize('  <b></b> ', {
      provider: pcmProvider, config: { apiKeyFile: keyFile(t) }, dir: tmpDir(t), fetchImpl: noNetwork,
    }), { code: 'empty' });
  });

  test('timeout: the provider call outlives the deadline', async (t) => {
    const fetchImpl = (url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    await assert.rejects(run(t, { fetchImpl, timeoutMs: 20 }), { code: 'timeout' });
  });

  test('timeout: a provider that ignores the signal is still bounded', { timeout: 3000 }, async (t) => {
    // A hung provider would otherwise block that session's voice chain forever.
    const hung = stubProvider(() => new Promise(() => {}));
    const started = Date.now();
    await assert.rejects(run(t, { provider: hung, timeoutMs: 30 }), { code: 'timeout' });
    assert.ok(Date.now() - started < 1000);
  });

  test('network: the error never carries the key, even when the cause does', async (t) => {
    const fetchImpl = async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(`connect failed for ${KEY}`), { code: 'ECONNRESET' }) });
    };
    const err = await run(t, { fetchImpl }).catch((e) => e);
    assert.equal(err.code, 'network');
    assert.ok(!err.message.includes(KEY));
    assert.ok(!String(err.stack).includes(KEY));
    assert.equal(err.cause, undefined);
  });

  test('a URL carrying the key is refused before any request', async (t) => {
    const fetchCalls = [];
    const leaky = stubProvider(async (text, cfg, { request }) => {
      await request(`https://tts.example/v1?key=${KEY}`, { auth: { header: 'x-api-key' } });
    });
    // The provider cannot see the key, so simulate one that learned it.
    const err = await run(t, { provider: leaky, fetchImpl: okFetch(fetchCalls) }).catch((e) => e);
    assert.equal(fetchCalls.length, 0);
    assert.equal(err.code, 'bad-response');
    assert.ok(!err.message.includes(KEY));
  });

  test('http-<status> and quota-exhausted from a non-2xx response; the body is not in the error', async (t) => {
    const body = { error: { code: 'quota', message: `over quota for ${KEY}` } };
    const quotaAware = stubProvider(async (text, cfg, { request }) => {
      await request('https://tts.example/v1', {
        auth: { header: 'Authorization', scheme: 'Bearer' },
        isQuotaError: (status, json) => status === 429 && json?.error?.code === 'quota',
      });
    });
    const respond = (status, json) => async () => new Response(JSON.stringify(json), { status });
    const quota = await run(t, { provider: quotaAware, fetchImpl: respond(429, body) }).catch((e) => e);
    assert.equal(quota.code, 'quota-exhausted');
    assert.ok(!quota.message.includes(KEY));
    const limited = await run(t, { provider: quotaAware, fetchImpl: respond(429, { error: { code: 'rate' } }) }).catch((e) => e);
    assert.equal(limited.code, 'http-429');
    const down = await run(t, { provider: quotaAware, fetchImpl: async () => new Response('<html>oops</html>', { status: 503 }) }).catch((e) => e);
    assert.equal(down.code, 'http-503');
    assert.equal(down.message, 'tts http-503');
  });

  test('bad-response: wrong shape, unknown format, PCM without a rate', async (t) => {
    const returning = (raw) => stubProvider(async () => raw);
    await assert.rejects(run(t, { provider: returning(null) }), { code: 'bad-response' });
    await assert.rejects(run(t, { provider: returning({ audio: 'str', format: 'mp3' }) }), { code: 'bad-response' });
    await assert.rejects(run(t, { provider: returning({ audio: Buffer.from('x'), format: 'wav' }) }), { code: 'bad-response' });
    await assert.rejects(run(t, { provider: returning({ audio: Buffer.from('x'), format: 'pcm' }) }), { code: 'bad-response' });
  });

  test('empty: the provider returned no audio', async (t) => {
    await assert.rejects(run(t, { provider: stubProvider(async () => ({ audio: Buffer.alloc(0), format: 'mp3' })) }), { code: 'empty' });
  });

  test('a provider error message is replaced by fixed text', async (t) => {
    const provider = stubProvider(async () => { throw Object.assign(new Error(`body said ${KEY}`), { code: 'http-401' }); });
    const err = await run(t, { provider }).catch((e) => e);
    assert.equal(err.code, 'http-401');
    assert.equal(err.message, 'tts http-401');
  });

  test('encode-failed: ffmpeg missing, exiting non-zero, or writing no valid OGG', async (t) => {
    const missing = () => {
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })));
      return child;
    };
    await assert.rejects(run(t, { spawnImpl: missing }), { code: 'encode-failed' });
    const failed = await run(t, { spawnImpl: fakeSpawn({ exitCode: 1 }).spawnImpl }).catch((e) => e);
    assert.equal(failed.code, 'encode-failed');
    assert.equal(failed.stderrTail, 'some ffmpeg warning');
    assert.ok(!Object.keys(failed).includes('stderrTail'), 'stderr stays off enumerable fields');
    await assert.rejects(run(t, { spawnImpl: fakeSpawn({ writeOgg: false }).spawnImpl }), { code: 'encode-failed' });
  });

  test('ffmpeg timeout kills the child with SIGKILL', async (t) => {
    const { spawnImpl, calls } = fakeSpawn({ hang: true });
    await assert.rejects(run(t, { spawnImpl, encodeTimeoutMs: 20 }), { code: 'encode-failed' });
    assert.equal(calls[0].child.killed, 'SIGKILL');
  });

  test('every code the module emits is in the closed set', () => {
    for (const code of ['not-configured', 'timeout', 'quota-exhausted', 'http-500', 'network', 'bad-response', 'empty', 'encode-failed']) {
      assert.ok(isTtsErrorCode(code), code);
    }
    assert.ok(!isTtsErrorCode('ECONNRESET'));
    assert.ok(!isTtsErrorCode('http-abc'));
  });
});

describe('the key and redirects', () => {
  // A provider answering 3xx to another origin must not receive the key
  // there: fetch forwards custom headers such as x-api-key across origins.
  // Two local servers on different ports are two origins; real fetch, no
  // network beyond 127.0.0.1.
  function listen(handler) {
    return new Promise((resolve) => {
      const server = http.createServer(handler);
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
  }

  test('a cross-origin redirect is refused before the key reaches the other origin', async (t) => {
    const seenByOther = [];
    const other = await listen((req, res) => {
      seenByOther.push(req.headers);
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end('ID3fake');
    });
    const otherUrl = `http://127.0.0.1:${other.address().port}/audio`;
    const origin = await listen((req, res) => {
      res.writeHead(302, { location: otherUrl });
      res.end();
    });
    t.after(() => { other.close(); origin.close(); });

    const provider = stubProvider(async (text, cfg, { request }) => {
      const res = await request(`http://127.0.0.1:${origin.address().port}/v1/speech`, {
        body: JSON.stringify({ text }),
        auth: { header: 'x-api-key' },
      });
      return { audio: Buffer.from(await res.arrayBuffer()), format: 'mp3' };
    });
    const err = await synthesize('Hello.', {
      provider,
      config: { apiKeyFile: keyFile(t) },
      dir: tmpDir(t),
      fetchImpl: globalThis.fetch,
      spawnImpl: fakeSpawn().spawnImpl,
    }).catch((e) => e);
    assert.ok(!seenByOther.some((h) => h['x-api-key'] === KEY), 'the key reached the redirect target');
    assert.equal(seenByOther.length, 0);
    assert.equal(err?.code, 'network');
  });
});

describe('provider registry', () => {
  test('ElevenLabs is the one shipped provider; any other name resolves to none', () => {
    assert.deepEqual(Object.keys(PROVIDERS), ['elevenlabs']);
    assert.equal(resolveTtsProvider({ provider: 'elevenlabs' }).name, 'elevenlabs');
    assert.equal(resolveTtsProvider({ provider: 'openai' }), null);
    assert.equal(resolveTtsProvider({}), null);
    assert.equal(resolveTtsProvider(null), null);
    assert.equal(resolveTtsProvider({ provider: 'toString' }), null);
  });

  test('a registered provider resolves by name', () => {
    const synthesizeRaw = async () => ({});
    const p = resolveTtsProvider({ provider: 'x' }, { x: { synthesizeRaw } });
    assert.equal(p.name, 'x');
    assert.equal(p.synthesizeRaw, synthesizeRaw);
  });
});

describe('oggOpusDurationSec', () => {
  test('reads the duration from the last granule minus pre-skip', () => {
    assert.ok(Math.abs(oggOpusDurationSec(fakeOgg(42.25)) - 42.25) < 0.001);
  });

  test('rejects an OpusHead packet too short to hold its pre-skip', () => {
    // Without the bound the pre-skip would be read from the next page's bytes.
    const shortHead = Buffer.concat([Buffer.from('OpusHead', 'latin1'), Buffer.from([1])]);
    const buf = Buffer.concat([
      oggPage(0, shortHead, { headerType: 2 }),
      oggPage(48000 * 3, Buffer.alloc(40, 7), { headerType: 4 }),
    ]);
    assert.equal(oggOpusDurationSec(buf), null);
  });

  test('rejects what is not OGG/Opus', () => {
    assert.equal(oggOpusDurationSec(Buffer.from('ID3 not an ogg file at all, just some bytes padding padding')), null);
    assert.equal(oggOpusDurationSec(fakeOgg(1).subarray(0, 60)), null);
    assert.equal(oggOpusDurationSec(null), null);
  });
});

const FFMPEG = '/opt/homebrew/bin/ffmpeg';
test('real ffmpeg encodes PCM into a playable OGG/Opus voice note', { skip: !fs.existsSync(FFMPEG) && 'no local ffmpeg' }, async (t) => {
  const dir = tmpDir(t);
  // 1.5 s of a 440 Hz tone, 24 kHz mono s16le.
  const rate = 24000;
  const pcm = Buffer.alloc(rate * 1.5 * 2);
  for (let i = 0; i < rate * 1.5; i++) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  }
  const out = await encodeOggOpus({ audio: pcm, format: 'pcm', sampleRate: rate }, { dir, ffmpegPath: FFMPEG });
  const bytes = fs.readFileSync(out.oggPath);
  assert.equal(bytes.toString('latin1', 0, 4), 'OggS');
  assert.ok(bytes.includes(Buffer.from('OpusHead')));
  assert.ok(Math.abs(out.durationSec - 1.5) < 0.05, `duration ${out.durationSec}`);
});
