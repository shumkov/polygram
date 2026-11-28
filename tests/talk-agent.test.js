'use strict';

// voice-call/agent.json is the ElevenLabs agent the call talks to. Each
// setting pinned here is a decision of the voice call spec (§5): a private
// agent, no audio kept, nothing the page could override except the callId
// it sends to the custom LLM, a one-hour cap, Russian and English with
// detection, and an ask_agent tool that does not hold the conversation.
// The apply script is tested against a fake ElevenLabs API; nothing is sent.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { applyAgent, createClient, main } = require('../scripts/talk-agent-apply');

const AGENT_JSON = path.join(__dirname, '..', 'voice-call', 'agent.json');
const agent = JSON.parse(fs.readFileSync(AGENT_JSON, 'utf8'));
const KEY = 'sk_synthetic_agents_key';

describe('voice-call/agent.json', () => {
  const cc = agent.conversation_config;
  const ps = agent.platform_settings;

  test('Phase 0 talks on the built-in Claude Haiku 4.5 with voice George on Flash v2.5', () => {
    assert.equal(cc.agent.prompt.llm, 'claude-haiku-4-5');
    assert.equal(cc.agent.prompt.custom_llm, undefined);
    assert.deepEqual(cc.tts, { model_id: 'eleven_flash_v2_5', voice_id: 'JBFqnCBsd6RMkjVDRZzb' });
    assert.equal(cc.asr.provider, 'scribe_realtime');
  });

  test('English by default, Russian as an additional language, switched by language_detection', () => {
    assert.equal(cc.agent.language, 'en');
    assert.deepEqual(Object.keys(cc.language_presets), ['ru']);
    assert.equal(cc.language_presets.ru.overrides.agent.language, 'ru');
    assert.equal(cc.agent.prompt.built_in_tools.language_detection.params.system_tool_type, 'language_detection');
  });

  test('ask_agent is a client tool that does not wait for the page, with one required task string', () => {
    assert.equal(cc.agent.prompt.tools.length, 1);
    const [tool] = cc.agent.prompt.tools;
    assert.equal(tool.type, 'client');
    assert.equal(tool.name, 'ask_agent');
    assert.equal(tool.expects_response, false);
    assert.deepEqual(tool.parameters.required, ['task']);
    assert.equal(tool.parameters.properties.task.type, 'string');
  });

  test('the talker is told what the result marker is', () => {
    assert.match(cc.agent.prompt.prompt, /⟦result:<id>⟧ is not Ivan speaking/);
    assert.match(cc.agent.prompt.prompt, /ask_agent/);
  });

  test('private agent, one-hour cap, no audio kept, one-day retention', () => {
    assert.equal(ps.auth.enable_auth, true);
    assert.equal(cc.conversation.max_duration_seconds, 3600);
    assert.equal(ps.privacy.record_voice, false);
    assert.equal(ps.privacy.retention_days, 1);
  });

  test('the client may override nothing but custom_llm_extra_body', () => {
    assert.equal(ps.overrides.custom_llm_extra_body, true);
    const trues = [];
    const walk = (obj, at) => {
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v === 'object') walk(v, `${at}.${k}`);
        else if (v === true) trues.push(`${at}.${k}`);
      }
    };
    walk(ps.overrides, 'overrides');
    assert.deepEqual(trues, ['overrides.custom_llm_extra_body']);
  });
});

function fakeApi({ clientEvents = ['audio', 'interruption', 'user_transcript', 'agent_response', 'agent_response_correction'], fail = null } = {}) {
  const calls = [];
  const stored = { agent_id: 'agent_new0000000001', name: agent.name, conversation_config: { ...agent.conversation_config, conversation: { max_duration_seconds: 3600, client_events: clientEvents } }, platform_settings: agent.platform_settings };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    if (fail) return new Response(fail.body, { status: fail.status });
    if (init.method === 'POST') return new Response(JSON.stringify({ agent_id: stored.agent_id }), { status: 200 });
    if (init.method === 'PATCH') {
      const events = JSON.parse(init.body).conversation_config?.conversation?.client_events;
      if (events) stored.conversation_config.conversation.client_events = events;
      return new Response(JSON.stringify({ agent_id: stored.agent_id }), { status: 200 });
    }
    return new Response(JSON.stringify(stored), { status: 200 });
  };
  return { calls, fetchImpl };
}

describe('talk-agent-apply', () => {
  test('creates the agent from agent.json, then makes sure client_tool_call events reach the page', async () => {
    const api = fakeApi();
    const request = createClient({ apiKey: KEY, fetchImpl: api.fetchImpl });
    const out = await applyAgent({ config: agent, request });
    assert.equal(out.agentId, 'agent_new0000000001');
    assert.equal(out.created, true);
    assert.deepEqual(api.calls.map((c) => `${c.method} ${c.url}`), [
      'POST https://api.elevenlabs.io/v1/convai/agents/create',
      'GET https://api.elevenlabs.io/v1/convai/agents/agent_new0000000001',
      'PATCH https://api.elevenlabs.io/v1/convai/agents/agent_new0000000001',
      'GET https://api.elevenlabs.io/v1/convai/agents/agent_new0000000001',
    ]);
    assert.deepEqual(api.calls[0].body, agent);
    // The server's other default events are kept.
    assert.deepEqual(api.calls[2].body, { conversation_config: { conversation: { client_events: ['audio', 'interruption', 'user_transcript', 'agent_response', 'agent_response_correction', 'client_tool_call'] } } });
    assert.ok(out.summary.client_events.includes('client_tool_call'));
    assert.equal(out.summary.custom_llm_extra_body, true);
    for (const c of api.calls) {
      assert.equal(c.headers['xi-api-key'], KEY);
      assert.equal(c.redirect, 'error');
      assert.ok(!c.url.includes(KEY));
    }
  });

  test('updates an existing agent in place and leaves client events alone when they are right', async () => {
    const api = fakeApi({ clientEvents: ['audio', 'client_tool_call'] });
    const out = await applyAgent({ config: agent, agentId: 'agent_existing00001', request: createClient({ apiKey: KEY, fetchImpl: api.fetchImpl }) });
    assert.equal(out.created, false);
    assert.deepEqual(api.calls.map((c) => c.method), ['PATCH', 'GET']);
    assert.equal(api.calls[0].url, 'https://api.elevenlabs.io/v1/convai/agents/agent_existing00001');
  });

  test('a rejected config shows ElevenLabs\' explanation without the key', async () => {
    const api = fakeApi({ fail: { status: 422, body: `{"detail":"bad tool; key ${KEY}"}` } });
    await assert.rejects(
      applyAgent({ config: agent, request: createClient({ apiKey: KEY, fetchImpl: api.fetchImpl }) }),
      (err) => err.status === 422 && /bad tool/.test(err.message) && !err.message.includes(KEY),
    );
  });

  test('--dry-run sends nothing; a real run needs a key file', async () => {
    const lines = [];
    let fetched = 0;
    await main(['--dry-run'], { fetchImpl: async () => { fetched += 1; }, log: (l) => lines.push(l) });
    assert.equal(fetched, 0);
    assert.match(lines[0], /^Dry run, nothing sent\.\nPOST https:\/\/api\.elevenlabs\.io\/v1\/convai\/agents\/create/);
    await assert.rejects(main([], { fetchImpl: async () => { fetched += 1; } }), /--key-file is required/);
    assert.equal(fetched, 0);
  });

  test('a run with a key file creates and prints the id to configure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-agent-'));
    try {
      const keyFile = path.join(dir, 'el.key');
      fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
      const api = fakeApi({ clientEvents: ['client_tool_call'] });
      const lines = [];
      const out = await main(['--key-file', keyFile], { fetchImpl: api.fetchImpl, log: (l) => lines.push(l) });
      assert.equal(out.agentId, 'agent_new0000000001');
      assert.ok(lines.includes('Set POLYGRAM_TALK_AGENT_ID=agent_new0000000001 for polygram-talk.'));
      assert.ok(!lines.join('\n').includes(KEY));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
