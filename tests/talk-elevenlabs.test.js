'use strict';

// The ElevenLabs key may only ever travel to api.elevenlabs.io in the
// xi-api-key header. These tests pin the request shape against a fake
// fetch; no request leaves the machine.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createConversationTokenMinter, TOKEN_URL } = require('../lib/talk/elevenlabs');

const AGENT = 'agent_3701k3ttaq12ewp8b7qv5rfyszkz';
const KEY = 'sk_synthetic_elevenlabs_key';

function minter({ respond, key = `${KEY}\n`, timeoutMs } = {}) {
  const requests = [];
  const m = createConversationTokenMinter({
    agentId: AGENT,
    apiKeyFile: '/keys/elevenlabs.key',
    readFile: (file) => { if (file !== '/keys/elevenlabs.key') throw new Error('ENOENT'); if (key instanceof Error) throw key; return key; },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return respond ? respond(url, init) : new Response(JSON.stringify({ token: 'conv-token', conversation_id: 'c1' }), { status: 200 });
    },
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { m, requests };
}

describe('ElevenLabs conversation token', () => {
  test('GET /v1/convai/conversation/token for the agent, key only in xi-api-key, redirects refused', async () => {
    const { m, requests } = minter();
    assert.equal(await m.mint(), 'conv-token');
    assert.equal(requests.length, 1);
    const [{ url, init }] = requests;
    assert.equal(url, `${TOKEN_URL}?agent_id=${AGENT}`);
    assert.equal(new URL(url).origin, 'https://api.elevenlabs.io');
    assert.ok(!url.includes(KEY));
    assert.equal(init.method, 'GET');
    assert.equal(init.headers['xi-api-key'], KEY);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
  });

  test('HTTP errors become codes; the body is not read into the error', async () => {
    const { m } = minter({ respond: () => new Response('{"detail":"quota_exceeded sk_leak"}', { status: 401 }) });
    await assert.rejects(m.mint(), (err) => err.code === 'ELEVENLABS_HTTP_401' && !err.message.includes('sk_leak'));
  });

  test('a response without a token is a bad response', async () => {
    const { m } = minter({ respond: () => new Response('{"conversation_id":"c1"}', { status: 200 }) });
    await assert.rejects(m.mint(), (err) => err.code === 'ELEVENLABS_BAD_RESPONSE');
    const { m: notJson } = minter({ respond: () => new Response('<html>', { status: 200 }) });
    await assert.rejects(notJson.mint(), (err) => err.code === 'ELEVENLABS_BAD_RESPONSE');
  });

  test('network failure and timeout are distinct codes', async () => {
    const { m } = minter({ respond: () => { throw new TypeError('fetch failed'); } });
    await assert.rejects(m.mint(), (err) => err.code === 'ELEVENLABS_UNREACHABLE');
    const { m: slow } = minter({
      timeoutMs: 20,
      respond: (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
    });
    await assert.rejects(slow.mint(), (err) => err.code === 'ELEVENLABS_TIMEOUT');
  });

  test('a missing or malformed key file sends nothing', async () => {
    for (const key of [new Error('ENOENT'), '', 'has space inside', 'x'.repeat(600)]) {
      const { m, requests } = minter({ key });
      await assert.rejects(m.mint(), (err) => err.code === 'ELEVENLABS_NOT_CONFIGURED');
      assert.equal(requests.length, 0);
    }
  });

  test('a malformed agent id or missing key path is refused at start', () => {
    assert.throws(() => createConversationTokenMinter({ agentId: 'a/../b', apiKeyFile: '/k' }), TypeError);
    assert.throws(() => createConversationTokenMinter({ agentId: AGENT, apiKeyFile: '' }), TypeError);
  });
});
