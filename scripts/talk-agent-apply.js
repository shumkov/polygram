#!/usr/bin/env node
/**
 * polygram-talk-agent — create or update the ElevenLabs agent behind the live
 * voice call from voice-call/agent.json.
 *
 *   polygram-talk-agent --key-file <path> [--agent-id <id>]
 *        [--config voice-call/agent.json] [--dry-run]
 *
 * Without --agent-id it creates the agent (POST /v1/convai/agents/create)
 * and prints the new id for POLYGRAM_TALK_AGENT_ID; with it, it updates
 * that agent (PATCH /v1/convai/agents/<id>). It then reads the agent back,
 * makes sure the client receives client_tool_call events (the page's
 * ask_agent needs them; the server's other default client events are kept
 * as they are), and prints what ElevenLabs stored.
 *
 * The key (ElevenAgents write) is read from the file and sent only in the
 * xi-api-key header; redirects are refused. --dry-run prints the requests
 * and sends nothing.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const API = 'https://api.elevenlabs.io';
const AGENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_SHAPE = /^[\x21-\x7E]{8,512}$/;
const TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_CHARS = 2000;

function readKey(file) {
  const key = String(fs.readFileSync(file, 'utf8')).trim();
  if (!KEY_SHAPE.test(key)) throw new Error('The key file does not hold one printable token');
  return key;
}

function createClient({ apiKey, fetchImpl = globalThis.fetch }) {
  return async function request(method, urlPath, body) {
    const res = await fetchImpl(`${API}${urlPath}`, {
      method,
      headers: {
        'xi-api-key': apiKey,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      // ElevenLabs explains a rejected config in the body; show it, without
      // the key should it ever be echoed.
      const detail = text.split(apiKey).join('‹key›').slice(0, MAX_ERROR_BODY_CHARS);
      throw Object.assign(new Error(`${method} ${urlPath} failed: HTTP ${res.status}\n${detail}`), { status: res.status });
    }
    return text ? JSON.parse(text) : {};
  };
}

function summarize(agent) {
  const cc = agent?.conversation_config || {};
  const prompt = cc.agent?.prompt || {};
  const ps = agent?.platform_settings || {};
  return {
    agent_id: agent?.agent_id,
    name: agent?.name,
    llm: prompt.llm,
    custom_llm: prompt.custom_llm?.url ?? null,
    language: cc.agent?.language,
    language_presets: Object.keys(cc.language_presets || {}),
    built_in_tools: Object.entries(prompt.built_in_tools || {}).filter(([, v]) => v).map(([k]) => k),
    tools: (prompt.tools || []).map((t) => `${t.type}:${t.name}${t.expects_response === false ? ' (no wait)' : ''}`),
    tool_ids: prompt.tool_ids || [],
    asr_provider: cc.asr?.provider,
    tts: `${cc.tts?.model_id} / ${cc.tts?.voice_id}`,
    max_duration_seconds: cc.conversation?.max_duration_seconds,
    client_events: cc.conversation?.client_events,
    auth: ps.auth?.enable_auth,
    record_voice: ps.privacy?.record_voice,
    retention_days: ps.privacy?.retention_days,
    custom_llm_extra_body: ps.overrides?.custom_llm_extra_body,
  };
}

/**
 * @returns {Promise<{ agentId: string, created: boolean, summary: object, warnings: string[] }>}
 */
async function applyAgent({ config, agentId = null, request }) {
  if (agentId !== null && !AGENT_ID.test(agentId)) throw new Error('--agent-id is malformed');
  let id = agentId;
  if (id) {
    await request('PATCH', `/v1/convai/agents/${encodeURIComponent(id)}`, config);
  } else {
    const created = await request('POST', '/v1/convai/agents/create', config);
    id = created?.agent_id;
    if (typeof id !== 'string' || !AGENT_ID.test(id)) throw new Error('ElevenLabs did not return an agent_id');
  }
  const agentPath = `/v1/convai/agents/${encodeURIComponent(id)}`;
  let stored = await request('GET', agentPath);
  const warnings = [];
  const events = stored?.conversation_config?.conversation?.client_events;
  if (Array.isArray(events)) {
    if (!events.includes('client_tool_call')) {
      await request('PATCH', agentPath, { conversation_config: { conversation: { client_events: [...events, 'client_tool_call'] } } });
      stored = await request('GET', agentPath);
    }
  } else {
    warnings.push('ElevenLabs did not report client_events; check in the dashboard that client_tool_call is sent to the client.');
  }
  return { agentId: id, created: agentId === null, summary: summarize(stored), warnings };
}

function parseArgs(argv) {
  const args = { config: path.join(__dirname, '..', 'voice-call', 'agent.json'), agentId: null, keyFile: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--key-file') args.keyFile = argv[++i];
    else if (a === '--agent-id') args.agentId = argv[++i];
    else if (a === '--config') args.config = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

async function main(argv = process.argv.slice(2), { fetchImpl, log = console.log } = {}) {
  const args = parseArgs(argv);
  const config = JSON.parse(fs.readFileSync(args.config, 'utf8'));
  if (args.dryRun) {
    const target = args.agentId ? `PATCH ${API}/v1/convai/agents/${args.agentId}` : `POST ${API}/v1/convai/agents/create`;
    log(`Dry run, nothing sent.\n${target}\n${JSON.stringify(config, null, 2)}`);
    return null;
  }
  if (!args.keyFile) throw new Error('--key-file is required (an ElevenLabs key with ElevenAgents write)');
  const request = createClient({ apiKey: readKey(args.keyFile), fetchImpl });
  const result = await applyAgent({ config, agentId: args.agentId, request });
  log(`${result.created ? 'Created' : 'Updated'} agent ${result.agentId}. ElevenLabs now stores:`);
  log(JSON.stringify(result.summary, null, 2));
  for (const w of result.warnings) log(`Warning: ${w}`);
  if (result.created) log(`Set POLYGRAM_TALK_AGENT_ID=${result.agentId} for polygram-talk.`);
  return result;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { applyAgent, createClient, summarize, main };
