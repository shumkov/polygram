#!/usr/bin/env node
/**
 * Phase-0 probe for Shumabit in Google Meet (docs/meet-bot-spec.md).
 *
 * A standalone server, run on the VPS behind a temporary Tailscale Funnel,
 * that sends one Recall bot ("Shumabit (AI)", signed out unless a login
 * group is given) into a Meet the operator hosts and admits. The bot's
 * camera and microphone are our bot page (voice-call/web/meet-bot.html),
 * which runs a real GPT-Live session with the meeting configuration and the
 * phase-1 gate; the meeting brain (lib/talk/meet/meeting.js) decides the
 * gate from GPT-Live's input transcript, and Recall's webhook brings who
 * speaks and the Meet chat. There is no background work: an allowed
 * ask_agent is answered "not available in this probe".
 *
 * It measures: whether Meet admits the signed-out bot (Recall status and
 * sub-code), end of question to the gate opening, how GPT-Live spells the
 * bot's name, busy restarts (name last), unaddressed replies dropped by the
 * gate, Recall speaker-event lag, chat and mode switching. Events go to
 * <out>/events.jsonl (owner-only; it holds the meeting's transcript: delete
 * it after reading the summary), the summary to <out>/summary.json.
 *
 * Cost guards: Recall bills the bot per second (free credit); GPT-Live runs
 * only while the bot is in the call; everything stops after --minutes.
 *
 *   node scripts/meet-recall-probe.js --meet-url https://meet.google.com/abc-defg-hij \
 *     --public-base https://umi-vps.tail8aaf04.ts.net:8443 [--port 18740] [--minutes 20] \
 *     [--region ap-northeast-1] [--recall-key-file ~/.config/polygram/recall.key] \
 *     [--openai-key-file ~/.config/polygram/openai-stt.key] [--webhook-secret-file F] \
 *     [--voice cinder] [--mode chat] [--out DIR] [--dry-run]
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const { createRecallClient, buildBotRequest, verifyRecallRequest, parseRecallEvent, MEET_URL } = require('../lib/talk/meet/recall');
const { createMeetingBrain, findName } = require('../lib/talk/meet/meeting');
const { readOpenAIKey, buildMeetSessionConfig, createLiveSession, hangupLiveSession, createSideband } = require('../lib/talk/openai-live');
const { readSmallFile } = require('../lib/talk/llm-config');

const WEB_DIR = path.join(__dirname, '..', 'voice-call', 'web');
const PAGE_FILES = new Map([
  ['', 'meet-bot.html'], ['meet-bot.css', 'meet-bot.css'], ['meet-bot.js', 'meet-bot.js'], ['meet-stage.js', 'meet-stage.js'],
  ['call-logic.js', 'call-logic.js'], ['meet-gate.js', 'meet-gate.js'], ['openai-engine.js', 'openai-engine.js'],
  ['meet-report.js', 'meet-report.js'],
]);
const POLL_HOLD_MS = 20_000;
const MAX_BODY_BYTES = 64 * 1024;
const TICK_MS = 250;
const STATUS_EVERY_MS = 10_000;

function parseArgs(argv) {
  const home = os.homedir();
  const args = {
    port: 18740, minutes: 20, region: 'ap-northeast-1', voice: 'cinder', mode: 'chat', idleTimeoutS: 30,
    recallKeyFile: path.join(home, '.config/polygram/recall.key'),
    openaiKeyFile: path.join(home, '.config/polygram/openai-stt.key'),
    webhookSecretFile: null, loginGroupId: null, out: null, dryRun: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => { i += 1; if (i >= argv.length) throw new Error(`${flag} needs a value`); return argv[i]; };
    switch (flag) {
      case '--meet-url': args.meetUrl = next(); break;
      case '--public-base': args.publicBase = next().replace(/\/+$/, ''); break;
      case '--port': args.port = Number(next()); break;
      case '--minutes': args.minutes = Number(next()); break;
      case '--region': args.region = next(); break;
      case '--recall-key-file': args.recallKeyFile = next(); break;
      case '--openai-key-file': args.openaiKeyFile = next(); break;
      case '--webhook-secret-file': args.webhookSecretFile = next(); break;
      case '--login-group': args.loginGroupId = next(); break;
      case '--voice': args.voice = next(); break;
      case '--mode': args.mode = next(); break;
      case '--out': args.out = next(); break;
      case '--dry-run': args.dryRun = true; break;
      default: throw new Error(`unknown flag ${flag}`);
    }
  }
  if (!MEET_URL.test(String(args.meetUrl))) throw new Error('--meet-url must be https://meet.google.com/xxx-yyyy-zzz');
  if (!/^https:\/\/[^/]+$/.test(String(args.publicBase))) throw new Error('--public-base must be an https origin');
  if (!Number.isInteger(args.port) || args.port < 1024) throw new Error('--port must be 1024 or more');
  if (!(args.minutes > 0 && args.minutes <= 40)) throw new Error('--minutes must be 1..40');
  args.out = args.out || path.join(home, `meet-probe-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  return args;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function main() {
  const args = parseArgs(process.argv);
  const pageToken = crypto.randomBytes(24).toString('base64url');
  const hookSegment = crypto.randomBytes(18).toString('base64url');
  const pageUrl = `${args.publicBase}/meet/bot/#${pageToken}`;
  const eventsUrl = `${args.publicBase}/meet/events/${hookSegment}`;
  const botArgs = { meetingUrl: args.meetUrl, botName: 'Shumabit (AI)', pageUrl, eventsUrl, loginGroupId: args.loginGroupId, maxSeconds: Math.round(args.minutes * 60) };
  if (args.dryRun) {
    const body = buildBotRequest(botArgs);
    body.output_media.camera.config.url = `${args.publicBase}/meet/bot/#<page token>`;
    body.recording_config.realtime_endpoints[0].url = `${args.publicBase}/meet/events/<segment>`;
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return;
  }

  fs.mkdirSync(args.out, { recursive: true, mode: 0o700 });
  const eventsFile = fs.openSync(path.join(args.out, 'events.jsonl'), 'a', 0o600);
  const t0 = Date.now();
  const log = (type, data = {}) => fs.writeSync(eventsFile, `${JSON.stringify({ t: Date.now() - t0, type, ...data })}\n`);
  const say = (text) => process.stdout.write(`[probe +${((Date.now() - t0) / 1000).toFixed(1)}s] ${text}\n`);
  const webhookSecret = args.webhookSecretFile ? readSmallFile(args.webhookSecretFile, { ownerOnly: true }).trim() : null;
  const recall = createRecallClient({ region: args.region, keyFile: args.recallKeyFile });
  const getOpenAIKey = () => readOpenAIKey(args.openaiKeyFile);

  const metrics = {
    statuses: [], addressed: [], busy: 0, gateOpens: 0, unaddressedOutputTurns: 0, delegations: { allowed: 0, refused: 0 },
    speakerEvents: 0, chats: 0, modes: [], nameSpellings: {}, closed: null,
  };
  let botId = null;
  let pageKey = null;
  let liveSessionId = null;
  let sideband = null;
  let stopping = false;
  let commands = [];
  let waiter = null;
  let gateOpen = false;
  let lastInputDeltaAt = 0;
  let pendingAddress = null; // { detectedAt, turnEndAt }
  let outputInTurn = false;
  const participants = new Map();
  const audioIn = { frames: 0, voiced: 0, maxRms: 0 };
  const audioTimer = setInterval(() => {
    if (!audioIn.frames) return;
    log('audio-in', { ...audioIn });
    say(`meeting audio to GPT-Live: ${audioIn.frames} frames, ${audioIn.voiced} voiced, max rms ${audioIn.maxRms}`);
    audioIn.frames = 0; audioIn.voiced = 0; audioIn.maxRms = 0;
  }, 15_000);
  audioTimer.unref();

  function command(cmd) {
    commands.push(cmd);
    if (cmd === 'arm' && !pendingAddress) pendingAddress = { detectedAt: Date.now(), turnEndAt: Date.now() };
    if (cmd === 'open') gateOpen = true;
    if (cmd === 'close') gateOpen = false;
    log('gate-command', { cmd });
    if (waiter) { const w = waiter; waiter = null; w(); }
  }

  function sendSideband(event) {
    if (!sideband) return;
    sideband.send({ event_id: `probe_${crypto.randomBytes(6).toString('hex')}`, ...event });
  }

  const brain = createMeetingBrain({
    mode: args.mode,
    onGate: command,
    onChat: (text) => { if (botId) recall.sendChat(botId, text).catch((e) => log('chat-error', { code: e.code })); },
    onInstruction: (text) => { log('instruction', { text }); sendSideband({ type: 'session.instructions.append', delegation_id: null, content: text }); },
    onThinking: (text) => { log('thinking', { text }); sendSideband({ type: 'session.thinking.append', delegation_id: null, content: text }); },
    onModeChange: (mode) => {
      metrics.modes.push(mode);
      say(`mode → ${mode}`);
      if (botId) recall.sendChat(botId, `Mode: ${mode}.`).catch(() => {});
    },
    onLeave: () => { say('asked to leave'); stop('asked-to-leave'); },
    onChatTask: (task) => {
      log('chat-task', { asker: task.asker, chars: task.text.length });
      if (botId) recall.sendChat(botId, 'Probe: background work is not connected yet; this question would go to the home session.').catch(() => {});
    },
  });

  function onFunctionCall(item) {
    const allowed = item.name === 'ask_agent' && brain.allowDelegation();
    metrics.delegations[allowed ? 'allowed' : 'refused'] += 1;
    if (allowed) brain.delegationStarted();
    log('delegation', { name: item.name, allowed });
    const output = allowed
      ? { status: 'not-available', note: 'This is a test meeting: background work is not connected. Say so in one short sentence.' }
      : { status: 'not-addressed', note: 'Nobody addressed Shumabit: start nothing and stay silent.' };
    sendSideband({ type: 'response.item.create', item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(output) } });
    sendSideband({ type: 'response.create' });
  }

  function onLiveEvent(event) {
    switch (event.type) {
      case 'session.input_transcript.delta': {
        if (typeof event.delta !== 'string') return;
        if (!lastInputDeltaAt) say('first input transcript from GPT-Live');
        lastInputDeltaAt = Date.now();
        outputInTurn = false;
        brain.inputDelta(event.delta);
        log('input', { text: event.delta, start_ms: event.start_ms, end_ms: event.end_ms });
        const name = findName(event.delta);
        if (name) metrics.nameSpellings[name.token] = (metrics.nameSpellings[name.token] || 0) + 1;
        if (pendingAddress) pendingAddress.turnEndAt = Date.now();
        break;
      }
      case 'session.output_transcript.delta':
        brain.outputActivity();
        log('output', { text: event.delta, gate: gateOpen || brain.snapshot().armed ? 'open-or-armed' : 'closed' });
        if (!gateOpen && !brain.snapshot().armed && !outputInTurn) { outputInTurn = true; metrics.unaddressedOutputTurns += 1; }
        break;
      case 'session.output_audio.delta':
        brain.outputActivity();
        break;
      case 'session.input_audio.append': {
        // Reflected meeting audio: counted, to show whether the meeting reaches GPT-Live.
        if (typeof event.audio !== 'string') break;
        const pcm = Buffer.from(event.audio, 'base64');
        let sum = 0;
        for (let i = 0; i + 1 < pcm.length; i += 2) { const v = pcm.readInt16LE(i); sum += v * v; }
        const rms = Math.sqrt(sum / Math.max(1, pcm.length / 2));
        audioIn.frames += 1;
        if (rms >= 500) audioIn.voiced += 1;
        audioIn.maxRms = Math.max(audioIn.maxRms, Math.round(rms));
        break;
      }
      case 'response.event': {
        const nested = event.event;
        if (nested?.type === 'response.output_item.done' && nested.item?.type === 'function_call') onFunctionCall(nested.item);
        break;
      }
      case 'session.delegation.created':
        log('delegation-created');
        break;
      case 'session.paused': case 'session.resumed':
        log(event.type);
        break;
      case 'session.closed':
        metrics.closed = { reason: event.reason || null, usage: event.usage || null };
        log('live-closed', metrics.closed);
        stop('live-closed');
        break;
      case 'error':
        log('live-error', { code: event.error?.code || null });
        break;
      default:
    }
  }

  async function connect(sdp) {
    const key = getOpenAIKey();
    const session = buildMeetSessionConfig({
      prompts: require('../voice-call/meet-live.json'),
      meeting: { starterName: 'Ivan', homeLabel: 'the probe log', mode: args.mode },
      settings: { voice: args.voice, idleTimeoutS: args.idleTimeoutS },
      now: Date.now(),
    });
    const { sessionId, answer } = await createLiveSession({ key, session, offer: sdp });
    liveSessionId = sessionId;
    sideband = createSideband({ sessionId, getKey: getOpenAIKey, onEvent: onLiveEvent, onLost: (code) => { log('sideband-lost', { code }); stop('sideband-lost'); }, ref: 'probe' });
    await sideband.attach();
    say(`GPT-Live session up and sideband attached (voice ${args.voice}, mode ${args.mode})`);
    return answer;
  }

  function onReport(events) {
    for (const e of events) {
      log(`page-${e.type}`, { on: e.on, at: e.at });
      if (e.type === 'audible') brain.outputAudible(e.on === true);
      else if (e.type === 'busy') { metrics.busy += 1; brain.pageBusy(); }
      else if (e.type === 'open') {
        metrics.gateOpens += 1;
        if (pendingAddress) {
          metrics.addressed.push({ endToOpenMs: Date.now() - pendingAddress.turnEndAt, detectToOpenMs: Date.now() - pendingAddress.detectedAt });
          pendingAddress = null;
        }
      } else if (e.type === 'lost') stop('page-lost');
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > MAX_BODY_BYTES) { reject(new Error('too-large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function send(res, status, body, type = 'application/json') {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://probe');
    try {
      if (req.method === 'GET' && url.pathname.startsWith('/meet/bot/')) {
        const file = PAGE_FILES.get(url.pathname.slice('/meet/bot/'.length));
        if (!file) return send(res, 404, { error: 'not-found' });
        const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
        return send(res, 200, fs.readFileSync(path.join(WEB_DIR, file)), type);
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method' });
      const raw = await readBody(req);
      if (url.pathname === `/meet/events/${hookSegment}`) {
        if (webhookSecret && !verifyRecallRequest({ secret: webhookSecret, headers: req.headers, body: raw })) {
          log('webhook-refused');
          return send(res, 401, { error: 'signature' });
        }
        send(res, 200, {});
        let payload;
        try { payload = JSON.parse(raw); } catch { return undefined; }
        const event = parseRecallEvent(payload);
        if (!event || (botId && event.botId !== botId)) return undefined;
        if (event.kind === 'participant') {
          if (event.action === 'join') participants.set(event.participant.id, event.participant.name);
          else participants.delete(event.participant.id);
          log('participant', { action: event.action, id: event.participant.id });
        } else if (event.kind === 'speech') {
          metrics.speakerEvents += 1;
          log('speaker', { id: event.participant.id, sinceLastInputMs: Date.now() - lastInputDeltaAt });
          brain.speaker({ name: event.participant.name });
        } else if (event.kind === 'chat' && event.participant.name !== 'Shumabit (AI)') {
          metrics.chats += 1;
          log('chat', { id: event.participant.id, text: event.text });
          brain.chat({ name: event.participant.name, text: event.text });
        }
        return undefined;
      }
      let body;
      try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad-request' }); }
      if (url.pathname === '/api/meet/token') {
        if (pageKey || typeof body.token !== 'string' || body.token.length !== pageToken.length
          || !crypto.timingSafeEqual(Buffer.from(body.token), Buffer.from(pageToken))) return send(res, 403, { error: 'bad-token' });
        pageKey = crypto.randomBytes(24).toString('base64url');
        say('bot page loaded');
        return send(res, 200, { pageKey });
      }
      if (!pageKey || body.pageKey !== pageKey) return send(res, 403, { error: 'bad-key' });
      if (url.pathname === '/api/meet/connect') {
        if (liveSessionId) return send(res, 409, { error: 'already-connected' });
        try { return send(res, 200, { answer: await connect(String(body.sdp || '')) }); } catch (err) {
          log('connect-error', { code: err.code || 'error' });
          return send(res, err.code === 'OPENAI_REJECTED' ? 422 : 502, { error: err.code === 'OPENAI_REJECTED' ? 'offer-rejected' : 'connect-failed' });
        }
      }
      if (url.pathname === '/api/meet/report') {
        onReport(Array.isArray(body.events) ? body.events.slice(0, 50) : []);
        return send(res, 200, {});
      }
      if (url.pathname === '/api/meet/next') {
        if (stopping) return send(res, 410, { error: 'gone' });
        if (!commands.length) await new Promise((resolve) => { waiter = resolve; setTimeout(() => { if (waiter === resolve) waiter = null; resolve(); }, POLL_HOLD_MS); });
        const out = commands;
        commands = [];
        return send(res, 200, { commands: out });
      }
      return send(res, 404, { error: 'not-found' });
    } catch (err) {
      log('server-error', { message: String(err?.message || err).slice(0, 200) });
      if (!res.headersSent) send(res, 500, { error: 'internal' });
      return undefined;
    }
  });

  const ticker = setInterval(() => brain.tick(), TICK_MS);
  let statusTimer = null;
  let lastState = null;

  async function stop(reason) {
    if (stopping) return;
    stopping = true;
    say(`stopping: ${reason}`);
    log('stop', { reason });
    command('end');
    clearInterval(ticker);
    clearInterval(statusTimer);
    clearInterval(audioTimer);
    if (botId) await recall.leave(botId).catch((e) => log('leave-error', { code: e.code }));
    if (sideband) {
      sendSideband({ type: 'session.close' });
      await new Promise((r) => setTimeout(r, 2000));
      sideband.close();
    }
    if (liveSessionId) await hangupLiveSession({ key: getOpenAIKey(), sessionId: liveSessionId }).catch(() => {});
    const summary = {
      reason,
      recallStatuses: metrics.statuses,
      admitted: metrics.statuses.some((s) => s.state === 'in-call'),
      addressedQuestions: metrics.addressed.length,
      endOfQuestionToGateOpenMs: { median: median(metrics.addressed.map((a) => a.endToOpenMs)), all: metrics.addressed.map((a) => a.endToOpenMs) },
      detectionToGateOpenMs: { median: median(metrics.addressed.map((a) => a.detectToOpenMs)) },
      busyRestarts: metrics.busy,
      unaddressedOutputTurnsDropped: metrics.unaddressedOutputTurns,
      delegations: metrics.delegations,
      nameSpellings: metrics.nameSpellings,
      speakerEvents: metrics.speakerEvents,
      chats: metrics.chats,
      modes: metrics.modes,
      liveClosed: metrics.closed,
      minutes: Math.round((Date.now() - t0) / 600) / 100,
    };
    fs.writeFileSync(path.join(args.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    fs.closeSync(eventsFile);
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  }

  process.on('SIGINT', () => stop('interrupted'));
  process.on('SIGTERM', () => stop('terminated'));
  setTimeout(() => stop('time-limit'), args.minutes * 60_000).unref();

  await new Promise((resolve) => server.listen(args.port, '127.0.0.1', resolve));
  say(`listening on 127.0.0.1:${args.port}; public ${args.publicBase}`);
  ({ botId } = await recall.createBot(botArgs));
  say(`Recall bot ${botId} created; admit "Shumabit (AI)" in the meeting`);
  statusTimer = setInterval(async () => {
    try {
      const st = await recall.status(botId);
      if (st.code !== lastState) {
        lastState = st.code;
        metrics.statuses.push({ ...st, t: Date.now() - t0 });
        say(`Recall: ${st.code}${st.subCode ? ` (${st.subCode})` : ''}`);
        if (st.state === 'in-call' && metrics.statuses.filter((s) => s.state === 'in-call').length === 1) {
          recall.sendChat(botId, 'Shumabit (AI) is UMI\'s assistant, here for a short test. It listens and answers when called by name. Audio is processed by Recall.ai and OpenAI. Say "Shumabit, leave" to remove it.', { pin: true })
            .then(() => recall.sendChat(botId, `Mode: ${brain.mode()}.`))
            .catch((e) => log('chat-error', { code: e.code }));
        }
        if (st.state === 'ended') stop(`recall-${st.code}${st.subCode ? `-${st.subCode}` : ''}`);
      }
    } catch (e) {
      log('status-error', { code: e.code });
    }
  }, STATUS_EVERY_MS);
}

main().catch((err) => {
  process.stderr.write(`meet probe: ${err.code || ''} ${err.message}\n`);
  process.exit(1);
});
