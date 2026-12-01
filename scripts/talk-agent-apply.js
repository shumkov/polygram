#!/usr/bin/env node
/**
 * polygram-talk-agent — create or update the ElevenLabs agent behind the live
 * voice call from voice-call/agent.json, its client tools ask_agent
 * (voice-call/ask-agent-tool.json), show_emotion
 * (voice-call/show-emotion-tool.json), and name_speaker
 * (voice-call/name-speaker-tool.json), and its pronunciation dictionary
 * (voice-call/pronunciation.json).
 *
 *   polygram-talk-agent --key-file <path> --llm-secret-file <path> [--agent-id <id>]
 *        [--tool-id <name>=<id> ...] [--config voice-call/agent.json]
 *        [--tool <tool.json> ...] [--pronunciation voice-call/pronunciation.json]
 *        [--no-pronunciation-dictionary] [--dry-run]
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
 *   1a. the pronunciation dictionary named `polygram_talk_pronunciation`
 *      keeps its latest version when that holds the rules of the
 *      pronunciation file, else gets them as a new version
 *      (POST /v1/pronunciation-dictionaries/<id>/set-rules); one that does
 *      not exist is created (POST /v1/pronunciation-dictionaries/add-from-rules).
 *      tts.pronunciation_dictionary_locators names it at that version. The
 *      rules are alias rules: they change the text before the voice reads
 *      it, so they work with every TTS model (phoneme rules in Russian need
 *      a v4 model and are skipped by the others). The dictionary is
 *      optional: a key without the pronunciation dictionary permission
 *      (HTTP 401 or 403 there) or --no-pronunciation-dictionary skips it
 *      with one warning, and everything else is applied and read back;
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
 *      makes the talker fill every silence), the TTS model and voice are
 *      agent.json's, and the agent reads with the
 *      dictionary's new version, which holds the rules as sent.
 *      The client events the page needs (audio, interruption for barge-in,
 *      the transcripts, client_tool_call) are added when missing and read
 *      back (the server's other events are kept).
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
const TOOL_FILES = ['ask-agent-tool.json', 'show-emotion-tool.json', 'name-speaker-tool.json'];
const RESOURCE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_SHAPE = /^[\x21-\x7E]{8,512}$/;
const TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_CHARS = 2000;
const LLM_SECRET_NAME = 'polygram_talk_llm';
const LLM_SECRET_SHAPE = /^[\x21-\x7E]{16,512}$/;
const PRONUNCIATION_NAME = 'polygram_talk_pronunciation';
// The client events the call page needs: the voice, barge-in (without
// "interruption" ElevenLabs turns it off and drops speech during the
// talker's turn), the captions and the client tools.
const CLIENT_EVENTS = ['audio', 'interruption', 'user_transcript', 'agent_response', 'client_tool_call'];
// Dictionaries are listed 100 a page; a workspace with more than 2000 is
// not one this script expects.
const DICTIONARY_PAGES = 20;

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
const dictionaryPath = (id) => `/v1/pronunciation-dictionaries/${encodeURIComponent(id)}`;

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

// How a dictionary as read back differs from `rules`, or null. The API does
// not promise the rules in a dictionary GET: without them the rule count of
// its latest version is all there is to check. Rules are matched by the text
// they replace: the order they come back in is not promised either.
function rulesMismatch(stored, rules) {
  if (!Array.isArray(stored?.rules)) {
    return stored?.latest_version_rules_num === rules.length ? null
      : `${stored?.latest_version_rules_num ?? 'no'} rules (expected ${rules.length})`;
  }
  if (stored.rules.length !== rules.length) return `${stored.rules.length} rules (expected ${rules.length})`;
  return rules.map((rule) => {
    const kept = stored.rules.find((r) => r?.string_to_replace === rule.string_to_replace);
    const differs = kept && settingsMismatch(kept, rule);
    return !kept ? `no rule for ${rule.string_to_replace}` : differs && `the rule for ${rule.string_to_replace} has ${differs}`;
  }).find(Boolean) || null;
}

// The workspace pronunciation dictionary the agent's voice reads with: kept
// at its latest version when that holds these rules, else a new version
// with them, or created when there is none of that name.
async function applyPronunciation(request, rules) {
  let found = null;
  let cursor = null;
  for (let page = 0; page < DICTIONARY_PAGES && !found; page += 1) {
    // An archived dictionary of that name is never reused.
    const listed = await request('GET', `/v1/pronunciation-dictionaries?page_size=100&include_archived=false${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    found = (listed?.pronunciation_dictionaries || []).find((d) => d?.name === PRONUNCIATION_NAME) || null;
    if (!listed?.has_more || typeof listed.next_cursor !== 'string') break;
    cursor = listed.next_cursor;
  }
  if (found) {
    const id = checkId(found.id, 'The stored pronunciation dictionary id');
    const current = await request('GET', dictionaryPath(id));
    // Rules that cannot be read back are set again rather than assumed.
    if (Array.isArray(current?.rules) && !rulesMismatch(current, rules)) {
      return { id, versionId: checkId(current.latest_version_id, 'The pronunciation dictionary version id'), created: false, changed: false };
    }
    const set = await request('POST', `${dictionaryPath(id)}/set-rules`, { rules });
    return { id, versionId: checkId(set?.version_id, 'The new pronunciation dictionary version id'), created: false, changed: true };
  }
  const made = await request('POST', '/v1/pronunciation-dictionaries/add-from-rules', { name: PRONUNCIATION_NAME, rules });
  return {
    id: checkId(made?.id, 'The created pronunciation dictionary id'),
    versionId: checkId(made?.version_id, 'The created pronunciation dictionary version id'),
    created: true,
    changed: true,
  };
}

function checkRules(pronunciation) {
  const rules = pronunciation?.rules;
  const valid = (rule) => rule && typeof rule.string_to_replace === 'string' && rule.string_to_replace.trim()
    && ((rule.type === 'alias' && typeof rule.alias === 'string' && rule.alias.trim())
      || (rule.type === 'phoneme' && typeof rule.phoneme === 'string' && typeof rule.alphabet === 'string'));
  if (!Array.isArray(rules) || !rules.length || !rules.every(valid)) {
    throw new Error('The pronunciation file must hold { "rules": [...] }: alias rules { string_to_replace, type: "alias", alias } or phoneme rules { string_to_replace, type: "phoneme", phoneme, alphabet }');
  }
  return rules;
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
  // Every parameter we sent, with its type: a dropped or retyped one (say,
  // ask_agent's confirmed_by_voice as a string) breaks the call quietly.
  for (const [name, prop] of Object.entries(sent.tool_config.parameters?.properties || {})) {
    const stored = cfg.parameters?.properties?.[name];
    if (!stored) return `its parameter ${name} is missing`;
    if (stored.type !== prop.type) return `its parameter ${name} is ${stored.type} (expected ${prop.type})`;
  }
  return null;
}

// The first setting of `sent` (agent.json's, nested) that ElevenLabs did not
// store as sent, as "<path> <stored> (expected <sent>)".
function settingsMismatch(stored, sent, at = '') {
  for (const [key, value] of Object.entries(sent || {})) {
    const name = Array.isArray(sent) ? `${at}[${key}]` : at ? `${at}.${key}` : key;
    const mismatch = value && typeof value === 'object'
      ? settingsMismatch(stored?.[key], value, name)
      : stored?.[key] !== value && `${name} ${stored?.[key] ?? 'none'} (expected ${value})`;
    if (mismatch) return mismatch;
  }
  return null;
}

// The agent's own tools by name, so a re-run updates them instead of
// leaving stale copies behind.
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
    pronunciation_dictionaries: (cc.tts?.pronunciation_dictionary_locators || [])
      .map((l) => `${l?.pronunciation_dictionary_id} ${l?.version_id}`),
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
 * @param {?{ rules: object[] }} [opts.pronunciation]  the pronunciation
 *   file; without it the agent's dictionaries are left as they are
 * @param {Function} opts.request  createClient's request
 * @returns {Promise<{ agentId, toolIds, secretId, secretCreated, pronunciationId,
 *   pronunciationCreated, pronunciationChanged, created, summary, warnings }>}
 */
async function applyAgent({ config, tools, agentId = null, toolIds = {}, llmSecret = null, pronunciation = null, request }) {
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
  const rules = pronunciation ? checkRules(pronunciation) : null;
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
  const warnings = [];
  let dictionary = null;
  if (rules) {
    try {
      dictionary = await applyPronunciation(request, rules);
    } catch (err) {
      // The dictionary is a second line for the name's stress (the call
      // block marks it when the caller is Ivan): a key without its
      // permission must not hold back the rest of the agent.
      if (err?.status !== 401 && err?.status !== 403) throw err;
      warnings.push(`pronunciation dictionary skipped: ElevenLabs answered HTTP ${err.status} (the key lacks the pronunciation dictionary permission).`
        + ' The voice reads Ivan\'s name from the stress mark the call block adds for him alone; give the key that permission and run again.');
    }
  }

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
  if (dictionary) {
    body.conversation_config.tts = {
      ...body.conversation_config.tts,
      pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: dictionary.id, version_id: dictionary.versionId }],
    };
  }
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
  const events = stored?.conversation_config?.conversation?.client_events;
  if (Array.isArray(events)) {
    const missing = CLIENT_EVENTS.filter((event) => !events.includes(event));
    if (missing.length) {
      await request('PATCH', agentPath(agent), { conversation_config: { conversation: { client_events: [...events, ...missing] } } });
      stored = await request('GET', agentPath(agent));
      const kept = stored?.conversation_config?.conversation?.client_events || [];
      const lost = CLIENT_EVENTS.filter((event) => !kept.includes(event));
      if (lost.length) throw new Error(`Agent ${agent} does not send the client events a call needs: ${lost.join(', ')}.`);
    }
  } else {
    warnings.push(`ElevenLabs did not report client_events; check in the dashboard that ${CLIENT_EVENTS.join(', ')} are sent to the client.`);
  }

  // Only the caller ends a call. agent.json clears end_call with null (a
  // PATCH merges, so leaving it out would keep an agent's earlier one).
  if (stored?.conversation_config?.agent?.prompt?.built_in_tools?.end_call) {
    throw new Error(`ElevenLabs kept the end_call tool on agent ${agent}: only the caller ends a call. Remove it in the dashboard and run again.`);
  }

  const turnMismatch = settingsMismatch(stored?.conversation_config?.turn, config.conversation_config?.turn);
  if (turnMismatch) throw new Error(`Agent ${agent} does not keep the turn settings as sent: ${turnMismatch}.`);
  // A model ElevenLabs does not take for this agent may be kept as it was
  // rather than refused.
  const voiceMismatch = settingsMismatch(stored?.conversation_config?.tts, config.conversation_config?.tts);
  if (voiceMismatch) throw new Error(`Agent ${agent} does not keep the voice as sent: ${voiceMismatch}.`);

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

  if (dictionary) {
    const locators = stored?.conversation_config?.tts?.pronunciation_dictionary_locators || [];
    if (!locators.some((l) => l?.pronunciation_dictionary_id === dictionary.id && l?.version_id === dictionary.versionId)) {
      throw new Error(`Agent ${agent} does not read with pronunciation dictionary ${dictionary.id} version ${dictionary.versionId}.`);
    }
    const storedDictionary = await request('GET', dictionaryPath(dictionary.id));
    const mismatch = storedDictionary?.latest_version_id !== dictionary.versionId
      ? `latest_version_id ${storedDictionary?.latest_version_id ?? 'none'} (expected ${dictionary.versionId})`
      : rulesMismatch(storedDictionary, rules);
    if (mismatch) throw new Error(`Pronunciation dictionary ${dictionary.id} does not keep the rules as sent: ${mismatch}.`);
  }

  return {
    agentId: agent, toolIds: ids, secretId: secret?.secretId ?? null, secretCreated: secret?.created ?? false,
    pronunciationId: dictionary?.id ?? null, pronunciationCreated: dictionary?.created ?? false,
    pronunciationChanged: dictionary?.changed ?? false,
    created: agentId === null, summary: summarize(stored, storedTools), warnings,
  };
}

function parseArgs(argv) {
  const root = path.join(__dirname, '..', 'voice-call');
  const args = {
    config: path.join(root, 'agent.json'), tools: [], pronunciation: path.join(root, 'pronunciation.json'),
    agentId: null, toolIds: {}, keyFile: null, llmSecretFile: null, noDictionary: false, dryRun: false,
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
    else if (a === '--pronunciation') args.pronunciation = argv[++i];
    else if (a === '--no-pronunciation-dictionary') args.noDictionary = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (args.tools.length === 0) args.tools = TOOL_FILES.map((f) => path.join(root, f));
  return args;
}

async function main(argv = process.argv.slice(2), { fetchImpl, log = console.log } = {}) {
  const args = parseArgs(argv);
  const config = JSON.parse(fs.readFileSync(args.config, 'utf8'));
  const tools = args.tools.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  const pronunciation = args.noDictionary ? null : JSON.parse(fs.readFileSync(args.pronunciation, 'utf8'));
  if (pronunciation) checkRules(pronunciation);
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
    const dictionaryStep = pronunciation
      ? `POST ${API}/v1/pronunciation-dictionaries/<id of ${PRONUNCIATION_NAME}>/set-rules, or POST ${API}/v1/pronunciation-dictionaries/add-from-rules if it does not exist\n${JSON.stringify(pronunciation, null, 2)}\n`
      : '';
    if (pronunciation) {
      body.conversation_config.tts = {
        ...body.conversation_config.tts,
        pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: `<${PRONUNCIATION_NAME} id>`, version_id: '<its new version id>' }],
      };
    }
    log(`Dry run, nothing sent.\n${steps.join('\n')}\n${secretStep}${dictionaryStep}${agentStep}\n${JSON.stringify(body, null, 2)}`);
    return null;
  }
  if (!args.keyFile) throw new Error('--key-file is required (an ElevenLabs key with ElevenAgents write)');
  const llmSecret = customLlmOf(config) ? readOrCreateLlmSecret(args.llmSecretFile) : null;
  const request = createClient({ apiKey: readKey(args.keyFile), fetchImpl, hidden: [llmSecret] });
  if (!pronunciation) log('Warning: pronunciation dictionary skipped (--no-pronunciation-dictionary): the voice reads Ivan\'s name from the stress mark the call block adds for him alone.');
  const result = await applyAgent({ config, tools, agentId: args.agentId, toolIds: args.toolIds, llmSecret, pronunciation, request });
  const attached = Object.entries(result.toolIds).map(([name, id]) => `${name} ${id}`).join(', ');
  log(`${result.created ? 'Created' : 'Updated'} agent ${result.agentId} with tools ${attached}`
    + `${result.secretId ? ` and custom-LLM secret ${result.secretId} (${result.secretCreated ? 'created' : 'updated'})` : ''}`
    + `${result.pronunciationId ? `, pronunciation dictionary ${result.pronunciationId} (${result.pronunciationCreated ? 'created' : result.pronunciationChanged ? 'new version' : 'unchanged'})` : ''}. ElevenLabs now stores:`);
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

module.exports = { applyAgent, createClient, summarize, main, readOrCreateLlmSecret, LLM_SECRET_NAME, PRONUNCIATION_NAME };
