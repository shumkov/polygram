#!/usr/bin/env node
/**
 * polygram-talk-agent — create or update the ElevenLabs agent behind the live
 * voice call from voice-call/agent.json and its ask_agent tool from
 * voice-call/ask-agent-tool.json.
 *
 *   polygram-talk-agent --key-file <path> [--agent-id <id>] [--tool-id <id>]
 *        [--config voice-call/agent.json] [--tool voice-call/ask-agent-tool.json]
 *        [--dry-run]
 *
 * ElevenLabs keeps tools as workspace resources that an agent references by
 * id (prompt.tool_ids; the inline prompt.tools list is deprecated). So:
 *   1. the ask_agent tool is updated in place (PATCH /v1/convai/tools/<id>)
 *      when it is known (--tool-id, or the agent's own tool of that name),
 *      else created (POST /v1/convai/tools);
 *   2. the agent is created (POST /v1/convai/agents/create, without
 *      --agent-id; prints the id for POLYGRAM_TALK_AGENT_ID) or updated
 *      (PATCH /v1/convai/agents/<id>) with prompt.tool_ids = [that tool];
 *   3. the agent and the tool are read back. The run fails unless the agent
 *      references the tool and the tool is the client tool ask_agent that
 *      does not wait for a response. client_tool_call is added to the
 *      client events when missing (the server's other defaults are kept).
 *
 * The key (ElevenAgents write) is read from the file and sent only in the
 * xi-api-key header; redirects are refused. --dry-run prints the requests
 * and sends nothing.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const API = 'https://api.elevenlabs.io';
const RESOURCE_ID = /^[A-Za-z0-9_-]{8,64}$/;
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

const agentPath = (id) => `/v1/convai/agents/${encodeURIComponent(id)}`;
const toolPath = (id) => `/v1/convai/tools/${encodeURIComponent(id)}`;

function checkId(id, what) {
  if (typeof id !== 'string' || !RESOURCE_ID.test(id)) throw new Error(`${what} is missing or malformed`);
  return id;
}

/** Why a stored tool is not the ask_agent tool we sent, or null. */
function toolMismatch(stored, sent) {
  const cfg = stored?.tool_config;
  if (!cfg) return 'it has no tool_config';
  if (cfg.type !== 'client') return `its type is ${cfg.type}`;
  if (cfg.name !== sent.tool_config.name) return `its name is ${cfg.name}`;
  if (cfg.expects_response !== false) return 'it waits for a response';
  return null;
}

// The agent's own tool with the tool's name, so a re-run updates it instead
// of leaving a stale copy behind.
async function findAgentTool(request, agentId, name) {
  const current = await request('GET', agentPath(agentId));
  for (const id of current?.conversation_config?.agent?.prompt?.tool_ids || []) {
    const tool = await request('GET', toolPath(id));
    if (tool?.tool_config?.name === name) return id;
  }
  return null;
}

function summarize(agent, tool) {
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
    tool_ids: prompt.tool_ids || [],
    ask_agent_tool: tool ? { id: tool.id, type: tool.tool_config?.type, expects_response: tool.tool_config?.expects_response } : null,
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
 * @param {object} opts
 * @param {object} opts.config   agent.json
 * @param {object} opts.tool     ask-agent-tool.json ({ tool_config })
 * @param {?string} [opts.agentId]
 * @param {?string} [opts.toolId]
 * @param {Function} opts.request  createClient's request
 * @returns {Promise<{ agentId, toolId, created, summary, warnings }>}
 */
async function applyAgent({ config, tool, agentId = null, toolId = null, request }) {
  if (config?.conversation_config?.agent?.prompt?.tools) {
    throw new Error('agent.json must not list inline prompt.tools: the ask_agent tool comes from ask-agent-tool.json');
  }
  if (agentId !== null) checkId(agentId, '--agent-id');
  if (toolId !== null) checkId(toolId, '--tool-id');

  let id = toolId ?? (agentId ? await findAgentTool(request, agentId, tool.tool_config.name) : null);
  if (id) {
    await request('PATCH', toolPath(id), tool);
  } else {
    id = checkId((await request('POST', '/v1/convai/tools', tool))?.id, 'The created tool id');
  }

  const body = structuredClone(config);
  body.conversation_config.agent.prompt.tool_ids = [id];
  let agent;
  try {
    if (agentId) {
      await request('PATCH', agentPath(agentId), body);
      agent = agentId;
    } else {
      agent = checkId((await request('POST', '/v1/convai/agents/create', body))?.agent_id, 'The created agent id');
    }
  } catch (err) {
    err.message += `\n(The ask_agent tool is ${id}; pass --tool-id ${id} to reuse it.)`;
    throw err;
  }

  let stored = await request('GET', agentPath(agent));
  const warnings = [];
  const events = stored?.conversation_config?.conversation?.client_events;
  if (Array.isArray(events)) {
    if (!events.includes('client_tool_call')) {
      await request('PATCH', agentPath(agent), { conversation_config: { conversation: { client_events: [...events, 'client_tool_call'] } } });
      stored = await request('GET', agentPath(agent));
    }
  } else {
    warnings.push('ElevenLabs did not report client_events; check in the dashboard that client_tool_call is sent to the client.');
  }

  const toolIds = stored?.conversation_config?.agent?.prompt?.tool_ids || [];
  if (!toolIds.includes(id)) {
    throw new Error(`ElevenLabs did not keep the ask_agent tool on agent ${agent}: its tool_ids are [${toolIds.join(', ')}], expected ${id}.`);
  }
  const storedTool = await request('GET', toolPath(id));
  const mismatch = toolMismatch(storedTool, tool);
  if (mismatch) throw new Error(`The ask_agent tool ${id} on agent ${agent} is not as sent: ${mismatch}.`);

  return { agentId: agent, toolId: id, created: agentId === null, summary: summarize(stored, storedTool), warnings };
}

function parseArgs(argv) {
  const root = path.join(__dirname, '..', 'voice-call');
  const args = {
    config: path.join(root, 'agent.json'), tool: path.join(root, 'ask-agent-tool.json'),
    agentId: null, toolId: null, keyFile: null, dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--key-file') args.keyFile = argv[++i];
    else if (a === '--agent-id') args.agentId = argv[++i];
    else if (a === '--tool-id') args.toolId = argv[++i];
    else if (a === '--config') args.config = argv[++i];
    else if (a === '--tool') args.tool = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

async function main(argv = process.argv.slice(2), { fetchImpl, log = console.log } = {}) {
  const args = parseArgs(argv);
  const config = JSON.parse(fs.readFileSync(args.config, 'utf8'));
  const tool = JSON.parse(fs.readFileSync(args.tool, 'utf8'));
  if (args.dryRun) {
    const toolStep = args.toolId ? `PATCH ${API}${toolPath(args.toolId)}`
      : args.agentId ? `PATCH ${API}/v1/convai/tools/<the agent's ask_agent tool>, or POST ${API}/v1/convai/tools if it has none`
        : `POST ${API}/v1/convai/tools`;
    const agentStep = args.agentId ? `PATCH ${API}${agentPath(args.agentId)}` : `POST ${API}/v1/convai/agents/create`;
    const body = structuredClone(config);
    body.conversation_config.agent.prompt.tool_ids = ['<ask_agent tool id>'];
    log(`Dry run, nothing sent.\n${toolStep}\n${JSON.stringify(tool, null, 2)}\n${agentStep}\n${JSON.stringify(body, null, 2)}`);
    return null;
  }
  if (!args.keyFile) throw new Error('--key-file is required (an ElevenLabs key with ElevenAgents write)');
  const request = createClient({ apiKey: readKey(args.keyFile), fetchImpl });
  const result = await applyAgent({ config, tool, agentId: args.agentId, toolId: args.toolId, request });
  log(`${result.created ? 'Created' : 'Updated'} agent ${result.agentId} with ask_agent tool ${result.toolId}. ElevenLabs now stores:`);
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
