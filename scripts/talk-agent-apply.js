#!/usr/bin/env node
/**
 * polygram-talk-agent — create or update the ElevenLabs agent behind the live
 * voice call from voice-call/agent.json and its client tools: ask_agent
 * (voice-call/ask-agent-tool.json) and show_emotion
 * (voice-call/show-emotion-tool.json).
 *
 *   polygram-talk-agent --key-file <path> --llm-secret-file <path> [--agent-id <id>]
 *        [--tool-id <name>=<id> ...] [--config voice-call/agent.json]
 *        [--tool <tool.json> ...] [--dry-run]
 *
 * --tool replaces the default tool list; --tool-id names a known tool's id
 * (a bare id means ask_agent).
 *
 * ElevenLabs keeps tools as workspace resources that an agent references by
 * id (prompt.tool_ids; the inline prompt.tools list is deprecated). So:
 *   1. when agent.json talks to a custom LLM, the secret ElevenLabs sends it
 *      (as Authorization: Bearer) is the workspace secret named
 *      `polygram_talk_llm`, updated when it exists
 *      (PATCH /v1/convai/secrets/<id>), else created (POST
 *      /v1/convai/secrets). Its value is read from --llm-secret-file, the
 *      same file polygram-talk checks requests against
 *      (POLYGRAM_TALK_LLM_SECRET_FILE); a missing file is created with a
 *      fresh random secret (mode 0600). It goes first: the service reads
 *      the file on every request, so a rotated value is refused until
 *      ElevenLabs has it. prompt.custom_llm.api_key references it by id;
 *   2. each tool is updated in place (PATCH /v1/convai/tools/<id>) when it
 *      is known (--tool-id, or the agent's own tool of that name), else
 *      created (POST /v1/convai/tools);
 *   3. the agent is created (POST /v1/convai/agents/create, without
 *      --agent-id; prints the id for POLYGRAM_TALK_AGENT_ID) or updated
 *      (PATCH /v1/convai/agents/<id>) with prompt.tool_ids = those tools;
 *   4. the agent, the tools and the secret are read back. The run fails
 *      unless the agent references every tool, each is the client tool of
 *      its name that does not wait for a response, the agent's custom LLM
 *      is the URL from agent.json with that secret, and the turn settings
 *      are agent.json's (a shorter turn timeout or a soft-timeout filler
 *      makes the talker fill every silence). client_tool_call is
 *      added to the client events when missing (the server's other defaults
 *      are kept).
 *
 * The key (ElevenAgents write) is read from the file and sent only in the
 * xi-api-key header; redirects are refused. Neither the key nor the LLM
 * secret is ever printed. --dry-run prints the requests and sends nothing.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const API = 'https://api.elevenlabs.io';
// The client tools the page handles, attached to the agent in this order.
const TOOL_FILES = ['ask-agent-tool.json', 'show-emotion-tool.json'];
const RESOURCE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_SHAPE = /^[\x21-\x7E]{8,512}$/;
const TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_CHARS = 2000;
const LLM_SECRET_NAME = 'polygram_talk_llm';
const LLM_SECRET_SHAPE = /^[\x21-\x7E]{16,512}$/;

function readKey(file) {
  const key = String(fs.readFileSync(file, 'utf8')).trim();
  if (!KEY_SHAPE.test(key)) throw new Error('The key file does not hold one printable token');
  return key;
}

/**
 * The custom-LLM secret from its file, created (0600, a fresh random value)
 * when it does not exist. polygram-talk refuses the file unless it is the
 * service user's and owner-only, so the same rule holds here.
 */
function readOrCreateLlmSecret(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('--llm-secret-file must be an absolute path');
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, `${crypto.randomBytes(32).toString('hex')}\n`); } finally { fs.closeSync(fd); }
  } catch (err) {
    if (err.code !== 'EEXIST') throw new Error(`Cannot create the LLM secret file: ${err.code || err.message}`);
  }
  // Checked on the open file, not the path: a link swapped in between is
  // never followed. The service refuses a file another user owns, so an
  // apply run as root would only break the calls.
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (err) {
    throw new Error(`Cannot open the LLM secret file without following a link: ${err.code || err.message}`);
  }
  let secret;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('The LLM secret file is not a regular file');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('The LLM secret file must be owned by the user running this (the talk service\'s user)');
    }
    if ((stat.mode & 0o077) !== 0) throw new Error('The LLM secret file must be mode 0600');
    secret = String(fs.readFileSync(fd, 'utf8')).trim();
  } finally {
    fs.closeSync(fd);
  }
  if (!LLM_SECRET_SHAPE.test(secret)) throw new Error('The LLM secret file does not hold one printable token of 16 to 512 characters');
  return secret;
}

function createClient({ apiKey, fetchImpl = globalThis.fetch, hidden = [] }) {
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
      let detail = text.split(apiKey).join('‹key›');
      for (const secret of hidden) if (secret) detail = detail.split(secret).join('‹secret›');
      detail = detail.slice(0, MAX_ERROR_BODY_CHARS);
      throw Object.assign(new Error(`${method} ${urlPath} failed: HTTP ${res.status}\n${detail}`), { status: res.status });
    }
    return text ? JSON.parse(text) : {};
  };
}

const agentPath = (id) => `/v1/convai/agents/${encodeURIComponent(id)}`;
const toolPath = (id) => `/v1/convai/tools/${encodeURIComponent(id)}`;
const secretPath = (id) => `/v1/convai/secrets/${encodeURIComponent(id)}`;

/** The custom LLM agent.json asks for, or null for a built-in model. */
const customLlmOf = (config) => (config?.conversation_config?.agent?.prompt?.llm === 'custom-llm'
  ? config.conversation_config.agent.prompt.custom_llm || null : null);

// The workspace secret ElevenLabs sends to the custom LLM: updated in place
// when one of that name exists, else created.
async function applyLlmSecret(request, value) {
  const listed = await request('GET', `/v1/convai/secrets?search=${encodeURIComponent(LLM_SECRET_NAME)}&include_dependencies=false`);
  const found = (listed?.secrets || []).find((secret) => secret?.name === LLM_SECRET_NAME);
  if (found) {
    const id = checkId(found.secret_id, 'The stored LLM secret id');
    await request('PATCH', secretPath(id), { type: 'update', name: LLM_SECRET_NAME, value });
    return { secretId: id, created: false };
  }
  const made = await request('POST', '/v1/convai/secrets', { type: 'new', name: LLM_SECRET_NAME, value });
  return { secretId: checkId(made?.secret_id, 'The created LLM secret id'), created: true };
}

function checkId(id, what) {
  if (typeof id !== 'string' || !RESOURCE_ID.test(id)) throw new Error(`${what} is missing or malformed`);
  return id;
}

/** Why a stored tool is not the tool we sent, or null. */
function toolMismatch(stored, sent) {
  const cfg = stored?.tool_config;
  if (!cfg) return 'it has no tool_config';
  if (cfg.type !== 'client') return `its type is ${cfg.type}`;
  if (cfg.name !== sent.tool_config.name) return `its name is ${cfg.name}`;
  if (cfg.expects_response !== false) return 'it waits for a response';
  return null;
}

// The agent's own tools by name, so a re-run updates them instead of
// leaving stale copies behind.
// The first setting of `sent` (agent.json's, nested) that ElevenLabs did not
// store as sent, as "<path> <stored> (expected <sent>)".
function settingsMismatch(stored, sent, at = '') {
  for (const [key, value] of Object.entries(sent || {})) {
    const name = at ? `${at}.${key}` : key;
    const mismatch = value && typeof value === 'object'
      ? settingsMismatch(stored?.[key], value, name)
      : stored?.[key] !== value && `${name} ${stored?.[key] ?? 'none'} (expected ${value})`;
    if (mismatch) return mismatch;
  }
  return null;
}

async function findAgentTools(request, agentId) {
  const current = await request('GET', agentPath(agentId));
  const found = {};
  for (const id of current?.conversation_config?.agent?.prompt?.tool_ids || []) {
    const name = (await request('GET', toolPath(id)))?.tool_config?.name;
    if (typeof name === 'string' && !found[name]) found[name] = id;
  }
  return found;
}

function summarize(agent, tools) {
  const cc = agent?.conversation_config || {};
  const prompt = cc.agent?.prompt || {};
  const ps = agent?.platform_settings || {};
  return {
    agent_id: agent?.agent_id,
    name: agent?.name,
    llm: prompt.llm,
    custom_llm: prompt.custom_llm?.url ?? null,
    custom_llm_model: prompt.custom_llm?.model_id ?? null,
    custom_llm_secret: prompt.custom_llm?.api_key?.secret_id ?? null,
    backup_llm: prompt.backup_llm_config?.preference ?? null,
    language: cc.agent?.language,
    language_presets: Object.keys(cc.language_presets || {}),
    built_in_tools: Object.entries(prompt.built_in_tools || {}).filter(([, v]) => v).map(([k]) => k),
    tool_ids: prompt.tool_ids || [],
    tools: tools.map((t) => ({ name: t.tool_config?.name, id: t.id, type: t.tool_config?.type, expects_response: t.tool_config?.expects_response })),
    asr_provider: cc.asr?.provider,
    tts: `${cc.tts?.model_id} / ${cc.tts?.voice_id}`,
    max_duration_seconds: cc.conversation?.max_duration_seconds,
    turn_timeout: cc.turn?.turn_timeout,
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
 * @param {object[]} opts.tools  tool files ({ tool_config }), each with its own name
 * @param {?string} [opts.agentId]
 * @param {Object<string, string>} [opts.toolIds]  known tool ids by tool name
 * @param {?string} [opts.llmSecret]  the custom-LLM secret value; required
 *   when agent.json talks to a custom LLM
 * @param {Function} opts.request  createClient's request
 * @returns {Promise<{ agentId, toolIds, secretId, secretCreated, created, summary, warnings }>}
 */
async function applyAgent({ config, tools, agentId = null, toolIds = {}, llmSecret = null, request }) {
  if (config?.conversation_config?.agent?.prompt?.tools) {
    throw new Error('agent.json must not list inline prompt.tools: the client tools come from their own tool files');
  }
  const customLlm = customLlmOf(config);
  if (customLlm && (typeof customLlm.url !== 'string' || !customLlm.url.startsWith('https://'))) {
    throw new Error('agent.json custom_llm.url must be an https URL');
  }
  if (customLlm && !llmSecret) throw new Error('--llm-secret-file is required: agent.json talks to a custom LLM');
  const names = tools.map((t) => t?.tool_config?.name);
  if (names.some((n) => typeof n !== 'string' || !n) || new Set(names).size !== names.length) {
    throw new Error('Every tool file needs its own tool_config.name');
  }
  if (agentId !== null) checkId(agentId, '--agent-id');
  for (const [name, id] of Object.entries(toolIds)) {
    if (!names.includes(name)) throw new Error(`--tool-id ${name}=…: there is no tool named ${name}`);
    checkId(id, `--tool-id ${name}`);
  }

  // The secret goes first. The talk service reads the secret file on every
  // request, so a rotated file is live at once: until ElevenLabs has the new
  // value every call is refused, and a failed tool update must not extend
  // that.
  const secret = customLlm ? await applyLlmSecret(request, llmSecret) : null;

  const known = { ...(agentId ? await findAgentTools(request, agentId) : {}), ...toolIds };
  const ids = {};
  for (const tool of tools) {
    const { name } = tool.tool_config;
    if (known[name]) {
      await request('PATCH', toolPath(known[name]), tool);
      ids[name] = known[name];
    } else {
      ids[name] = checkId((await request('POST', '/v1/convai/tools', tool))?.id, `The created ${name} tool id`);
    }
  }

  const body = structuredClone(config);
  body.conversation_config.agent.prompt.tool_ids = names.map((n) => ids[n]);
  if (secret) body.conversation_config.agent.prompt.custom_llm.api_key = { secret_id: secret.secretId };
  let agent;
  try {
    if (agentId) {
      await request('PATCH', agentPath(agentId), body);
      agent = agentId;
    } else {
      agent = checkId((await request('POST', '/v1/convai/agents/create', body))?.agent_id, 'The created agent id');
    }
  } catch (err) {
    err.message += `\n(The tools exist; pass ${names.map((n) => `--tool-id ${n}=${ids[n]}`).join(' ')} to reuse them.)`;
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

  // Only the caller ends a call. agent.json clears end_call with null (a
  // PATCH merges, so leaving it out would keep an agent's earlier one).
  if (stored?.conversation_config?.agent?.prompt?.built_in_tools?.end_call) {
    throw new Error(`ElevenLabs kept the end_call tool on agent ${agent}: only the caller ends a call. Remove it in the dashboard and run again.`);
  }

  const turnMismatch = settingsMismatch(stored?.conversation_config?.turn, config.conversation_config?.turn);
  if (turnMismatch) throw new Error(`Agent ${agent} does not keep the turn settings as sent: ${turnMismatch}.`);

  const storedIds = stored?.conversation_config?.agent?.prompt?.tool_ids || [];
  const storedTools = [];
  for (const tool of tools) {
    const { name } = tool.tool_config;
    const id = ids[name];
    if (!storedIds.includes(id)) {
      throw new Error(`ElevenLabs did not keep the ${name} tool on agent ${agent}: its tool_ids are [${storedIds.join(', ')}], expected ${id}.`);
    }
    const storedTool = await request('GET', toolPath(id));
    const mismatch = toolMismatch(storedTool, tool);
    if (mismatch) throw new Error(`The ${name} tool ${id} on agent ${agent} is not as sent: ${mismatch}.`);
    storedTools.push(storedTool);
  }

  if (secret) {
    const prompt = stored?.conversation_config?.agent?.prompt || {};
    if (prompt.llm !== 'custom-llm' || prompt.custom_llm?.url !== customLlm.url
      || prompt.custom_llm?.api_key?.secret_id !== secret.secretId) {
      throw new Error(`Agent ${agent} does not use the custom LLM as sent: llm ${prompt.llm}, url ${prompt.custom_llm?.url ?? 'none'},`
        + ` secret ${prompt.custom_llm?.api_key?.secret_id ?? 'none'} (expected ${secret.secretId}).`);
    }
    const storedSecret = await request('GET', secretPath(secret.secretId));
    const users = storedSecret?.used_by?.agents;
    if (!Array.isArray(users) || !users.some((user) => user?.id === agent)) {
      warnings.push(`ElevenLabs does not list agent ${agent} among the users of secret ${secret.secretId} yet; check the agent's custom LLM in the dashboard.`);
    }
  }

  return {
    agentId: agent, toolIds: ids, secretId: secret?.secretId ?? null, secretCreated: secret?.created ?? false,
    created: agentId === null, summary: summarize(stored, storedTools), warnings,
  };
}

function parseArgs(argv) {
  const root = path.join(__dirname, '..', 'voice-call');
  const args = {
    config: path.join(root, 'agent.json'), tools: [],
    agentId: null, toolIds: {}, keyFile: null, llmSecretFile: null, dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--key-file') args.keyFile = argv[++i];
    else if (a === '--llm-secret-file') args.llmSecretFile = argv[++i];
    else if (a === '--agent-id') args.agentId = argv[++i];
    else if (a === '--tool-id') {
      const value = String(argv[++i] || '');
      const eq = value.indexOf('=');
      if (eq < 0) args.toolIds.ask_agent = value;
      else args.toolIds[value.slice(0, eq)] = value.slice(eq + 1);
    } else if (a === '--config') args.config = argv[++i];
    else if (a === '--tool') args.tools.push(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (args.tools.length === 0) args.tools = TOOL_FILES.map((f) => path.join(root, f));
  return args;
}

async function main(argv = process.argv.slice(2), { fetchImpl, log = console.log } = {}) {
  const args = parseArgs(argv);
  const config = JSON.parse(fs.readFileSync(args.config, 'utf8'));
  const tools = args.tools.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  if (args.dryRun) {
    const steps = tools.map((tool) => {
      const { name } = tool.tool_config;
      const step = args.toolIds[name] ? `PATCH ${API}${toolPath(args.toolIds[name])}`
        : args.agentId ? `PATCH ${API}/v1/convai/tools/<the agent's ${name} tool>, or POST ${API}/v1/convai/tools if it has none`
          : `POST ${API}/v1/convai/tools`;
      return `${step}\n${JSON.stringify(tool, null, 2)}`;
    });
    const agentStep = args.agentId ? `PATCH ${API}${agentPath(args.agentId)}` : `POST ${API}/v1/convai/agents/create`;
    const body = structuredClone(config);
    body.conversation_config.agent.prompt.tool_ids = tools.map((t) => `<${t.tool_config.name} tool id>`);
    const secretStep = customLlmOf(config)
      ? `PATCH ${API}/v1/convai/secrets/<id of ${LLM_SECRET_NAME}>, or POST ${API}/v1/convai/secrets if it does not exist (value from --llm-secret-file, not shown)\n`
      : '';
    if (secretStep) body.conversation_config.agent.prompt.custom_llm.api_key = { secret_id: `<${LLM_SECRET_NAME} secret id>` };
    log(`Dry run, nothing sent.\n${steps.join('\n')}\n${secretStep}${agentStep}\n${JSON.stringify(body, null, 2)}`);
    return null;
  }
  if (!args.keyFile) throw new Error('--key-file is required (an ElevenLabs key with ElevenAgents write)');
  const llmSecret = customLlmOf(config) ? readOrCreateLlmSecret(args.llmSecretFile) : null;
  const request = createClient({ apiKey: readKey(args.keyFile), fetchImpl, hidden: [llmSecret] });
  const result = await applyAgent({ config, tools, agentId: args.agentId, toolIds: args.toolIds, llmSecret, request });
  const attached = Object.entries(result.toolIds).map(([name, id]) => `${name} ${id}`).join(', ');
  log(`${result.created ? 'Created' : 'Updated'} agent ${result.agentId} with tools ${attached}`
    + `${result.secretId ? ` and custom-LLM secret ${result.secretId} (${result.secretCreated ? 'created' : 'updated'})` : ''}. ElevenLabs now stores:`);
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

module.exports = { applyAgent, createClient, summarize, main, readOrCreateLlmSecret, LLM_SECRET_NAME };
