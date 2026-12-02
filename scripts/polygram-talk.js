#!/usr/bin/env node
/**
 * polygram-talk — the live voice call service (Mini App page + API).
 *
 * A separate process from the daemon: it serves a public page (behind
 * Caddy), keeps running through bot deploys, and holds no Telegram token.
 * It reaches the daemon over the daemon's IPC socket, so it must run as the
 * daemon's user with the daemon's working directory (or the same
 * POLYGRAM_IPC_DIR). It listens on one private address, never on every
 * interface: it trusts Caddy's X-Forwarded-For, so only Caddy may reach it.
 * The default is 127.0.0.1; on the VPS, where Caddy runs in a container, it
 * is the Docker bridge gateway with a firewall rule admitting only Caddy.
 *
 * Environment:
 *   POLYGRAM_TALK_BOT                 required  the bot whose daemon validates calls
 *   POLYGRAM_TALK_HOST                default 127.0.0.1; an IP address, not a wildcard
 *   POLYGRAM_TALK_PORT                default 8790
 *   POLYGRAM_TALK_AGENT_ID            required  the ElevenLabs agent id
 *   POLYGRAM_TALK_ELEVENLABS_KEY_FILE required  ElevenLabs key file (ElevenAgents read)
 *   POLYGRAM_TALK_LLM_SECRET_FILE     the custom-LLM secret ElevenLabs sends (absolute,
 *                                     owner-only); unset, the custom-LLM endpoint answers 503
 *   POLYGRAM_TALK_CLIPROXY_CONFIG     default /etc/polygram/<bot>-claude-proxy.json
 *   POLYGRAM_TALK_LLM_MODEL           default claude-haiku-5-5
 *   POLYGRAM_TALK_STATE_DIR           where transcript hand-overs the daemon could not take yet survive
 *                                     a restart; default systemd's $STATE_DIRECTORY (StateDirectory=),
 *                                     else none
 *   POLYGRAM_TALK_STUB_TASKS          "1" enables the stub: canned task results (lib/talk/stub-tasks.js)
 *   POLYGRAM_TALK_PERSONA_DIR         optional, absolute: the bot's persona for the call screen
 *                                     (lib/talk/persona.js); without it the page shows the orb
 *   POLYGRAM_TALK_OPENAI_KEY_FILE     the OpenAI API key for chats on GPT-Live (voiceCallEngine
 *                                     "openai"; absolute, owner-only); unset, such a call is
 *                                     refused as voice-unavailable. Needs a state directory, so
 *                                     sessions a stop left open are closed at the next start
 *   POLYGRAM_TALK_OPENAI_BACKEND_MODEL  default gpt-6-luna: the Responses model GPT-Live
 *                                     delegates ask_agent to
 *   POLYGRAM_TALK_DIARIZER            default auto: speaker diarization ("auto", "openai", "off")
 *   POLYGRAM_TALK_MEET_RECALL_KEY_FILE   Shumabit in Google Meet (lib/talk/meet/): the Recall.ai API
 *                                     key (absolute, owner-only); unset, the Meet bot is off. Needs
 *                                     the OpenAI key, a state directory and the three below
 *   POLYGRAM_TALK_MEET_RECALL_REGION  default ap-northeast-1 (the API host is https://<region>.recall.ai)
 *   POLYGRAM_TALK_MEET_WEBHOOK_SECRET_FILE  Recall's workspace verification secret (whsec_…, owner-only)
 *   POLYGRAM_TALK_MEET_PUBLIC_BASE    the service's public https base, e.g. https://chat.umi.store/talk
 *   POLYGRAM_TALK_MEET_RECALL_LOGIN_GROUP  optional: a Recall Google login group id (a signed-in bot)
 *   POLYGRAM_TALK_MEET_CALENDAR_FILE  optional: the bot account's calendar token
 *                                     (scripts/meet-calendar-auth.js); on, invited meetings are joined
 *   POLYGRAM_IPC_DIR                  optional, as for the daemon
 *
 * The talker prompt is `prompt.prompt` of voice-call/agent.json, the text the
 * ElevenLabs agent stores too. GPT-Live's prompts are voice-call/openai-live.json.
 *
 * See docs/voice-call-setup.md.
 */

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');

const { validateBotName } = require('../lib/ipc/runtime-directory');
const { createDaemonClient } = require('../lib/talk/daemon-client');
const { createConversationTokenMinter } = require('../lib/talk/elevenlabs');
const { createStubTasks } = require('../lib/talk/stub-tasks');
const { loadPersona } = require('../lib/talk/persona');
const { createTalkServer } = require('../lib/talk/server');
const { createOpenAIEngine } = require('../lib/talk/openai-engine');
const { readOpenAIKey } = require('../lib/talk/openai-live');
const { createOpenAIDiarizer } = require('../lib/talk/diarize-openai');
const { createRecallClient } = require('../lib/talk/meet/recall');
const { createCalendarReader } = require('../lib/talk/meet/calendar');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8790;
const STATIC_DIR = path.join(__dirname, '..', 'voice-call', 'web');
const AGENT_CONFIG = path.join(__dirname, '..', 'voice-call', 'agent.json');
const OPENAI_PROMPTS = path.join(__dirname, '..', 'voice-call', 'openai-live.json');
const MEET_PROMPTS = path.join(__dirname, '..', 'voice-call', 'meet-live.json');
const MODEL_SHAPE = /^[A-Za-z0-9._:()-]{1,80}$/;

function fail(message) {
  console.error(`[talk] ${message}`);
  process.exit(2);
}

function readSettings(env) {
  const botName = env.POLYGRAM_TALK_BOT;
  try { validateBotName(botName); } catch { fail('POLYGRAM_TALK_BOT must name the bot (letters, digits, _ and -)'); }
  const host = env.POLYGRAM_TALK_HOST || DEFAULT_HOST;
  // 0.0.0.0 and :: (in any spelling) listen on every interface.
  const wildcard = host === '0.0.0.0' || (net.isIPv6(host) && host.replace(/[:0]/g, '') === '');
  if (!net.isIP(host) || wildcard) fail('POLYGRAM_TALK_HOST must be one IP address of this host, not a wildcard');
  const port = env.POLYGRAM_TALK_PORT ? Number(env.POLYGRAM_TALK_PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('POLYGRAM_TALK_PORT must be a TCP port');
  const agentId = env.POLYGRAM_TALK_AGENT_ID;
  const apiKeyFile = env.POLYGRAM_TALK_ELEVENLABS_KEY_FILE;
  if (!apiKeyFile || !path.isAbsolute(apiKeyFile)) fail('POLYGRAM_TALK_ELEVENLABS_KEY_FILE must be an absolute path');
  const stub = env.POLYGRAM_TALK_STUB_TASKS === '1';
  let persona = null;
  if (env.POLYGRAM_TALK_PERSONA_DIR) {
    try { persona = loadPersona(env.POLYGRAM_TALK_PERSONA_DIR); } catch (err) { fail(`POLYGRAM_TALK_PERSONA_DIR: ${err.message}`); }
  }
  const llmSecretFile = env.POLYGRAM_TALK_LLM_SECRET_FILE || null;
  if (llmSecretFile && !path.isAbsolute(llmSecretFile)) fail('POLYGRAM_TALK_LLM_SECRET_FILE must be an absolute path');
  const cliproxyConfigFile = env.POLYGRAM_TALK_CLIPROXY_CONFIG || `/etc/polygram/${botName}-claude-proxy.json`;
  if (!path.isAbsolute(cliproxyConfigFile)) fail('POLYGRAM_TALK_CLIPROXY_CONFIG must be an absolute path');
  const model = env.POLYGRAM_TALK_LLM_MODEL || undefined;
  if (model && !MODEL_SHAPE.test(model)) fail('POLYGRAM_TALK_LLM_MODEL is not a model name');
  const stateDir = env.POLYGRAM_TALK_STATE_DIR || env.STATE_DIRECTORY || null;
  if (stateDir && !path.isAbsolute(stateDir)) fail('POLYGRAM_TALK_STATE_DIR must be an absolute path');
  const openaiKeyFile = env.POLYGRAM_TALK_OPENAI_KEY_FILE || null;
  if (openaiKeyFile && !path.isAbsolute(openaiKeyFile)) fail('POLYGRAM_TALK_OPENAI_KEY_FILE must be an absolute path');
  const openaiBackendModel = env.POLYGRAM_TALK_OPENAI_BACKEND_MODEL || undefined;
  if (openaiBackendModel && !MODEL_SHAPE.test(openaiBackendModel)) fail('POLYGRAM_TALK_OPENAI_BACKEND_MODEL is not a model name');
  const diarizer = env.POLYGRAM_TALK_DIARIZER || 'auto';
  if (!['auto', 'openai', 'off'].includes(diarizer)) fail('POLYGRAM_TALK_DIARIZER must be auto, openai, or off');
  if (diarizer === 'openai' && !openaiKeyFile) fail('POLYGRAM_TALK_DIARIZER=openai requires POLYGRAM_TALK_OPENAI_KEY_FILE');
  let meet = null;
  if (env.POLYGRAM_TALK_MEET_RECALL_KEY_FILE) {
    const absolute = (name) => {
      const value = env[name];
      if (!value || !path.isAbsolute(value)) fail(`${name} must be an absolute path when the Meet bot is on`);
      return value;
    };
    const publicBase = env.POLYGRAM_TALK_MEET_PUBLIC_BASE || '';
    if (!/^https:\/\/[^/\s]+(\/[^\s]*)?$/.test(publicBase)) fail('POLYGRAM_TALK_MEET_PUBLIC_BASE must be the service\'s public https base');
    if (!openaiKeyFile) fail('the Meet bot speaks with GPT-Live: set POLYGRAM_TALK_OPENAI_KEY_FILE');
    if (!stateDir) fail('the Meet bot needs a state directory (POLYGRAM_TALK_STATE_DIR)');
    meet = {
      recallKeyFile: absolute('POLYGRAM_TALK_MEET_RECALL_KEY_FILE'),
      region: env.POLYGRAM_TALK_MEET_RECALL_REGION || 'ap-northeast-1',
      webhookSecretFile: absolute('POLYGRAM_TALK_MEET_WEBHOOK_SECRET_FILE'),
      publicBase,
      calendarFile: env.POLYGRAM_TALK_MEET_CALENDAR_FILE ? absolute('POLYGRAM_TALK_MEET_CALENDAR_FILE') : null,
      loginGroupId: env.POLYGRAM_TALK_MEET_RECALL_LOGIN_GROUP || null,
    };
  }
  return {
    botName, host, port, agentId, apiKeyFile, stub, persona, llmSecretFile, cliproxyConfigFile, model, stateDir, openaiKeyFile, openaiBackendModel, diarizer,
    meet,
  };
}

function readTalkerPrompt() {
  let prompt;
  try { prompt = JSON.parse(fs.readFileSync(AGENT_CONFIG, 'utf8'))?.conversation_config?.agent?.prompt?.prompt; } catch {
    fail(`cannot read ${AGENT_CONFIG}`);
  }
  if (typeof prompt !== 'string' || !prompt.trim()) fail('voice-call/agent.json has no talker prompt');
  return prompt;
}

function main() {
  const settings = readSettings(process.env);
  let minter;
  try {
    minter = createConversationTokenMinter({ agentId: settings.agentId, apiKeyFile: settings.apiKeyFile });
  } catch (err) {
    fail(err.message);
  }
  const llm = settings.llmSecretFile ? {
    secretFile: settings.llmSecretFile,
    cliproxyConfigFile: settings.cliproxyConfigFile,
    prompt: readTalkerPrompt(),
    model: settings.model,
  } : null;
  let openai = null;
  if (settings.openaiKeyFile) {
    try {
      openai = createOpenAIEngine({
        keyFile: settings.openaiKeyFile,
        prompts: JSON.parse(fs.readFileSync(OPENAI_PROMPTS, 'utf8')),
        meetPrompts: JSON.parse(fs.readFileSync(MEET_PROMPTS, 'utf8')),
        backendModel: settings.openaiBackendModel,
        stateDir: settings.stateDir ? path.join(settings.stateDir, 'openai-sessions') : null,
      });
    } catch (err) {
      fail(`GPT-Live engine: ${err.message}`);
    }
    // Without a state directory a session left open by a stop is not closed
    // at the next start, and bills until OpenAI ends it.
    if (!settings.stateDir) console.error('[talk] warning: GPT-Live sessions need POLYGRAM_TALK_STATE_DIR (or systemd StateDirectory=) to be closed after a restart');
  }
  const diarizerOn = settings.diarizer !== 'off' && Boolean(settings.openaiKeyFile);
  const diarizerFactory = diarizerOn ? ({ call, onUtterance, onError }) => createOpenAIDiarizer({
    getKey: () => readOpenAIKey(settings.openaiKeyFile),
    onUtterance,
    onError,
    ref: typeof call?.callId === 'string' ? call.callId.slice(0, 6) : '-',
  }) : null;
  const daemon = createDaemonClient({ botName: settings.botName });
  let meet = null;
  if (settings.meet) {
    try {
      meet = {
        recall: createRecallClient({ region: settings.meet.region, keyFile: settings.meet.recallKeyFile }),
        publicBase: settings.meet.publicBase,
        webhookSecretFile: settings.meet.webhookSecretFile,
        stateDir: path.join(settings.stateDir, 'meet-calls'),
        loginGroupId: settings.meet.loginGroupId,
      };
    } catch (err) {
      fail(`the Meet bot is misconfigured: ${err.code || err.message}`);
    }
  }
  const calendar = settings.meet?.calendarFile ? createCalendarReader({ file: settings.meet.calendarFile, daemon }) : null;
  const { server, shutdown } = createTalkServer({
    staticDir: STATIC_DIR,
    daemon,
    meet,
    minter,
    stubTasks: settings.stub ? createStubTasks() : null,
    persona: settings.persona,
    llm,
    openai,
    diarizerFactory,
    stateDir: settings.stateDir ? path.join(settings.stateDir, 'handovers') : null,
  });
  server.on('error', (err) => fail(`listen failed: ${err.code || err.message}`));
  server.listen(settings.port, settings.host, () => {
    const shown = net.isIPv6(settings.host) ? `[${settings.host}]` : settings.host;
    console.log(`[talk] listening on http://${shown}:${settings.port} bot=${settings.botName}`
      + `${settings.stub ? ' tasks=stub' : ''}${settings.persona ? ` persona=${settings.persona.name}` : ''} llm=${llm ? 'on' : 'off'}`
      + ` openai=${openai ? 'on' : 'off'} diarizer=${diarizerOn ? 'openai' : 'off'} meet=${meet ? 'on' : 'off'} calendar=${calendar ? 'on' : 'off'}`);
    calendar?.start();
  });
  let stopping = false;
  // Open calls end and their transcripts go to the daemon before exit.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    calendar?.stop();
    server.close();
    setTimeout(() => process.exit(0), 10_000).unref();
    shutdown(8_000).finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main();
