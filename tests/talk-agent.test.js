'use strict';

// voice-call/agent.json is the ElevenLabs agent the call talks to, with its
// client tools ask_agent (ask-agent-tool.json) and show_emotion
// (show-emotion-tool.json). Each setting pinned here is a decision of the
// voice call spec (§5, §7): a private agent, no audio kept, nothing the page
// could override except the callId it sends to the custom LLM, a one-hour
// cap, Russian and English with detection, and client tools that do not
// hold the conversation. The apply script is tested against an in-memory
// fake of the ElevenLabs API; nothing is sent.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { applyAgent, createClient, main } = require('../scripts/talk-agent-apply');

const AGENT_JSON = path.join(__dirname, '..', 'voice-call', 'agent.json');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'voice-call', name), 'utf8'));
const agent = JSON.parse(fs.readFileSync(AGENT_JSON, 'utf8'));
const tool = readJson('ask-agent-tool.json');
const emotionTool = readJson('show-emotion-tool.json');
const tools = [tool, emotionTool];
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

  test('Russian primary, English as a preset with its own greeting, switched by language_detection', () => {
    assert.equal(cc.agent.language, 'ru');
    assert.deepEqual(Object.keys(cc.language_presets), ['en']);
    assert.equal(cc.language_presets.en.overrides.agent.language, 'en');
    assert.match(cc.language_presets.en.overrides.agent.first_message, /^Hi Ivan/);
    assert.equal(cc.agent.prompt.built_in_tools.language_detection.params.system_tool_type, 'language_detection');
  });

  test('an English primary language would need an English-only TTS model', () => {
    // ElevenLabs refuses an agent whose primary language is English with a
    // multilingual TTS model (HTTP 400 "English Agents must use turbo or
    // flash v2", seen on the first real apply, 2026-11-29). Russian needs the
    // multilingual Flash v2.5, so English can only be a preset.
    const englishOnly = ['eleven_turbo_v2', 'eleven_flash_v2'];
    if (cc.agent.language === 'en') assert.ok(englishOnly.includes(cc.tts.model_id), cc.tts.model_id);
    assert.equal(cc.tts.model_id, 'eleven_flash_v2_5');
    assert.notEqual(cc.agent.language, 'en');
  });

  test('ask_agent is a client tool that does not wait for the page, with one required task string', () => {
    const cfg = tool.tool_config;
    assert.deepEqual(Object.keys(tool), ['tool_config']);
    assert.equal(cfg.type, 'client');
    assert.equal(cfg.name, 'ask_agent');
    assert.equal(cfg.expects_response, false);
    assert.deepEqual(cfg.parameters.required, ['task']);
    assert.equal(cfg.parameters.properties.task.type, 'string');
  });

  test('show_emotion is a client tool that does not wait, with one emotion out of four', () => {
    const cfg = emotionTool.tool_config;
    assert.deepEqual(Object.keys(emotionTool), ['tool_config']);
    assert.equal(cfg.type, 'client');
    assert.equal(cfg.name, 'show_emotion');
    assert.equal(cfg.expects_response, false);
    assert.deepEqual(cfg.parameters.required, ['emotion']);
    // working is the page's own state while a task is open, never the model's.
    assert.deepEqual(cfg.parameters.properties.emotion.enum, ['happy', 'laughing', 'shocked', 'neutral']);
  });

  test('the agent lists no inline tools: the apply script attaches its tools by id', () => {
    assert.equal(cc.agent.prompt.tools, undefined);
    assert.equal(cc.agent.prompt.tool_ids, undefined);
  });

  test('the talker is told what the result marker is', () => {
    assert.match(cc.agent.prompt.prompt, /⟦result:<id>⟧ is not Ivan speaking/);
    assert.match(cc.agent.prompt.prompt, /ask_agent/);
  });

  test('the talker shows emotions sparingly and silently', () => {
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /call show_emotion/);
    assert.match(prompt, /at most once per reply/);
    assert.match(prompt, /never mention it/);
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

const DEFAULT_EVENTS = ['audio', 'interruption', 'user_transcript', 'agent_response', 'agent_response_correction'];
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(into, patch) {
  for (const [k, v] of Object.entries(patch)) into[k] = isObject(v) && isObject(into[k]) ? merge(into[k], v) : structuredClone(v);
  return into;
}

// An in-memory ElevenLabs: workspace tools and agents. `dropToolIds`
// stores agents without their tool ids (a silently ignored field);
// `storedExpects` overrides what the stored tool says about waiting.
function fakeApi({ clientEvents = DEFAULT_EVENTS, dropToolIds = false, storedExpects, agents: seedAgents = {}, tools: seedTools = {} } = {}) {
  const calls = [];
  const tools = new Map(Object.entries(structuredClone(seedTools)));
  const agents = new Map(Object.entries(structuredClone(seedAgents)));
  let nextTool = 1;
  const reply = (status, obj) => new Response(JSON.stringify(obj), { status });
  const store = (id, body, existing) => {
    const next = merge(existing || { agent_id: id, conversation_config: { conversation: { client_events: [...clientEvents] } } }, body);
    if (dropToolIds) delete next.conversation_config?.agent?.prompt?.tool_ids;
    agents.set(id, next);
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method: init.method, path: u.pathname, url: String(url), headers: init.headers, redirect: init.redirect, body });
    const toolMatch = /^\/v1\/convai\/tools\/([^/]+)$/.exec(u.pathname);
    const agentMatch = /^\/v1\/convai\/agents\/([^/]+)$/.exec(u.pathname);
    if (init.method === 'POST' && u.pathname === '/v1/convai/tools') {
      const id = `tool_ask${String(nextTool++).padStart(6, '0')}`;
      const cfg = { ...body.tool_config, ...(storedExpects === undefined ? {} : { expects_response: storedExpects }) };
      tools.set(id, { id, tool_config: cfg });
      return reply(200, tools.get(id));
    }
    if (toolMatch) {
      const found = tools.get(toolMatch[1]);
      if (!found) return reply(404, { detail: 'tool not found' });
      if (init.method === 'PATCH') found.tool_config = { ...body.tool_config };
      return reply(200, found);
    }
    if (init.method === 'POST' && u.pathname === '/v1/convai/agents/create') {
      store('agent_new0000000001', body);
      return reply(200, { agent_id: 'agent_new0000000001' });
    }
    if (agentMatch) {
      const found = agents.get(agentMatch[1]);
      if (!found) return reply(404, { detail: 'agent not found' });
      if (init.method === 'PATCH') { store(agentMatch[1], body, found); return reply(200, { agent_id: agentMatch[1] }); }
      return reply(200, found);
    }
    return reply(404, { detail: 'unknown path' });
  };
  return { calls, fetchImpl, tools, agents, steps: () => calls.map((c) => `${c.method} ${c.path}`) };
}

const run = (api, opts = {}) => applyAgent({ config: agent, tools, request: createClient({ apiKey: KEY, fetchImpl: api.fetchImpl }), ...opts });

describe('talk-agent-apply', () => {
  test('creates both tools, then the agent referencing them by id, and reads all back', async () => {
    const api = fakeApi();
    const out = await run(api);
    assert.deepEqual([out.agentId, out.toolIds, out.created], ['agent_new0000000001', { ask_agent: 'tool_ask000001', show_emotion: 'tool_ask000002' }, true]);
    assert.deepEqual(api.steps(), [
      'POST /v1/convai/tools',
      'POST /v1/convai/tools',
      'POST /v1/convai/agents/create',
      'GET /v1/convai/agents/agent_new0000000001',
      'PATCH /v1/convai/agents/agent_new0000000001',
      'GET /v1/convai/agents/agent_new0000000001',
      'GET /v1/convai/tools/tool_ask000001',
      'GET /v1/convai/tools/tool_ask000002',
    ]);
    assert.deepEqual(api.calls[0].body, tool);
    assert.deepEqual(api.calls[1].body, emotionTool);
    const created = api.calls[2].body;
    assert.deepEqual(created.conversation_config.agent.prompt.tool_ids, ['tool_ask000001', 'tool_ask000002']);
    assert.equal(created.conversation_config.agent.prompt.tools, undefined);
    // Apart from the tool reference, the agent is agent.json as written.
    const rest = structuredClone(created);
    delete rest.conversation_config.agent.prompt.tool_ids;
    assert.deepEqual(rest, agent);
    // The server's other default events are kept.
    assert.deepEqual(api.calls[4].body, { conversation_config: { conversation: { client_events: [...DEFAULT_EVENTS, 'client_tool_call'] } } });
    assert.deepEqual(out.summary.tools, [
      { name: 'ask_agent', id: 'tool_ask000001', type: 'client', expects_response: false },
      { name: 'show_emotion', id: 'tool_ask000002', type: 'client', expects_response: false },
    ]);
    assert.equal(out.summary.custom_llm_extra_body, true);
    for (const c of api.calls) {
      assert.equal(c.headers['xi-api-key'], KEY);
      assert.equal(c.redirect, 'error');
      assert.equal(new URL(c.url).origin, 'https://api.elevenlabs.io');
      assert.ok(!c.url.includes(KEY));
    }
  });

  test('an agent ElevenLabs stored without the ask_agent tool fails the apply', async () => {
    // The request is accepted, but the tool reference is not kept: the call
    // would run without ask_agent, so the apply must not report success.
    await assert.rejects(run(fakeApi({ dropToolIds: true })), /did not keep the ask_agent tool on agent agent_new0000000001/);
  });

  test('a stored tool that waits for a response fails the apply', async () => {
    await assert.rejects(run(fakeApi({ storedExpects: true, clientEvents: ['client_tool_call'] })), /tool_ask000001 .* waits for a response/);
  });

  test('updating an agent updates its own tools in place and adds a missing one', async () => {
    const api = fakeApi({
      agents: { agent_existing00001: { agent_id: 'agent_existing00001', conversation_config: { agent: { prompt: { tool_ids: ['tool_other00001', 'tool_mine000001'] } }, conversation: { client_events: ['client_tool_call'] } } } },
      tools: { tool_other00001: { id: 'tool_other00001', tool_config: { type: 'client', name: 'something_else' } }, tool_mine000001: { id: 'tool_mine000001', tool_config: { type: 'client', name: 'ask_agent', expects_response: true } } },
    });
    const out = await run(api, { agentId: 'agent_existing00001' });
    assert.deepEqual([out.created, out.toolIds], [false, { ask_agent: 'tool_mine000001', show_emotion: 'tool_ask000001' }]);
    assert.deepEqual(api.steps(), [
      'GET /v1/convai/agents/agent_existing00001',
      'GET /v1/convai/tools/tool_other00001',
      'GET /v1/convai/tools/tool_mine000001',
      'PATCH /v1/convai/tools/tool_mine000001',
      'POST /v1/convai/tools',
      'PATCH /v1/convai/agents/agent_existing00001',
      'GET /v1/convai/agents/agent_existing00001',
      'GET /v1/convai/tools/tool_mine000001',
      'GET /v1/convai/tools/tool_ask000001',
    ]);
    assert.equal(api.tools.get('tool_mine000001').tool_config.expects_response, false);
    // The unrelated tool is dropped from this agent; the rest are ours.
    assert.deepEqual(api.agents.get('agent_existing00001').conversation_config.agent.prompt.tool_ids, ['tool_mine000001', 'tool_ask000001']);
  });

  test('an agent without the tools gets new ones; --tool-id reuses a known tool', async () => {
    const seed = { agents: { agent_existing00001: { agent_id: 'agent_existing00001', conversation_config: { conversation: { client_events: ['client_tool_call'] } } } } };
    const fresh = fakeApi(seed);
    assert.deepEqual((await run(fresh, { agentId: 'agent_existing00001' })).toolIds, { ask_agent: 'tool_ask000001', show_emotion: 'tool_ask000002' });
    const reuse = fakeApi({ ...seed, tools: { tool_known000001: { id: 'tool_known000001', tool_config: { type: 'client', name: 'ask_agent' } } } });
    const out = await run(reuse, { toolIds: { ask_agent: 'tool_known000001' } });
    assert.equal(out.toolIds.ask_agent, 'tool_known000001');
    assert.deepEqual(reuse.steps().slice(0, 3), ['PATCH /v1/convai/tools/tool_known000001', 'POST /v1/convai/tools', 'POST /v1/convai/agents/create']);
    await assert.rejects(run(fakeApi(seed), { toolIds: { ask_agnt: 'tool_known000001' } }), /--tool-id ask_agnt=…: there is no tool named ask_agnt/);
  });

  test('inline tools in agent.json are refused before anything is sent', async () => {
    const api = fakeApi();
    const inline = structuredClone(agent);
    inline.conversation_config.agent.prompt.tools = [tool.tool_config];
    await assert.rejects(applyAgent({ config: inline, tools, request: createClient({ apiKey: KEY, fetchImpl: api.fetchImpl }) }), /must not list inline prompt\.tools/);
    assert.equal(api.calls.length, 0);
  });

  test('a rejected agent shows ElevenLabs\' explanation without the key, and the tool ids to reuse', async () => {
    const api = fakeApi();
    const fetchImpl = async (url, init) => (String(url).endsWith('/agents/create')
      ? new Response(`{"detail":"bad field; key ${KEY}"}`, { status: 422 })
      : api.fetchImpl(url, init));
    await assert.rejects(
      applyAgent({ config: agent, tools, request: createClient({ apiKey: KEY, fetchImpl }) }),
      (err) => err.status === 422 && /bad field/.test(err.message) && !err.message.includes(KEY)
        && /--tool-id ask_agent=tool_ask000001 --tool-id show_emotion=tool_ask000002/.test(err.message),
    );
  });

  test('--dry-run sends nothing; a real run needs a key file', async () => {
    const lines = [];
    let fetched = 0;
    await main(['--dry-run'], { fetchImpl: async () => { fetched += 1; }, log: (l) => lines.push(l) });
    assert.equal(fetched, 0);
    assert.match(lines[0], /^Dry run, nothing sent\.\nPOST https:\/\/api\.elevenlabs\.io\/v1\/convai\/tools\n/);
    assert.match(lines[0], /POST https:\/\/api\.elevenlabs\.io\/v1\/convai\/agents\/create/);
    assert.match(lines[0], /"tool_ids": \[\n\s+"<ask_agent tool id>",\n\s+"<show_emotion tool id>"\n\s+\]/);
    assert.match(lines[0], /"name": "show_emotion"/);
    await assert.rejects(main([], { fetchImpl: async () => { fetched += 1; } }), /--key-file is required/);
    assert.equal(fetched, 0);
  });

  test('a run with a key file creates both and prints the agent id to configure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-agent-'));
    try {
      const keyFile = path.join(dir, 'el.key');
      fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
      const api = fakeApi({ clientEvents: ['client_tool_call'] });
      const lines = [];
      const out = await main(['--key-file', keyFile], { fetchImpl: api.fetchImpl, log: (l) => lines.push(l) });
      assert.equal(out.agentId, 'agent_new0000000001');
      assert.ok(lines[0].startsWith('Created agent agent_new0000000001 with tools ask_agent tool_ask000001, show_emotion tool_ask000002.'), lines[0]);
      assert.ok(lines.includes('Set POLYGRAM_TALK_AGENT_ID=agent_new0000000001 for polygram-talk.'));
      assert.ok(!lines.join('\n').includes(KEY));
      // A bare --tool-id is the ask_agent tool, as the recovery hint of older runs printed it.
      const reuse = fakeApi({ clientEvents: ['client_tool_call'], tools: { tool_known000001: { id: 'tool_known000001', tool_config: { type: 'client', name: 'ask_agent' } } } });
      const again = await main(['--key-file', keyFile, '--tool-id', 'tool_known000001'], { fetchImpl: reuse.fetchImpl, log() {} });
      assert.equal(again.toolIds.ask_agent, 'tool_known000001');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
