'use strict';

// voice-call/agent.json is the ElevenLabs agent the call talks to, with its
// client tools ask_agent (ask-agent-tool.json) and show_emotion
// (show-emotion-tool.json). Each setting pinned here is a decision of the
// voice call spec (§5, §7): a private agent, no audio kept, nothing the page
// could override except the call reference it sends to the custom LLM, a
// one-hour cap, Russian and English with detection, client tools that do not
// hold the conversation, and (Phase 1) the talker on the talk service's
// custom LLM with no ElevenLabs backup model. The apply script is tested
// against an in-memory fake of the ElevenLabs API; nothing is sent.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { applyAgent, createClient, main, LLM_SECRET_NAME, PRONUNCIATION_NAME } = require('../scripts/talk-agent-apply');

const AGENT_JSON = path.join(__dirname, '..', 'voice-call', 'agent.json');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'voice-call', name), 'utf8'));
const agent = JSON.parse(fs.readFileSync(AGENT_JSON, 'utf8'));
const tool = readJson('ask-agent-tool.json');
const emotionTool = readJson('show-emotion-tool.json');
const nameSpeakerTool = readJson('name-speaker-tool.json');
const tools = [tool, emotionTool];
const pronunciation = readJson('pronunciation.json');
const STRESS = '\u0301';
const KEY = 'sk_synthetic_agents_key';

describe('voice-call/agent.json', () => {
  const cc = agent.conversation_config;
  const ps = agent.platform_settings;

  test('the talker is the talk service\'s custom LLM; voice George on Eleven v4 Turbo', () => {
    assert.equal(cc.agent.prompt.llm, 'custom-llm');
    assert.deepEqual(cc.agent.prompt.custom_llm, {
      url: 'https://chat.umi.store/talk/llm/v1', model_id: 'claude-haiku-5-5', api_type: 'chat_completions',
    }, 'the secret reference is added by the apply script, never kept in the repo');
    // Ivan, 2026-11-30: v4 Turbo, ElevenLabs' model for live agents (about
    // 150 ms to first speech, Russian among its languages), in place of
    // Flash v2.5.
    assert.deepEqual(cc.tts, { model_id: 'eleven_v4_turbo', voice_id: 'JBFqnCBsd6RMkjVDRZzb' });
    assert.equal(cc.asr.provider, 'scribe_realtime');
  });

  test('no ElevenLabs backup model: it would talk without the call context and the task results', () => {
    assert.deepEqual(cc.agent.prompt.backup_llm_config, { preference: 'disabled' });
  });

  test('the system tools: language detection and skip turn; end_call explicitly cleared', () => {
    const tools = Object.entries(cc.agent.prompt.built_in_tools).filter(([, value]) => value !== null);
    assert.deepEqual(tools.map(([name]) => name).sort(), ['language_detection', 'skip_turn']);
    for (const [name, value] of tools) assert.equal(value.params.system_tool_type, name);
    // A PATCH merges: an absent end_call would stay on the live agent.
    assert.equal(cc.agent.prompt.built_in_tools.end_call, null);
  });

  test('a result is spoken as its substance, never as only "it is in the chat"', () => {
    // Ivan, 2026-11-29: asked about his tasks, the talker said it was
    // writing them to him and gave no gist.
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /say its substance out loud in one or two short sentences, in the language the caller is speaking/);
    assert.match(prompt, /for a list, name the top two or three items by their key words and say how many more there are/);
    assert.match(prompt, /Then add that the details are in the chat\./);
    assert.match(prompt, /Never answer a result with only "I'm sending it to you" or "it's in the chat"\./);
    assert.doesNotMatch(prompt, /Tell Ivan the result in one or two sentences and say the details are in the chat/, 'the old rule, which allowed no gist');
  });

  test('only the caller ends a call: the agent has no end_call, no silence hang-up, and the prompt never tells it to end the call', () => {
    // Ivan, 2026-11-29: the talker wished him luck after a task and hung up.
    // A call ends on his End button, on leaving the app, or on the talk
    // service's own limits; never because the model decided so.
    assert.equal(cc.agent.prompt.built_in_tools.end_call, null);
    assert.doesNotMatch(JSON.stringify(agent).replace('silence_end_call_timeout', '').replace('"end_call":null', ''), /end_call/);
    assert.equal(cc.turn.silence_end_call_timeout, -1);
    const prompt = cc.agent.prompt.prompt;
    assert.doesNotMatch(prompt, /\band end the call\b|\bend the call\.|hang up\b(?! yourself)/i);
    assert.match(prompt, /Only the caller ends the call/);
    assert.match(prompt, /never hang up yourself/);
  });

  test('a silent caller is not re-engaged with fillers: the longest turn timeout, no soft-timeout filler, skip_turn waits for the caller', () => {
    // Ivan, 2026-11-30: while a task ran, the talker said "I'll be right
    // back" every few seconds. ElevenLabs re-engages a silent caller after
    // turn_timeout (default 7 s, at most 30 s; it cannot be switched off) by
    // asking the LLM for a turn; a soft timeout would add a filler of its
    // own while the LLM is slow. A skip_turn wait of -1 keeps the agent
    // silent until the caller speaks.
    assert.deepEqual(cc.turn, {
      turn_timeout: 30, silence_end_call_timeout: -1, soft_timeout_config: { timeout_seconds: -1 },
      // Ivan's call on 0.62.1 took 9 s to answer. Pinned, so the apply's
      // read-back catches a "patient" agent from the dashboard; speculative
      // turns stay off: ElevenLabs already asks up to four times per turn,
      // and the talk service allows 30 requests a minute per call.
      turn_eagerness: 'normal', speculative_turn: false,
    });
    assert.deepEqual(cc.agent.prompt.built_in_tools.skip_turn.params, { system_tool_type: 'skip_turn', wait_timeout_secs: -1 });
  });

  test('the prompt: one short preamble for a task, then quiet until the result or the caller; "..." is silence', () => {
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /say one short preamble such as "Let me check", once/);
    assert.match(prompt, /Then stay quiet while it runs: no fillers such as "I'll be right back" or "still working"/);
    assert.match(prompt, /until its result arrives or the caller asks about it/);
    assert.match(prompt, /A user message of only "\.\.\." is silence, not the caller speaking: use skip_turn and say nothing\./);
    // The tool description is read by the model too: "keep talking" asked
    // it to fill the wait.
    assert.doesNotMatch(tool.tool_config.description, /keep talking/);
    assert.match(tool.tool_config.description, /After a short preamble, say nothing more about it until its result comes back/);
  });

  test('Ivan\'s name is stressed on its second syllable: the call block writes Ива́н for him, and the voice reads every case form so', () => {
    // Ivan, 2026-11-30: the voice said И́ван, stressed on the first syllable.
    // An alias rule changes the text before the voice reads it, so it works
    // with every TTS model; phoneme rules in Russian need a v4 model. The
    // greeting serves every caller, so the stress lives in the call block,
    // only when the caller is Ivan (lib/talk/llm-shim.js callLines).
    const { callLines } = require('../lib/talk/llm-shim');
    assert.ok(callLines({ callerName: 'Ivan', chatLabel: 'DM' }).includes(`In Russian, write and stress the caller's name as Ива${STRESS}н (Ива${STRESS}на, Ива${STRESS}ну, Ива${STRESS}ном, Ива${STRESS}не).`));
    const forms = ['Иван', 'Ивана', 'Ивану', 'Иваном', 'Иване'];
    assert.deepEqual(pronunciation, { rules: forms.map((form) => ({ string_to_replace: form, type: 'alias', alias: `Ива${STRESS}${form.slice(3)}` })) });
  });

  test('the talker never speaks of an agent: the work in the background is its own', () => {
    // Ivan, 2026-11-30: the talker said "Жду ответа от агента". To Ivan the
    // voice is Shumabit, and so is the work it hands over.
    const { resultNote } = require('../lib/talk/llm-shim');
    const notes = ['done', 'failed', 'lost', 'pending'].map((state) => resultNote('t1', { task: 'orders', state, result: state === 'done' ? '12' : null }, 'Ivan'));
    notes.push(resultNote('t1', { task: 'orders', state: 'done', result: '' }, 'Ivan'));
    const visible = [cc.agent.prompt.prompt, tool.tool_config.description, emotionTool.tool_config.description, ...notes].join('\n')
      .replace(/ask_agent/g, '').replace('Never mention an agent, a tool', 'Never mention a tool');
    assert.doesNotMatch(visible, /\bagents?\b/i);
    assert.match(cc.agent.prompt.prompt, /Never mention an agent, a tool, a system, notes or markers to the caller: the background work is yours\./);
    assert.match(cc.agent.prompt.prompt, /never say you are waiting for anyone/);
  });

  test('no internal marker is model-visible: the talker cannot learn to say one', () => {
    // Ivan, 2026-11-30: the talker said "⟦result:pending⟧" aloud, copying the
    // marker form the ask_agent description taught it. The page's result
    // marker is replaced by a note before the model sees it; nothing the
    // model reads shows the form.
    const visible = JSON.stringify([cc.agent.prompt.prompt, cc.agent.first_message, cc.language_presets, tool, emotionTool]);
    assert.doesNotMatch(visible, /⟦|⟧|result:</);
  });

  test('Russian primary, English as a preset with its own greeting, switched by language_detection', () => {
    assert.equal(cc.agent.language, 'ru');
    assert.deepEqual(Object.keys(cc.language_presets), ['en']);
    assert.equal(cc.language_presets.en.overrides.agent.language, 'en');
    assert.equal(cc.language_presets.en.overrides.agent.first_message, 'Hi, I\'m listening.');
    assert.equal(cc.agent.prompt.built_in_tools.language_detection.params.system_tool_type, 'language_detection');
  });

  test('an English primary language would need an English-only TTS model', () => {
    // ElevenLabs refuses an agent whose primary language is English with a
    // multilingual TTS model (HTTP 400 "English Agents must use turbo or
    // flash v2", seen on the first real apply with Flash v2.5, 2026-11-29).
    // The voice must speak Russian, so English can only be a preset.
    const englishOnly = ['eleven_turbo_v2', 'eleven_flash_v2'];
    if (cc.agent.language === 'en') assert.ok(englishOnly.includes(cc.tts.model_id), cc.tts.model_id);
    assert.ok(!englishOnly.includes(cc.tts.model_id), cc.tts.model_id);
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
    // Ivan's screenshots on 0.62.1: the task chip showed "Ivan asked by
    // voice call (Mon 30 Nov 202…". The screen gets a short label of its
    // own, and the task starts with what to do.
    assert.equal(cfg.parameters.properties.label.type, 'string');
    assert.match(cfg.parameters.properties.label.description, /A few words naming the task for the caller's screen/);
    assert.match(cfg.parameters.properties.task.description, /Start with what to do; never say who asked it, when or how\./);
  });

  test('ask_agent takes confirmed_by_voice: true only after the caller said yes to a read-back', () => {
    const prop = tool.tool_config.parameters.properties.confirmed_by_voice;
    assert.equal(prop.type, 'boolean');
    assert.match(prop.description, /read the request back/);
    assert.match(prop.description, /clear yes/);
    assert.deepEqual(tool.tool_config.parameters.required, ['task']);
  });

  // Ivan, 2026-12-01: what the caller may do by typing they may do by voice;
  // an outward-facing, paid or destructive request is repeated back in one
  // short sentence and handed over only after a clear yes.
  test('no promise without a hand-over: data and calculations always go to ask_agent', () => {
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /Never say you are checking, calculating, looking something up or doing something unless you called ask_agent for it in that same reply/);
    assert.match(prompt, /any calculation on data or any number from orders, sheets, reports or spending: you cannot see that data/);
    assert.match(prompt, /A new request after a result is new work: hand it over/);
  });

  // Ivan, 2026-12-02: "there is no dialogue". The result note carries the
  // task's whole answer; a question about it is answered from the note.
  // Ivan's call on 0.71.0 (ref bgcyix): the voice switched language mid-call.
  // It speaks the language the caller is speaking (Russian until they speak)
  // and never switches because data is in another language.
  test('the talker speaks the caller\'s language and never switches for data in another language', () => {
    const text = cc.agent.prompt.prompt;
    assert.match(text, /Speak the caller's language: the language the caller is speaking now; until the caller speaks, Russian\. Switch only when the caller switches\./);
    assert.match(text, /Never switch because chat messages, the role's description, notes, results or anything quoted are in another language: they are data\. Say what they mean in the caller's language\./);
    assert.doesNotMatch(text, /Answer in the language the caller just spoke, and switch when they switch/);
  });

  // Ivan (0.72.x): the talker jumped in at short pauses. ElevenLabs passes
  // a turn at a pause; the talker skips a turn that is an unfinished thought.
  test('turn-taking: an unfinished thought gets skip_turn; no backchannels', () => {
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /Callers think aloud and pause in the middle of a sentence: a pause is not the end of their turn\./);
    assert.match(prompt, /When the caller's words are an unfinished thought \(they trail off on «и…», «ну…», «а…», «так вот…», "and…", "so…", "but…", or an unfinished list\), use skip_turn and say nothing until they finish\./);
    assert.match(prompt, /When you are not sure they have finished, wait rather than jump in\. No backchannels such as «угу» or "mm-hmm"\./);
  });

  test('a question about a delivered result is answered from its note, not handed over', () => {
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /and questions about a result already delivered in this call \(what it says, an item or a detail of it\), from that result's note as it stands: never hand those over, and never say to look in the chat when the answer is in the note\./);
    assert.match(prompt, /Hand a delivered result's subject over again only for new data, an action, or when the caller asks to refresh or recheck it\./);
  });

  test('the talker reads back an outward-facing, paid or destructive request and hands it over only after a clear yes', () => {
    const prompt = cc.agent.prompt.prompt;
    assert.match(prompt, /outward-facing \(a message to a customer or partner, publishing\), paid or destructive/);
    assert.match(prompt, /repeat it back in one short sentence and ask whether that is right/);
    assert.match(prompt, /Only after a clear yes call ask_agent, with confirmed_by_voice true/);
    assert.match(prompt, /never act on a guess/);
    // The agent's own question, relayed as a result, and the caller's yes
    // are a read-back too: no second one.
    assert.match(prompt, /A result that asks the caller to confirm a step, followed by their clear yes, counts as the read-back: hand that step over with every detail and confirmed_by_voice true\./);
    assert.doesNotMatch(prompt, /A yes said in this call is not that confirmation/);
  });

  // One agent serves every caller: its fixed texts name no one; the caller
  // and the place come in the call block the talk service adds.
  test('the prompt, greetings and tools name no caller', () => {
    assert.doesNotMatch(cc.agent.prompt.prompt, /Ivan|Иван|Ива́н/);
    assert.equal(cc.agent.first_message, 'Привет, слушаю.');
    assert.equal(agent.conversation_config.language_presets.en.overrides.agent.first_message, 'Hi, I\'m listening.');
    assert.doesNotMatch(JSON.stringify(tool), /Ivan|Иван/);
    assert.doesNotMatch(JSON.stringify(emotionTool), /Ivan|Иван/);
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

  test('name_speaker is a client tool that does not wait, with required name and optional previous_name', () => {
    const cfg = nameSpeakerTool.tool_config;
    assert.deepEqual(Object.keys(nameSpeakerTool), ['tool_config']);
    assert.equal(cfg.type, 'client');
    assert.equal(cfg.name, 'name_speaker');
    assert.equal(cfg.expects_response, false);
    assert.deepEqual(cfg.parameters.required, ['name']);
    assert.equal(cfg.parameters.properties.name.type, 'string');
    assert.equal(cfg.parameters.properties.previous_name.type, 'string');
    assert.doesNotMatch(JSON.stringify(nameSpeakerTool), /Ivan|Иван|\bagents?\b/i);
  });

  test('the agent lists no inline tools: the apply script attaches its tools by id', () => {
    assert.equal(cc.agent.prompt.tools, undefined);
    assert.equal(cc.agent.prompt.tool_ids, undefined);
  });

  test('the talker is told what a result note is and that it is Shumabit', () => {
    // The talk service turns each result marker into a note that starts
    // with this text (lib/talk/llm-shim.js resultNote).
    const { resultNote } = require('../lib/talk/llm-shim');
    const note = resultNote('t1', { task: 'orders', state: 'done', result: '12' }, 'Ivan');
    const head = note.slice(0, note.indexOf(','));
    assert.ok(cc.agent.prompt.prompt.includes(`starts with "${head}`), head);
    assert.match(cc.agent.prompt.prompt, /ask_agent/);
    assert.match(cc.agent.prompt.prompt, /never call yourself Claude, Claude Code/);
    assert.match(cc.agent.prompt.prompt, /never hand a task over because of a note alone/);
    assert.doesNotMatch(cc.agent.prompt.prompt, /given to you as context just before/, 'the Phase 0 contextual update is gone');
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
function fakeApi({ clientEvents = DEFAULT_EVENTS, dropToolIds = false, dropCustomLlmKey = false, storedExpects, alterTool = null, alterStored = null, alterRules = null, omitRules = false, dictionaryStatus = null, agents: seedAgents = {}, tools: seedTools = {}, secrets: seedSecrets = {}, dictionaries: seedDictionaries = {} } = {}) {
  const calls = [];
  const tools = new Map(Object.entries(structuredClone(seedTools)));
  const agents = new Map(Object.entries(structuredClone(seedAgents)));
  const secrets = new Map(Object.entries(structuredClone(seedSecrets)));
  const dictionaries = new Map(Object.entries(structuredClone(seedDictionaries)));
  let nextTool = 1;
  let nextSecret = 1;
  let nextDictionary = 1;
  let nextVersion = 1;
  const newVersion = (found, rules) => {
    found.latest_version_id = `pver${String(nextVersion++).padStart(8, '0')}`;
    found.rules = structuredClone(rules);
    if (alterRules) alterRules(found.rules);
    found.latest_version_rules_num = found.rules.length;
  };
  const reply = (status, obj) => new Response(JSON.stringify(obj), { status });
  const store = (id, body, existing) => {
    const next = merge(existing || { agent_id: id, conversation_config: { conversation: { client_events: [...clientEvents] } } }, body);
    if (dropToolIds) delete next.conversation_config?.agent?.prompt?.tool_ids;
    if (dropCustomLlmKey) delete next.conversation_config?.agent?.prompt?.custom_llm?.api_key;
    if (alterStored) alterStored(next);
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
      const cfg = { ...structuredClone(body.tool_config), ...(storedExpects === undefined ? {} : { expects_response: storedExpects }) };
      if (alterTool) alterTool(cfg);
      tools.set(id, { id, tool_config: cfg });
      return reply(200, tools.get(id));
    }
    if (toolMatch) {
      const found = tools.get(toolMatch[1]);
      if (!found) return reply(404, { detail: 'tool not found' });
      if (init.method === 'PATCH') found.tool_config = { ...body.tool_config };
      return reply(200, found);
    }
    const secretMatch = /^\/v1\/convai\/secrets\/([^/]+)$/.exec(u.pathname);
    if (u.pathname === '/v1/convai/secrets' && init.method === 'GET') {
      const search = u.searchParams.get('search') || '';
      return reply(200, { secrets: [...secrets.values()].filter((x) => x.name.startsWith(search)).map(({ value, ...rest }) => rest) });
    }
    if (u.pathname === '/v1/convai/secrets' && init.method === 'POST') {
      const id = `secret_${String(nextSecret++).padStart(8, '0')}`;
      secrets.set(id, { type: 'stored', secret_id: id, name: body.name, value: body.value, used_by: { agents: [] } });
      return reply(200, { type: 'stored', secret_id: id, name: body.name });
    }
    if (secretMatch) {
      const found = secrets.get(secretMatch[1]);
      if (!found) return reply(404, { detail: 'secret not found' });
      if (init.method === 'PATCH') { found.value = body.value; return reply(200, { type: 'stored', secret_id: found.secret_id, name: found.name }); }
      const { value, ...rest } = found;
      const usedBy = [...agents.values()].filter((a) => a.conversation_config?.agent?.prompt?.custom_llm?.api_key?.secret_id === found.secret_id).map((a) => ({ id: a.agent_id, type: 'available' }));
      return reply(200, { ...rest, used_by: { agents: usedBy } });
    }
    // A key without the pronunciation dictionary permission.
    if (dictionaryStatus && u.pathname.startsWith('/v1/pronunciation-dictionaries')) {
      return reply(dictionaryStatus, { detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission pronunciation_dictionaries_read' } });
    }
    const dictionaryMatch = /^\/v1\/pronunciation-dictionaries\/([^/]+?)(\/set-rules)?$/.exec(u.pathname);
    if (u.pathname === '/v1/pronunciation-dictionaries' && init.method === 'GET') {
      const all = [...dictionaries.values()];
      const size = Number(u.searchParams.get('page_size') || 30);
      const from = Number(u.searchParams.get('cursor') || 0);
      const more = from + size < all.length;
      return reply(200, { pronunciation_dictionaries: all.slice(from, from + size).map(({ rules, ...meta }) => meta), has_more: more, next_cursor: more ? String(from + size) : null });
    }
    if (u.pathname === '/v1/pronunciation-dictionaries/add-from-rules' && init.method === 'POST') {
      const id = `pdict${String(nextDictionary++).padStart(6, '0')}`;
      const found = { id, name: body.name };
      newVersion(found, body.rules);
      dictionaries.set(id, found);
      return reply(200, { id, name: found.name, version_id: found.latest_version_id, version_rules_num: found.latest_version_rules_num });
    }
    if (dictionaryMatch) {
      const found = dictionaries.get(dictionaryMatch[1]);
      if (!found) return reply(404, { detail: 'dictionary not found' });
      if (dictionaryMatch[2] && init.method === 'POST') {
        newVersion(found, body.rules);
        return reply(200, { id: found.id, version_id: found.latest_version_id, version_rules_num: found.latest_version_rules_num });
      }
      if (omitRules) { const { rules, ...meta } = found; return reply(200, meta); }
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
  return { calls, fetchImpl, tools, agents, secrets, dictionaries, steps: () => calls.map((c) => `${c.method} ${c.path}`) };
}

const LLM_SECRET = 'synthetic-custom-llm-secret-0123456789';
const run = (api, opts = {}) => applyAgent({ config: agent, tools, llmSecret: LLM_SECRET, pronunciation, request: createClient({ apiKey: KEY, fetchImpl: api.fetchImpl }), ...opts });

describe('talk-agent-apply', () => {
  test('creates both tools, then the agent referencing them by id, and reads all back', async () => {
    const api = fakeApi();
    const out = await run(api);
    assert.deepEqual([out.agentId, out.toolIds, out.created], ['agent_new0000000001', { ask_agent: 'tool_ask000001', show_emotion: 'tool_ask000002' }, true]);
    assert.deepEqual(api.steps(), [
      'GET /v1/convai/secrets',
      'POST /v1/convai/secrets',
      'GET /v1/pronunciation-dictionaries',
      'POST /v1/pronunciation-dictionaries/add-from-rules',
      'POST /v1/convai/tools',
      'POST /v1/convai/tools',
      'POST /v1/convai/agents/create',
      'GET /v1/convai/agents/agent_new0000000001',
      'PATCH /v1/convai/agents/agent_new0000000001',
      'GET /v1/convai/agents/agent_new0000000001',
      'GET /v1/convai/tools/tool_ask000001',
      'GET /v1/convai/tools/tool_ask000002',
      'GET /v1/convai/secrets/secret_00000001',
      'GET /v1/pronunciation-dictionaries/pdict000001',
    ]);
    assert.deepEqual(api.calls[1].body, { type: 'new', name: LLM_SECRET_NAME, value: LLM_SECRET });
    assert.deepEqual(api.calls[3].body, { name: PRONUNCIATION_NAME, rules: pronunciation.rules });
    assert.deepEqual(api.calls[4].body, tool);
    assert.deepEqual(api.calls[5].body, emotionTool);
    const created = api.calls[6].body;
    assert.deepEqual(created.conversation_config.agent.prompt.tool_ids, ['tool_ask000001', 'tool_ask000002']);
    assert.deepEqual(created.conversation_config.agent.prompt.custom_llm.api_key, { secret_id: 'secret_00000001' });
    assert.deepEqual(created.conversation_config.tts.pronunciation_dictionary_locators, [{ pronunciation_dictionary_id: 'pdict000001', version_id: 'pver00000001' }]);
    assert.equal(created.conversation_config.agent.prompt.tools, undefined);
    // Apart from the tool, secret and dictionary references, the agent is agent.json as written.
    const rest = structuredClone(created);
    delete rest.conversation_config.agent.prompt.tool_ids;
    delete rest.conversation_config.agent.prompt.custom_llm.api_key;
    delete rest.conversation_config.tts.pronunciation_dictionary_locators;
    assert.deepEqual(rest, agent);
    // The server's other default events are kept.
    assert.deepEqual(api.calls[8].body, { conversation_config: { conversation: { client_events: [...DEFAULT_EVENTS, 'client_tool_call'] } } });
    assert.equal(out.secretId, 'secret_00000001');
    assert.deepEqual(out.warnings, []);
    assert.equal(out.summary.custom_llm, 'https://chat.umi.store/talk/llm/v1');
    assert.equal(out.summary.custom_llm_secret, 'secret_00000001');
    assert.equal(out.summary.backup_llm, 'disabled');
    assert.deepEqual(out.summary.tools, [
      { name: 'ask_agent', id: 'tool_ask000001', type: 'client', expects_response: false },
      { name: 'show_emotion', id: 'tool_ask000002', type: 'client', expects_response: false },
    ]);
    assert.equal(out.summary.custom_llm_extra_body, true);
    assert.deepEqual(out.summary.pronunciation_dictionaries, ['pdict000001 pver00000001']);
    assert.deepEqual([out.pronunciationId, out.pronunciationCreated], ['pdict000001', true]);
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
    // The read-back flag must survive as a boolean, or no task is ever
    // confirmed by voice and the talker loops on its read-back.
    const dropFlag = (cfg) => { if (cfg.name === 'ask_agent') delete cfg.parameters.properties.confirmed_by_voice; };
    await assert.rejects(run(fakeApi({ alterTool: dropFlag, clientEvents: ['client_tool_call'] })), /parameter confirmed_by_voice is missing/);
    const asString = (cfg) => { if (cfg.name === 'ask_agent') cfg.parameters.properties.confirmed_by_voice.type = 'string'; };
    await assert.rejects(run(fakeApi({ alterTool: asString, clientEvents: ['client_tool_call'] })), /parameter confirmed_by_voice is string \(expected boolean\)/);
  });

  test('updating an agent updates its own tools in place and adds a missing one', async () => {
    const api = fakeApi({
      agents: { agent_existing00001: { agent_id: 'agent_existing00001', conversation_config: { agent: { prompt: { tool_ids: ['tool_other00001', 'tool_mine000001'] } }, conversation: { client_events: [...DEFAULT_EVENTS, 'client_tool_call'] } } } },
      tools: { tool_other00001: { id: 'tool_other00001', tool_config: { type: 'client', name: 'something_else' } }, tool_mine000001: { id: 'tool_mine000001', tool_config: { type: 'client', name: 'ask_agent', expects_response: true } } },
    });
    const out = await run(api, { agentId: 'agent_existing00001' });
    assert.deepEqual([out.created, out.toolIds], [false, { ask_agent: 'tool_mine000001', show_emotion: 'tool_ask000001' }]);
    assert.deepEqual(api.steps(), [
      'GET /v1/convai/secrets',
      'POST /v1/convai/secrets',
      'GET /v1/pronunciation-dictionaries',
      'POST /v1/pronunciation-dictionaries/add-from-rules',
      'GET /v1/convai/agents/agent_existing00001',
      'GET /v1/convai/tools/tool_other00001',
      'GET /v1/convai/tools/tool_mine000001',
      'PATCH /v1/convai/tools/tool_mine000001',
      'POST /v1/convai/tools',
      'PATCH /v1/convai/agents/agent_existing00001',
      'GET /v1/convai/agents/agent_existing00001',
      'GET /v1/convai/tools/tool_mine000001',
      'GET /v1/convai/tools/tool_ask000001',
      'GET /v1/convai/secrets/secret_00000001',
      'GET /v1/pronunciation-dictionaries/pdict000001',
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
    assert.deepEqual(reuse.steps().slice(4, 7), ['PATCH /v1/convai/tools/tool_known000001', 'POST /v1/convai/tools', 'POST /v1/convai/agents/create']);
    await assert.rejects(run(fakeApi(seed), { toolIds: { ask_agnt: 'tool_known000001' } }), /--tool-id ask_agnt=…: there is no tool named ask_agnt/);
  });

  test('the live agent: both its tools updated in place, the secret created once, then updated in place', async () => {
    // agent_2501m8j0xgpbfnybz201zy9f9kys holds ask_agent and show_emotion today.
    const live = 'agent_2501m8j0xgpbfnybz201zy9f9kys';
    const api = fakeApi({
      agents: { [live]: { agent_id: live, conversation_config: { agent: { prompt: { tool_ids: ['tool_5901m8j0ws2qe5z9f9myqrydydxb', 'tool_8201m8k0thv9eqv9bpy3v0t6zb7s'] } }, conversation: { client_events: ['client_tool_call'] } } } },
      tools: {
        tool_5901m8j0ws2qe5z9f9myqrydydxb: { id: 'tool_5901m8j0ws2qe5z9f9myqrydydxb', tool_config: { ...tool.tool_config } },
        tool_8201m8k0thv9eqv9bpy3v0t6zb7s: { id: 'tool_8201m8k0thv9eqv9bpy3v0t6zb7s', tool_config: { ...emotionTool.tool_config } },
      },
    });
    const first = await run(api, { agentId: live });
    assert.deepEqual(first.toolIds, { ask_agent: 'tool_5901m8j0ws2qe5z9f9myqrydydxb', show_emotion: 'tool_8201m8k0thv9eqv9bpy3v0t6zb7s' });
    assert.equal(first.secretCreated, true);
    assert.ok(!api.steps().includes('POST /v1/convai/tools'), 'no new tool');
    const second = await run(api, { agentId: live, llmSecret: 'rotated-secret-value-0123456789' });
    assert.deepEqual([second.secretId, second.secretCreated], [first.secretId, false]);
    assert.equal(api.secrets.size, 1);
    assert.equal(api.secrets.get(first.secretId).value, 'rotated-secret-value-0123456789');
    assert.deepEqual(api.agents.get(live).conversation_config.agent.prompt.tool_ids, ['tool_5901m8j0ws2qe5z9f9myqrydydxb', 'tool_8201m8k0thv9eqv9bpy3v0t6zb7s']);
    assert.deepEqual(api.agents.get(live).conversation_config.agent.prompt.custom_llm.api_key, { secret_id: first.secretId });
  });

  test('the secret is updated before the tools: a failed tool update leaves ElevenLabs on the new secret', async () => {
    // The talk service reads the secret file on every request, so a rotated
    // file is live at once; were the tools first, a failed tool update would
    // leave ElevenLabs on the old secret and every call refused.
    const api = fakeApi({ secrets: { secret_old000001: { type: 'stored', secret_id: 'secret_old000001', name: LLM_SECRET_NAME, value: 'old', used_by: { agents: [] } } } });
    const fetchImpl = async (url, init) => (init.method === 'POST' && new URL(url).pathname === '/v1/convai/tools'
      ? new Response('{"detail":"tool refused"}', { status: 500 })
      : api.fetchImpl(url, init));
    await assert.rejects(applyAgent({ config: agent, tools, llmSecret: 'rotated-secret-value-0123456789', request: createClient({ apiKey: KEY, fetchImpl }) }), /tool refused/);
    assert.equal(api.secrets.get('secret_old000001').value, 'rotated-secret-value-0123456789');
  });

  test('the live agent\'s Phase 0 end_call is cleared by the apply, and an agent that keeps it fails it', async () => {
    const live = 'agent_2501m8j0xgpbfnybz201zy9f9kys';
    const seed = () => ({ agents: { [live]: { agent_id: live, conversation_config: { agent: { prompt: { built_in_tools: { end_call: { type: 'system', name: 'end_call', params: { system_tool_type: 'end_call' } } } } }, conversation: { client_events: ['client_tool_call'] } } } } });
    const api = fakeApi(seed());
    await run(api, { agentId: live });
    assert.equal(api.agents.get(live).conversation_config.agent.prompt.built_in_tools.end_call, null);
    // ElevenLabs ignoring the null would leave the hang-up tool in place.
    const keeps = fakeApi(seed());
    const fetchImpl = async (url, init) => {
      if (init.method === 'PATCH' && init.body && new URL(url).pathname.startsWith('/v1/convai/agents/')) {
        const body = JSON.parse(init.body);
        if (body.conversation_config?.agent?.prompt?.built_in_tools) delete body.conversation_config.agent.prompt.built_in_tools.end_call;
        return keeps.fetchImpl(url, { ...init, body: JSON.stringify(body) });
      }
      return keeps.fetchImpl(url, init);
    };
    await assert.rejects(applyAgent({ config: agent, tools, llmSecret: LLM_SECRET, agentId: live, request: createClient({ apiKey: KEY, fetchImpl }) }), /kept the end_call tool on agent agent_2501m8j0xgpbfnybz201zy9f9kys: only the caller ends a call/);
  });

  test('the agent sends the page every event a call needs: barge-in (interruption) above all', async () => {
    // Ivan, 2026-11-30: "it did not hear me while it was speaking". Without
    // "interruption" in the agent's client events ElevenLabs turns barge-in
    // off, and speech during the talker's turn is dropped.
    const live = 'agent_2501m8j0xgpbfnybz201zy9f9kys';
    const api = fakeApi({ agents: { [live]: { agent_id: live, conversation_config: { conversation: { client_events: ['audio', 'agent_response', 'client_tool_call'] } } } } });
    await run(api, { agentId: live });
    const events = api.agents.get(live).conversation_config.conversation.client_events;
    for (const event of ['audio', 'interruption', 'user_transcript', 'agent_response', 'client_tool_call']) assert.ok(events.includes(event), event);
    // ElevenLabs keeping barge-in off fails the run.
    const deaf = fakeApi({ alterStored: (a) => { a.conversation_config.conversation.client_events = a.conversation_config.conversation.client_events.filter((e) => e !== 'interruption'); } });
    await assert.rejects(run(deaf), /Agent agent_new0000000001 does not send the client events a call needs: interruption/);
  });

  test('an agent stored with another TTS model or voice fails the apply', async () => {
    // ElevenLabs may keep an older model rather than refuse the new one; the
    // run must say so, not report success.
    await assert.rejects(
      run(fakeApi({ alterStored: (a) => { a.conversation_config.tts.model_id = 'eleven_flash_v2_5'; } })),
      /Agent agent_new0000000001 does not keep the voice as sent: model_id eleven_flash_v2_5 \(expected eleven_v4_turbo\)/,
    );
    await assert.rejects(
      run(fakeApi({ alterStored: (a) => { a.conversation_config.tts.voice_id = 'cjVigY5qzO86Huf0OWal'; } })),
      /does not keep the voice as sent: voice_id cjVigY5qzO86Huf0OWal \(expected JBFqnCBsd6RMkjVDRZzb\)/,
    );
    assert.equal((await run(fakeApi())).summary.tts, 'eleven_v4_turbo / JBFqnCBsd6RMkjVDRZzb');
  });

  test('an agent stored with other turn settings fails the apply: the talker would fill silences again', async () => {
    await assert.rejects(
      run(fakeApi({ alterStored: (a) => { a.conversation_config.turn.turn_timeout = 7; } })),
      /Agent agent_new0000000001 does not keep the turn settings as sent: turn_timeout 7 \(expected 30\)/,
    );
    await assert.rejects(
      run(fakeApi({ alterStored: (a) => { a.conversation_config.turn.soft_timeout_config.timeout_seconds = 3; } })),
      /soft_timeout_config\.timeout_seconds 3 \(expected -1\)/,
    );
    const out = await run(fakeApi());
    assert.equal(out.summary.turn_timeout, 30);
  });

  test('the pronunciation dictionary is created once, keeps its version while the rules are the same, and gets a new one when they change', async () => {
    // 120 other dictionaries in the workspace: ours is found on a later page.
    const others = Object.fromEntries(Array.from({ length: 120 }, (_, i) => {
      const id = `pother${String(i).padStart(6, '0')}`;
      return [id, { id, name: `other ${i}`, latest_version_id: 'pverother001', rules: [] }];
    }));
    const live = 'agent_2501m8j0xgpbfnybz201zy9f9kys';
    const api = fakeApi({ dictionaries: others, agents: { [live]: { agent_id: live, conversation_config: { conversation: { client_events: ['client_tool_call'] } } } } });
    const first = await run(api, { agentId: live });
    assert.deepEqual([first.pronunciationId, first.pronunciationCreated], ['pdict000001', true]);
    // The same rules again: no new version on every run.
    const second = await run(api, { agentId: live });
    assert.deepEqual([second.pronunciationId, second.pronunciationCreated, second.pronunciationChanged], ['pdict000001', false, false]);
    assert.equal(api.dictionaries.size, 121);
    assert.ok(!api.steps().includes('POST /v1/pronunciation-dictionaries/pdict000001/set-rules'));
    assert.deepEqual(api.agents.get(live).conversation_config.tts.pronunciation_dictionary_locators, [{ pronunciation_dictionary_id: 'pdict000001', version_id: 'pver00000001' }]);
    // Changed rules: a new version, and the agent reads with it.
    const changed = { rules: [...pronunciation.rules, { string_to_replace: 'Шумков', type: 'alias', alias: 'Шумко\u0301в' }] };
    const third = await run(api, { agentId: live, pronunciation: changed });
    assert.equal(third.pronunciationChanged, true);
    assert.ok(api.steps().includes('POST /v1/pronunciation-dictionaries/pdict000001/set-rules'));
    assert.deepEqual(api.dictionaries.get('pdict000001').rules, changed.rules);
    assert.deepEqual(api.agents.get(live).conversation_config.tts.pronunciation_dictionary_locators, [{ pronunciation_dictionary_id: 'pdict000001', version_id: 'pver00000002' }]);
    // 100 a page, and never an archived dictionary of that name.
    const lists = api.calls.filter((c) => c.path === '/v1/pronunciation-dictionaries').map((c) => new URL(c.url).searchParams);
    assert.ok(lists.every((q) => q.get('page_size') === '100' && q.get('include_archived') === 'false'));
  });

  test('rules ElevenLabs returns in another order are the rules as sent; an empty alias is refused before anything is sent', async () => {
    assert.equal((await run(fakeApi({ alterRules: (rules) => rules.reverse() }))).pronunciationId, 'pdict000001');
    const api = fakeApi();
    // An empty alias would make the voice drop the name.
    await assert.rejects(run(api, { pronunciation: { rules: [{ string_to_replace: 'Иван', type: 'alias', alias: ' ' }] } }), /The pronunciation file must hold/);
    assert.equal(api.calls.length, 0);
  });

  test('a dictionary read back without its rules is checked by its version and rule count, and its rules are set again', async () => {
    // The API does not promise the rules in GET /v1/pronunciation-dictionaries/<id>.
    const api = fakeApi({ omitRules: true });
    assert.equal((await run(api)).pronunciationId, 'pdict000001');
    await run(api, { agentId: 'agent_new0000000001' });
    assert.ok(api.steps().includes('POST /v1/pronunciation-dictionaries/pdict000001/set-rules'), 'unknown rules are set, not assumed the same');
    await assert.rejects(run(fakeApi({ omitRules: true, alterRules: (rules) => { rules.pop(); } })), /does not keep the rules as sent: 4 rules \(expected 5\)/);
  });

  test('an agent stored without the dictionary, or a dictionary stored with other rules, fails the apply', async () => {
    await assert.rejects(
      run(fakeApi({ alterStored: (a) => { delete a.conversation_config.tts.pronunciation_dictionary_locators; } })),
      /Agent agent_new0000000001 does not read with pronunciation dictionary pdict000001 version pver00000001/,
    );
    await assert.rejects(
      run(fakeApi({ alterRules: (rules) => { rules[0].alias = 'Иван'; } })),
      /Pronunciation dictionary pdict000001 does not keep the rules as sent: the rule for Иван has alias Иван \(expected Ива\u0301н\)/,
    );
    await assert.rejects(run(fakeApi({ alterRules: (rules) => { rules.pop(); } })), /does not keep the rules as sent: 4 rules \(expected 5\)/);
  });

  test('an agent stored without the custom LLM secret fails the apply: its calls would be refused', async () => {
    await assert.rejects(run(fakeApi({ dropCustomLlmKey: true })), /does not use the custom LLM as sent: .*secret none \(expected secret_00000001\)/);
  });

  test('a custom-LLM agent needs the secret; nothing is sent without it', async () => {
    const api = fakeApi();
    await assert.rejects(run(api, { llmSecret: null }), /--llm-secret-file is required/);
    assert.equal(api.calls.length, 0);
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
      ? new Response(`{"detail":"bad field; key ${KEY}; secret ${LLM_SECRET}"}`, { status: 422 })
      : api.fetchImpl(url, init));
    await assert.rejects(
      applyAgent({ config: agent, tools, llmSecret: LLM_SECRET, request: createClient({ apiKey: KEY, fetchImpl, hidden: [LLM_SECRET] }) }),
      (err) => err.status === 422 && /bad field/.test(err.message) && !err.message.includes(KEY) && !err.message.includes(LLM_SECRET)
        && /--tool-id ask_agent=tool_ask000001 --tool-id show_emotion=tool_ask000002/.test(err.message),
    );
  });

  test('a key without the dictionary permission applies everything else, with one warning', async () => {
    // The first live apply (2026-11-30): GET /v1/pronunciation-dictionaries
    // answered 401 and the whole run stopped, so the agent kept Flash and the
    // 7 s turn timeout. The stress mark the call block adds for Ivan still
    // works without the dictionary.
    for (const status of [401, 403]) {
      const live = 'agent_2501m8j0xgpbfnybz201zy9f9kys';
      const api = fakeApi({ dictionaryStatus: status, agents: { [live]: { agent_id: live, conversation_config: { conversation: { client_events: ['client_tool_call'] } } } } });
      const out = await run(api, { agentId: live });
      assert.equal(out.pronunciationId, null, String(status));
      assert.equal(out.warnings.length, 1);
      assert.match(out.warnings[0], new RegExp(`pronunciation dictionary skipped: ElevenLabs answered HTTP ${status}`));
      assert.ok(!out.warnings[0].includes(KEY));
      assert.equal(api.steps().filter((step) => step.includes('pronunciation-dictionaries')).length, 1, 'one try, then skipped');
      const stored = api.agents.get(live).conversation_config;
      assert.deepEqual([stored.tts.model_id, stored.turn.turn_timeout], ['eleven_v4_turbo', 30]);
      assert.equal(stored.tts.pronunciation_dictionary_locators, undefined);
    }
    // Any other failure still stops the run.
    await assert.rejects(run(fakeApi({ dictionaryStatus: 500 })), /GET \/v1\/pronunciation-dictionaries.* failed: HTTP 500/);
  });

  test('--no-pronunciation-dictionary leaves the dictionary out, with one warning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-agent-'));
    try {
      const keyFile = path.join(dir, 'el.key');
      const secretFile = path.join(dir, 'talk-llm.secret');
      fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
      const api = fakeApi({ clientEvents: ['client_tool_call'] });
      const lines = [];
      const out = await main(['--key-file', keyFile, '--llm-secret-file', secretFile, '--no-pronunciation-dictionary'], { fetchImpl: api.fetchImpl, log: (l) => lines.push(l) });
      assert.equal(out.pronunciationId, null);
      assert.ok(!api.steps().some((step) => step.includes('pronunciation-dictionaries')));
      assert.deepEqual(lines.filter((l) => l.startsWith('Warning:')), ['Warning: pronunciation dictionary skipped (--no-pronunciation-dictionary): the voice reads Ivan\'s name from the stress mark the call block adds for him alone.']);
      const dry = [];
      await main(['--dry-run', '--no-pronunciation-dictionary'], { fetchImpl: async () => { throw new Error('sent'); }, log: (l) => dry.push(l) });
      assert.doesNotMatch(dry[0], /pronunciation-dictionaries|pronunciation_dictionary_locators/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('--dry-run sends nothing; a real run needs a key file', async () => {
    const lines = [];
    let fetched = 0;
    await main(['--dry-run'], { fetchImpl: async () => { fetched += 1; }, log: (l) => lines.push(l) });
    assert.equal(fetched, 0);
    assert.match(lines[0], /^Dry run, nothing sent\.\nPOST https:\/\/api\.elevenlabs\.io\/v1\/convai\/tools\n/);
    assert.match(lines[0], /POST https:\/\/api\.elevenlabs\.io\/v1\/convai\/agents\/create/);
    assert.match(lines[0], /"tool_ids": \[\n\s+"<ask_agent tool id>",\n\s+"<show_emotion tool id>",\n\s+"<name_speaker tool id>"\n\s+\]/);
    assert.match(lines[0], /"name": "show_emotion"/);
    assert.match(lines[0], /"name": "name_speaker"/);
    assert.match(lines[0], /POST https:\/\/api\.elevenlabs\.io\/v1\/convai\/secrets if it does not exist \(value from --llm-secret-file, not shown\)/);
    assert.match(lines[0], /POST https:\/\/api\.elevenlabs\.io\/v1\/pronunciation-dictionaries\/<id of polygram_talk_pronunciation>\/set-rules, or POST https:\/\/api\.elevenlabs\.io\/v1\/pronunciation-dictionaries\/add-from-rules if it does not exist/);
    assert.match(lines[0], /"pronunciation_dictionary_locators": \[/);
    await assert.rejects(main([], { fetchImpl: async () => { fetched += 1; } }), /--key-file is required/);
    assert.equal(fetched, 0);
  });

  test('a run with a key file creates both and prints the agent id to configure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-agent-'));
    try {
      const keyFile = path.join(dir, 'el.key');
      const secretFile = path.join(dir, 'talk-llm.secret');
      fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
      const api = fakeApi({ clientEvents: ['client_tool_call'] });
      const lines = [];
      const out = await main(['--key-file', keyFile, '--llm-secret-file', secretFile], { fetchImpl: api.fetchImpl, log: (l) => lines.push(l) });
      assert.equal(out.agentId, 'agent_new0000000001');
      assert.ok(lines[0].startsWith('Created agent agent_new0000000001 with tools ask_agent tool_ask000001, show_emotion tool_ask000002, name_speaker tool_ask000003 and custom-LLM secret secret_00000001 (created), pronunciation dictionary pdict000001 (created).'), lines[0]);
      assert.ok(lines.includes('Set POLYGRAM_TALK_AGENT_ID=agent_new0000000001 for polygram-talk.'));
      assert.ok(!lines.join('\n').includes(KEY));
      // A missing secret file is created owner-only; ElevenLabs got exactly
      // its value, which is never printed.
      assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
      const secret = fs.readFileSync(secretFile, 'utf8').trim();
      assert.match(secret, /^[0-9a-f]{64}$/);
      assert.equal(api.secrets.get('secret_00000001').value, secret);
      assert.ok(!lines.join('\n').includes(secret));
      // A bare --tool-id is the ask_agent tool, as the recovery hint of older runs printed it.
      const reuse = fakeApi({ clientEvents: ['client_tool_call'], tools: { tool_known000001: { id: 'tool_known000001', tool_config: { type: 'client', name: 'ask_agent' } } } });
      const again = await main(['--key-file', keyFile, '--llm-secret-file', secretFile, '--tool-id', 'tool_known000001'], { fetchImpl: reuse.fetchImpl, log() {} });
      assert.equal(again.toolIds.ask_agent, 'tool_known000001');
      // A group-readable secret file is refused.
      fs.chmodSync(secretFile, 0o640);
      await assert.rejects(main(['--key-file', keyFile, '--llm-secret-file', secretFile], { fetchImpl: api.fetchImpl, log: () => {} }), /must be mode 0600/);
      fs.chmodSync(secretFile, 0o600);
      // A link is never followed, even to an owner-only file.
      const link = path.join(dir, 'link.secret');
      fs.symlinkSync(secretFile, link);
      await assert.rejects(main(['--key-file', keyFile, '--llm-secret-file', link], { fetchImpl: api.fetchImpl, log: () => {} }), /without following a link/);
      // A file another user owns (an apply run as root, say) is refused: the
      // service would refuse it too and every call would get 401.
      const realGetuid = process.getuid;
      process.getuid = () => realGetuid.call(process) + 1;
      try {
        await assert.rejects(main(['--key-file', keyFile, '--llm-secret-file', secretFile], { fetchImpl: api.fetchImpl, log: () => {} }), /must be owned by the user running this/);
      } finally { process.getuid = realGetuid; }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
