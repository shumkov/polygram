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
 *   POLYGRAM_TALK_STUB_TASKS          "1" enables the stub: canned task results (lib/talk/stub-tasks.js)
 *   POLYGRAM_TALK_PERSONA_DIR         optional, absolute: the bot's persona for the call screen
 *                                     (lib/talk/persona.js); without it the page shows the orb
 *   POLYGRAM_IPC_DIR                  optional, as for the daemon
 *
 * See docs/voice-call-setup.md.
 */

'use strict';

const net = require('net');
const path = require('path');

const { validateBotName } = require('../lib/ipc/runtime-directory');
const { createDaemonClient } = require('../lib/talk/daemon-client');
const { createConversationTokenMinter } = require('../lib/talk/elevenlabs');
const { createStubTasks } = require('../lib/talk/stub-tasks');
const { loadPersona } = require('../lib/talk/persona');
const { createTalkServer } = require('../lib/talk/server');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8790;
const STATIC_DIR = path.join(__dirname, '..', 'voice-call', 'web');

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
  return { botName, host, port, agentId, apiKeyFile, stub, persona };
}

function main() {
  const settings = readSettings(process.env);
  let minter;
  try {
    minter = createConversationTokenMinter({ agentId: settings.agentId, apiKeyFile: settings.apiKeyFile });
  } catch (err) {
    fail(err.message);
  }
  const { server } = createTalkServer({
    staticDir: STATIC_DIR,
    daemon: createDaemonClient({ botName: settings.botName }),
    minter,
    stubTasks: settings.stub ? createStubTasks() : null,
    persona: settings.persona,
  });
  server.on('error', (err) => fail(`listen failed: ${err.code || err.message}`));
  server.listen(settings.port, settings.host, () => {
    const shown = net.isIPv6(settings.host) ? `[${settings.host}]` : settings.host;
    console.log(`[talk] listening on http://${shown}:${settings.port} bot=${settings.botName}${settings.stub ? ' tasks=stub' : ''}${settings.persona ? ` persona=${settings.persona.name}` : ''}`);
  });
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main();
