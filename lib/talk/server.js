/**
 * polygram-talk HTTP server: the Mini App page and its API.
 *
 * Runs on a private address (POLYGRAM_TALK_HOST) behind Caddy, which serves
 * it under https://chat.umi.store/talk/ with the /talk prefix stripped, so every path
 * here is prefix-free and the page uses relative URLs only. The page shares
 * that origin with Chatwoot: it loads no third-party script (enforced by the
 * CSP below) and nothing here sets a cookie.
 *
 *   GET  /, /<static file>     the page, from an allowlist built at start
 *   GET  /persona/…            the bot's persona (lib/talk/persona.js), when configured
 *   GET  /healthz              liveness
 *   POST /api/call/start       { initData, startToken } → daemon call_validate
 *                              → ElevenLabs conversation token
 *                              → { engine: 'elevenlabs', conversationToken, callId, callRef, chatLabel, chatLink? }
 *                              or, for a chat on OpenAI's GPT-Live (openai-engine.js),
 *                              → { engine: 'openai', callId, chatLabel, chatLink? }; chatLink: the call's
 *                              chat on t.me (a bot chat or a supergroup topic), for the chat button;
 *                              503 'full' when the service already holds its most calls
 *   POST /api/call/connect     { callId, sdp } → GPT-Live session from the page's
 *                              WebRTC offer → { answer }; 'offer-rejected' (422)
 *                              asks the page to retry once with a data channel
 *   POST /api/call/ping        { callId, speaking? } → { ok }   the page's heartbeat while live; for a
 *                              call that ended for silence 404 { error: 'ended', reason, minutes }
 *   POST /api/call/mute        { callId, muted } → { ok, muted }   the page's Mute: GPT-Live's input is
 *                              muted, all else goes on; a muted call is not ended for silence
 *   POST /api/call/barge-in    { callId } → { ok }   GPT-Live: the page heard the caller speak over the
 *                              talker and muted it; the session is told to stop and listen
 *   POST /api/call/visibility  { callId, hidden, source, platform } → { ok }   the page hidden or shown
 *                              (source: the page's visibility or Telegram's visibility_changed); logged
 *                              with what kept working while hidden (counts only)
 *   POST /api/call/pause       { callId, paused } → { ok, paused }   the page's Pause: the input is muted
 *                              and results wait for resume; a paused call is not ended for silence
 *   POST /api/call/end         { callId } → { ended }
 *   POST /api/task             { callId, task, confirmedByVoice? } → { taskId }   daemon call_submit;
 *                              confirmedByVoice true: the talker read the request back and the caller said yes
 *   POST /api/task/status      { callId, taskId } → { state, result?, progress? }   daemon call_status
 *   POST /api/call/tasks       { callId } → { tasks: [{ taskId, progress? }], resultReady? }   the call's pending
 *                              tasks; resultReady: a result waits for a paused session to wake
 *   POST /llm/v1/chat/completions   ElevenLabs' custom LLM (llm-shim.js)
 *   Google Meet bots (meet/manager.js), when configured:
 *   GET  /meet/bot/, /meet/bot/<file>   the bot page Recall renders as the bot's camera and mic
 *   POST /meet/events/<segment>        Recall's webhook (signed with the workspace secret)
 *   POST /api/meet/token               { token } → { pageKey }   the page's single-use token, once
 *   POST /api/meet/connect             { pageKey, sdp } → { answer }   the meeting's GPT-Live session
 *   POST /api/meet/next                { pageKey } → { commands }   gate commands, held up to 20 s (the page's heartbeat)
 *   POST /api/meet/report              { pageKey, events } → { ok }   what the gate did
 *
 * The callId the daemon issued is the page's permission check on every
 * /api/call and /api/task request; ElevenLabs never sees it. The custom-LLM
 * endpoint takes the custom-LLM secret (Authorization: Bearer) and the
 * call's callRef in `elevenlabs_extra_body` (calls.js). With
 * POLYGRAM_TALK_STUB_TASKS the task endpoints answer from the Phase 0 stub
 * instead of the daemon (stub-tasks.js).
 *
 * The client of a request is the last X-Forwarded-For hop (the address Caddy
 * appended; earlier hops are whatever the client sent), else the socket
 * peer. API requests must be JSON (a cross-site form cannot send that without
 * a preflight) and at most 16 KB; a custom-LLM request at most 2 MiB. Logs
 * carry codes, timings and a short call reference, never initData, tokens,
 * keys, task text or conversation text.
 *
 * A call ends (calls.js) on the page's end (the End button, leaving the
 * app), two minutes without a request, 60 minutes, the per-call request
 * cap, a newer call of the same caller, its silence (no words, no talker
 * speech, no task pending for the chat's voiceCallSilenceEndS), or service
 * stop; never because the talker decided so. A GPT-Live call also ends when OpenAI ends its session
 * or the sideband is lost, and its session is closed with the call. Its
 * transcript then goes to the daemon (finalize.js).
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const crypto = require('crypto');

const { createCallRegistry, DEFAULT_MAX_CALLS } = require('./calls');
const { createFinalizer } = require('./finalize');
const { createMeetManager } = require('./meet/manager');
const { readLlmSecret, readCliproxyConfig } = require('./llm-config');
const shim = require('./llm-shim');
const { createSpeakerTracker } = require('./speakers');
const { callKeyOf } = require('../voice-call/request-ids');

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});
// Files under vendor/ sit in a versioned directory and never change in place.
const IMMUTABLE = 'public, max-age=31536000, immutable';
const MAX_BODY_BYTES = 16 * 1024;
// A WebRTC offer with its ICE candidates (a few KB), under Caddy's 64 KB
// body cap on /talk/*.
const MAX_CONNECT_BODY_BYTES = 48 * 1024;
// A Recall webhook event (a participant, a chat line) is small.
const MEET_EVENT_MAX_BYTES = 64 * 1024;
const MAX_OFFER_CHARS = 32 * 1024;
// ElevenLabs mic audio chunk (500 ms 16 kHz mono PCM16LE base64 ≈ 21.5 KB JSON),
// under Caddy's 64 KB body cap on /talk/*.
const MAX_AUDIO_BODY_BYTES = 48 * 1024;
const MAX_AUDIO_BASE64_CHARS = 32_768;
const MAX_AUDIO_PCM_BYTES = 24_576;
const AUDIO_BURST_WINDOW_MS = 5_000;
const MAX_AUDIO_CHUNKS_BURST = 25;
const MAX_AUDIO_CHUNKS_PER_MINUTE = 150;
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
const DIARIZE_SETTLE_MS = 3_000;
const MAX_NAME_SPEAKER_PER_CALL = 30;
// Session creates per call: the offer and its retry with a data channel.
// Each create bills 15 s up front.
const MAX_CONNECT_ATTEMPTS = 2;
// A custom-LLM request carries the whole conversation.
const MAX_LLM_BODY_BYTES = 2 * 1024 * 1024;
const MAX_START_TOKEN_CHARS = 512;
const MAX_TASK_CHARS = 2000;
const MAX_TASKS_PER_CALL = 30;
// Custom-LLM requests per call: one CLIProxy key serves every bot, so a
// looping agent must not drain the pool.
const MAX_LLM_REQUESTS_PER_CALL = 600;
const MAX_LLM_REQUESTS_PER_MINUTE = 30;
// A call over its request cap ends after this grace, so the sentence saying
// so is spoken first.
const END_CALL_GRACE_MS = 10_000;
const AUTH_LOG_INTERVAL_MS = 60_000;
const DEFAULT_LLM_MODEL = 'claude-haiku-5-5';
// Call starts are limited per client and in total, per minute. The endpoint
// is public, so one client's junk must not spend the operator's budget.
const START_WINDOW_MS = 60_000;
const MAX_STARTS_PER_CLIENT = 10;
const MAX_STARTS_PER_WINDOW = 120;
// More distinct clients than this in one minute is a flood: past it every
// new client counts against the global cap only.
const MAX_TRACKED_CLIENTS = 10_000;

// Scripts and worklets only from this origin. ElevenLabs' WebRTC signalling
// and API run on *.elevenlabs.io. Only Telegram Web may show the page in a
// frame (the apps open it top-level), so another site cannot frame a page
// that shares its origin with Chatwoot.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob: mediastream:",
  "connect-src 'self' https://*.elevenlabs.io wss://*.elevenlabs.io",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  'frame-ancestors https://web.telegram.org',
].join('; ');

// The Meet bot page runs in Recall's browser, which supplies the page's
// microphone with code of its own. PAGE_CSP breaks that code: getUserMedia
// throws a SecurityError there (what a worker refused by worker-src throws
// in Chrome before 134), while the same page without a policy works. So the
// bot page enforces only what limits where it can be framed, re-based or
// posted: it shows nothing it did not ship. The strict policy runs
// report-only, and the page reports what it would refuse (meet-report.js).
const MEET_PAGE_CSP = [
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
const MEET_PAGE_STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob: mediastream:",
  "connect-src 'self'",
  "worker-src 'self'",
].join('; ');

const COMMON_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

// What the page is told about a refused start. The daemon's own code stays
// in the service log.
const START_REFUSALS = Object.freeze({
  VOICE_CALL_INIT_DATA_EXPIRED: 'expired',
  VOICE_CALL_TOKEN_EXPIRED: 'expired',
  // A start token opens one call; the page then asks for a new /talk link.
  VOICE_CALL_TOKEN_USED: 'expired',
  VOICE_CALL_INIT_DATA_INVALID: 'invalid',
  VOICE_CALL_TOKEN_INVALID: 'invalid',
  VOICE_CALL_START_PARAM_MISMATCH: 'invalid',
  // The link is someone else's (in a group anyone can tap it), or the
  // caller could not be confirmed as a member of the group.
  VOICE_CALL_WRONG_USER: 'wrong-user',
  VOICE_CALL_NOT_MEMBER: 'not-member',
  VOICE_CALL_NOT_ENABLED: 'unavailable',
  // The place's daily or the bot's monthly call minutes are used up.
  VOICE_CALL_LIMIT_REACHED: 'limit',
  VOICE_CALL_UNAVAILABLE: 'unavailable',
  VOICE_CALL_NOT_CONFIGURED: 'unavailable',
  VOICE_CALL_KEY_UNAVAILABLE: 'unavailable',
});

/** Every servable file under `dir`, keyed by URL path; dotfiles and unknown types are skipped. */
function loadStaticFiles(dir) {
  const files = new Map();
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(childAbs, childRel); continue; }
      const type = CONTENT_TYPES[path.extname(entry.name).toLowerCase()];
      if (!entry.isFile() || !type) continue;
      files.set(`/${childRel}`, {
        body: fs.readFileSync(childAbs),
        type,
        cache: childRel.startsWith('vendor/') ? IMMUTABLE : 'no-cache',
        html: type.startsWith('text/html'),
      });
    }
  };
  walk(dir, '');
  if (!files.has('/index.html')) throw new Error(`talk page not found: ${path.join(dir, 'index.html')}`);
  files.set('/', files.get('/index.html'));
  return files;
}

const ref = (callId) => (typeof callId === 'string' ? callId.slice(0, 6) : '-');

function clientOf(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((hop) => hop.trim()).filter(Boolean);
  return forwarded.length > 0 ? forwarded[forwarded.length - 1] : (req.socket.remoteAddress || '-');
}

// Which credential-looking headers a refused custom-LLM request carried, by
// name and scheme only: for checking ElevenLabs' header on a first call. A
// header without a known scheme word is logged as "other": its first word
// may be the secret itself.
const AUTH_SCHEMES = new Set(['bearer', 'basic', 'token']);
function authShape(req) {
  const names = ['authorization', 'x-api-key', 'api-key', 'xi-api-key'].filter((name) => req.headers[name] != null);
  const header = String(req.headers.authorization || '');
  const word = header.includes(' ') ? header.slice(0, header.indexOf(' ')).toLowerCase() : null;
  const scheme = !header ? '' : word && AUTH_SCHEMES.has(word) ? word : 'other';
  return `headers=${names.join(',') || 'none'}${scheme ? ` scheme=${scheme}` : ''}`;
}

function sameSecret(given, expected) {
  // Digests have one length, so the compare is constant-time for any input.
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {object} opts
 * @param {string} opts.staticDir
 * @param {object} opts.daemon     lib/talk/daemon-client.js (validateCall, submitTask, taskStatus, endCall)
 * @param {{ mint: Function }} opts.minter             lib/talk/elevenlabs.js
 * @param {?object} [opts.stubTasks]                   lib/talk/stub-tasks.js: canned task results instead of the daemon
 * @param {?object} [opts.persona]                     lib/talk/persona.js loadPersona(); null: the page shows the orb
 * @param {?object} [opts.openai]  lib/talk/openai-engine.js; null: a GPT-Live call is voice-unavailable
 * @param {?object} [opts.llm]     the custom LLM; null: /llm answers 503
 * @param {string} opts.llm.secretFile        POLYGRAM_TALK_LLM_SECRET_FILE
 * @param {string} opts.llm.cliproxyConfigFile
 * @param {string} opts.llm.prompt            the talker prompt
 * @param {string} [opts.llm.model]
 * @param {?string} [opts.llm.timeZone]
 * @param {Function} [opts.llm.fetchImpl]
 * @param {number} [opts.llm.firstEventTimeoutMs]
 * @param {?string} [opts.stateDir]  where pending transcript hand-overs survive a restart (finalize.js)
 * @param {?object} [opts.meet]     Google Meet bots: { recall (meet/recall.js client), publicBase, webhookSecretFile, stateDir }; null: off
 * @param {?Function} [opts.diarizerFactory]  optional per-call diarizer factory ({ call, onUtterance, onError })
 * @param {() => number} [opts.now]
 * @param {Function} [opts.setTimer]
 * @param {object} [opts.logger]
 */
function createTalkServer({
  staticDir, daemon, minter, stubTasks = null, persona = null, llm = null, openai = null, stateDir = null,
  diarizerFactory = null, maxCalls = DEFAULT_MAX_CALLS, meet = null, now = Date.now, setTimer = setTimeout, logger = console,
}) {
  let meetManager = null;
  const files = loadStaticFiles(staticDir);
  const finalizer = createFinalizer({ daemon, setTimer, stateDir, now, logger });
  // What the last run could not hand over (the daemon was away) goes now,
  // and the GPT-Live sessions it left open are closed.
  const resumed = finalizer.resume();
  const leftovers = openai ? openai.closeLeftovers() : Promise.resolve();
  const registry = createCallRegistry({
    now, maxCalls,
    onDrop: (call, reason) => {
      stubTasks?.cancel(call);
      if (call.diarizer) logSpeakerStats(call);
      call.diarizer?.close?.();
      // A call the page ended before it ever talked (no custom-LLM request,
      // no task) never started: the daemon gives its single-use start token
      // back. The page's automatic start stands down to the orb button when
      // the WebView refuses the microphone or audio before a tap, and that
      // tap uses the same link. A GPT-Live call started once its session
      // was created.
      const talked = call.engine === 'openai' ? call.liveStarted === true : call.llm.total > 0;
      const handOver = reason === 'page-end' && !talked && call.taskCount === 0 ? 'not-started' : reason;
      const trigger = call.endTrigger ? ` trigger=${call.endTrigger}` : '';
      // A call that ends while its page is hidden: what kept working until then.
      logHidden(call, ' ended=1');
      logger.log?.(`[talk] call end ref=${ref(call.callId)} reason=${handOver}${trigger} tasks=${call.taskCount} llm=${call.llm.total} s=${Math.round((now() - call.openedAt) / 1000)} engine=${call.engine}`);
      if (call.meeting) meetManager?.onDrop(call, reason);
      if (call.live || call.connecting) void openai?.end(call, { quick: reason === 'service-stop' });
      void finalizer.finalize(call, handOver);
    },
  });
  const sweeper = setInterval(() => registry.sweep(), 15_000);
  sweeper.unref?.();
  let startWindow = { since: 0, total: 0, clients: new Map() };

  // A refused start is not counted, so a client over its own limit does not
  // also spend the global budget.
  function startAllowed(client) {
    const t = now();
    if (t - startWindow.since >= START_WINDOW_MS) startWindow = { since: t, total: 0, clients: new Map() };
    const used = startWindow.clients.get(client) || 0;
    if (used >= MAX_STARTS_PER_CLIENT || startWindow.total >= MAX_STARTS_PER_WINDOW) return false;
    if (used > 0 || startWindow.clients.size < MAX_TRACKED_CLIENTS) startWindow.clients.set(client, used + 1);
    startWindow.total += 1;
    return true;
  }

  // Starts past the capacity check and not yet open (or refused).
  let starting = 0;

  async function callStart(body, client) {
    if (!startAllowed(client)) return [429, { error: 'busy' }];
    const { initData, startToken } = body;
    if (typeof initData !== 'string' || !initData || typeof startToken !== 'string' || !startToken || startToken.length > MAX_START_TOKEN_CHARS) {
      return [400, { error: 'bad-request' }];
    }
    // Full: any member of a group may call, so a new call never drops
    // someone else's live one; it is refused before the daemon sees its
    // link, which then still works. Starts still on their way count too,
    // so two at once cannot both take the last place.
    registry.sweep();
    if (registry.size() + starting + (meetManager ? meetManager.pending() : 0) >= maxCalls) {
      logger.log?.(`[talk] call start refused code=FULL calls=${registry.size()} starting=${starting}`);
      return [503, { error: 'full' }];
    }
    starting += 1;
    try {
      return await openCall({ initData, startToken });
    } finally {
      starting -= 1;
    }
  }

  // Ask-who counts for a call with the diarizer on: prompts said, dropped
  // as stale, new-voice utterances ignored as likely echo, new voices that
  // never persisted. Counts only.
  function logSpeakerStats(call) {
    let s;
    try { s = call.speakers?.stats?.(); } catch { return; }
    if (!s) return;
    logger.log?.(`[talk] speakers ref=${ref(call.callId)} voices=${s.voices} prompts_sent=${s.promptsSent} prompts_stale=${s.promptsStale}`
      + ` echo_suppressed=${s.echoSuppressed} persistence_suppressed=${s.persistenceSuppressed}`);
  }

  function attachSpeakers(opened) {
    opened.speakers = createSpeakerTracker({
      callerName: opened.callerName,
      now,
      onNewSpeaker: ({ speakerId, at }) => opened.live?.controller?.notifyNewSpeaker?.(speakerId, { at }),
      onSpeakerSwitch: (info) => opened.live?.controller?.notifySpeakerSwitch?.(info),
      onSpeakerNamed: (info) => opened.live?.controller?.notifySpeakerNamed?.(info),
    });
    if (typeof diarizerFactory === 'function') {
      opened.diarizer = diarizerFactory({
        call: opened,
        onUtterance: (segments, meta) => {
          if (registry.peek(opened.callId) !== opened) return;
          const winner = opened.speakers.observeUtterance(segments, { echo: meta?.echo === true, at: meta?.endAt ?? null });
          if (winner && opened.pendingTurnSpeakers?.length) {
            for (const idx of opened.pendingTurnSpeakers.splice(0)) {
              opened.turnSpeakers?.set(idx, winner.id);
            }
          }
        },
        onError: () => {
          if (registry.peek(opened.callId) !== opened) return;
          if (opened.pendingTurnSpeakers?.length) opened.pendingTurnSpeakers.length = 0;
          opened.speakers.noteDiarizerError();
        },
      });
    }
  }

  async function openCall({ initData, startToken }) {
    const t0 = now();
    let call;
    try {
      call = await daemon.validateCall({ initData, startToken });
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'DAEMON_ERROR';
      const cause = typeof err?.cause === 'string' ? ` cause=${err.cause}` : '';
      logger.log?.(`[talk] call start refused code=${code}${cause}`);
      const reason = START_REFUSALS[code];
      return reason ? [403, { error: reason }] : [503, { error: 'daemon-unavailable' }];
    }
    // The caller's earlier calls this one ended in the daemon end here too,
    // so their transcripts are handed over now.
    const superseded = new Set(call.superseded || []);
    if (superseded.size) {
      for (const open of registry.list()) if (superseded.has(callKeyOf(open.callId))) registry.end(open.callId, 'superseded');
    }
    if (call.engine === 'openai') {
      if (!openai) {
        logger.error?.(`[talk] call start ref=${ref(call.callId)} code=OPENAI_NOT_CONFIGURED`);
        void finalizer.finalize({ callId: call.callId }, 'not-started');
        return [502, { error: 'voice-unavailable' }];
      }
      const opened = registry.open(call.callId, {
        callerName: call.callerName, chatLabel: call.chatLabel, context: call.context, engine: 'openai', openai: call.openai, silenceEndS: call.silenceEndS,
        maxDurationS: call.maxDurationS, place: call.place, roles: call.roles,
      });
      attachSpeakers(opened);
      logger.log?.(`[talk] call start ref=${ref(call.callId)} engine=openai ms=${now() - t0} context_chars=${call.context?.length || 0}`);
      return [200, { engine: 'openai', callId: call.callId, chatLabel: call.chatLabel, ...(call.chatLink ? { chatLink: call.chatLink } : {}) }];
    }
    let conversationToken;
    try {
      conversationToken = await minter.mint();
    } catch (err) {
      logger.error?.(`[talk] conversation token failed ref=${ref(call.callId)} code=${err?.code || 'unknown'}`);
      // The call never started: the daemon ends it and gives the start
      // token back, so the same link can be tried again.
      void finalizer.finalize({ callId: call.callId }, 'not-started');
      return [502, { error: 'voice-unavailable' }];
    }
    const opened = registry.open(call.callId, {
      callerName: call.callerName, chatLabel: call.chatLabel, context: call.context, silenceEndS: call.silenceEndS, maxDurationS: call.maxDurationS,
      place: call.place,
    });
    attachSpeakers(opened);
    logger.log?.(`[talk] call start ref=${ref(call.callId)} ms=${now() - t0} context_chars=${call.context?.length || 0}`);
    return [200, {
      engine: 'elevenlabs', conversationToken, callId: call.callId, callRef: opened.callRef, chatLabel: call.chatLabel,
      ...(call.chatLink ? { chatLink: call.chatLink } : {}),
    }];
  }

  // What on the page ended the call (End, a closing WebView, a lost
  // session…), for the log only: one short word, never free text.
  const END_TRIGGER = /^[a-z][a-z-]{0,23}$/;

  function callEnd(body) {
    const call = registry.get(body.callId);
    if (call?.meeting) return [404, { error: 'unknown-call' }];
    if (call && typeof body.trigger === 'string' && END_TRIGGER.test(body.trigger)) call.endTrigger = body.trigger;
    return [200, { ended: registry.end(body.callId, 'page-end') }];
  }

  function liveCall(body) {
    const call = registry.get(body.callId);
    // A Meet bot's call is the meet manager's: never the call page's API.
    if (call?.meeting) return null;
    if (call) registry.touch(call);
    return call;
  }

  function callPing(body) {
    // The page heard the caller at speech level since its last heartbeat: a
    // sentence may be in progress. Noted before the sweep that may end it.
    if (body.speaking === true) registry.voice(registry.peek(body.callId));
    const live = liveCall(body);
    if (live) {
      if (live.hiddenStats) live.hiddenStats.pings += 1;
      return [200, { ok: true }];
    }
    // A call that ended for silence: the page says so instead of "ended".
    const ended = registry.ended(body.callId);
    if (ended?.reason === 'silence') return [404, { error: 'ended', reason: 'silence', minutes: Math.round(ended.silenceEndS / 60) }];
    // A minute cap left the call less than an hour, and that time is up.
    if (ended?.reason === 'time-limit') return [404, { error: 'ended', reason: 'time-limit' }];
    return [404, { error: 'unknown-call' }];
  }

  function callMute(body) {
    if (typeof body.muted !== 'boolean') return [400, { error: 'bad-request' }];
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    registry.mute(call, body.muted);
    call.live?.controller?.setMuted?.(body.muted);
    return [200, { ok: true, muted: body.muted }];
  }

  // The page hidden or shown again. A phone keeps its call while hidden (an
  // experiment, 2026-12-02): this logs each change and, once no source
  // hides the page any more, what kept working meanwhile: heartbeats,
  // relayed audio chunks (ElevenLabs) and, through the GPT-Live controller,
  // reflected microphone chunks. Counts only.
  const VISIBILITY_SOURCES = new Set(['page', 'telegram']);
  function callVisibility(body) {
    if (typeof body.hidden !== 'boolean' || !VISIBILITY_SOURCES.has(body.source)
      || typeof body.platform !== 'string' || !/^[a-z_]{0,20}$/.test(body.platform)) return [400, { error: 'bad-request' }];
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    const platform = body.platform || 'unknown';
    logger.log?.(`[talk] call visibility ref=${ref(call.callId)} hidden=${body.hidden ? 1 : 0} source=${body.source} platform=${platform}`);
    call.hiddenBy = { ...(call.hiddenBy || {}), [body.source]: body.hidden };
    const anyHidden = Object.values(call.hiddenBy).some(Boolean);
    if (anyHidden && !call.hiddenStats) {
      call.hiddenStats = { since: now(), pings: 0, audio: 0, platform };
      call.live?.controller?.noteHidden?.(true);
    } else if (!anyHidden && call.hiddenStats) {
      logHidden(call);
    }
    return [200, { ok: true }];
  }
  function logHidden(call, suffix = '') {
    const h = call.hiddenStats;
    if (!h) return;
    call.hiddenStats = null;
    logger.log?.(`[talk] call was hidden ref=${ref(call.callId)} s=${Math.round((now() - h.since) / 1000)} pings=${h.pings} audio=${h.audio} platform=${h.platform}${suffix}`);
    call.live?.controller?.noteHidden?.(false);
  }

  function callBargeIn(body) {
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    call.live?.controller?.bargeIn?.();
    return [200, { ok: true }];
  }

  function callPause(body) {
    if (typeof body.paused !== 'boolean') return [400, { error: 'bad-request' }];
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    registry.hold(call, body.paused);
    call.live?.controller?.setHeld?.(body.paused);
    return [200, { ok: true, paused: body.paused }];
  }

  // What the page is told about a GPT-Live session that could not start.
  // A refused offer is retried once by the page, with a data channel.
  const CONNECT_REFUSALS = Object.freeze({ OPENAI_REJECTED: [422, 'offer-rejected'] });

  async function callConnect(body) {
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    const offer = body.sdp;
    if (call.engine !== 'openai' || typeof offer !== 'string' || !offer.startsWith('v=0') || offer.length > MAX_OFFER_CHARS) {
      return [400, { error: 'bad-request' }];
    }
    if (call.live || call.connecting) return [409, { error: 'already-connected' }];
    if ((call.connectAttempts || 0) >= MAX_CONNECT_ATTEMPTS) return [429, { error: 'too-many-attempts' }];
    call.connectAttempts = (call.connectAttempts || 0) + 1;
    call.connecting = true;
    const t0 = now();
    let answer;
    try {
      ({ answer } = await openai.connect(call, offer, {
        submit: (task, options) => submitTask(call, task, options),
        refresh: (taskId) => refreshTask(call, taskId),
        onEnded: (reason) => registry.end(call.callId, reason),
        onHeard: () => registry.heard(call),
        onVoice: () => registry.voice(call),
      }));
    } catch (err) {
      if (registry.get(call.callId) !== call) return [404, { error: 'unknown-call' }];
      const code = typeof err?.code === 'string' ? err.code : 'unknown';
      const api = `${err?.apiCode ? ` api_code=${err.apiCode}` : ''}${err?.apiParam ? ` api_param=${err.apiParam}` : ''}`;
      logger.error?.(`[talk] openai connect failed ref=${ref(call.callId)} code=${code}${api} data_channel=${offerHasDataChannel(offer) ? 1 : 0} ms=${now() - t0}`);
      const [status, error] = CONNECT_REFUSALS[code] || [502, 'voice-unavailable'];
      return [status, { error }];
    } finally {
      call.connecting = false;
    }
    // The page ended the call while its session was being created.
    if (registry.get(call.callId) !== call) {
      void openai.end(call);
      return [404, { error: 'unknown-call' }];
    }
    call.liveStarted = true;
    logger.log?.(`[talk] openai connect ref=${ref(call.callId)} data_channel=${offerHasDataChannel(offer) ? 1 : 0} ms=${now() - t0}`);
    return [200, { answer }];
  }

  function allowAudioChunk(call) {
    const t = now();
    const rate = call.audioRate;
    if (!rate) return true;
    if (t - rate.minuteStart >= 60_000) { rate.minuteStart = t; rate.minuteCount = 0; }
    rate.recent = rate.recent.filter((ts) => t - ts < AUDIO_BURST_WINDOW_MS);
    if (rate.recent.length >= MAX_AUDIO_CHUNKS_BURST || rate.minuteCount >= MAX_AUDIO_CHUNKS_PER_MINUTE) return false;
    rate.recent.push(t);
    rate.minuteCount += 1;
    return true;
  }

  function callAudio(body) {
    // Keeps the call alive (touch) without moving heardAt, so room noise
    // never defeats the silence-end timer.
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    if (call.engine !== 'elevenlabs') return [400, { error: 'bad-request' }];
    if (body.rate !== 16000 || typeof body.pcm !== 'string' || !body.pcm || body.pcm.length > MAX_AUDIO_BASE64_CHARS) {
      return [400, { error: 'bad-request' }];
    }
    if (body.talkerSpeaking !== undefined && typeof body.talkerSpeaking !== 'boolean') {
      return [400, { error: 'bad-request' }];
    }
    if (!BASE64_SHAPE.test(body.pcm) || (body.pcm.length & 3) !== 0) {
      return [400, { error: 'bad-request' }];
    }
    const pcm = Buffer.from(body.pcm, 'base64');
    if (pcm.length === 0 || (pcm.length & 1) !== 0 || pcm.length > MAX_AUDIO_PCM_BYTES) {
      return [400, { error: 'bad-request' }];
    }
    if (!allowAudioChunk(call)) return [429, { error: 'rate-limited' }];
    if (call.hiddenStats) call.hiddenStats.audio += 1;
    call.diarizer?.feed?.(pcm, { rate: 16000, talkerSpeaking: body.talkerSpeaking === true, at: now() });
    return [200, { ok: true }];
  }

  /**
   * Numbers a task, records it and hands it to the daemon (or the stub).
   * Shared by the page's ask_agent (ElevenLabs) and the GPT-Live backend's.
   * `confirmedByVoice`: the talker read the request back and the caller
   * said yes (the agent then treats it like the same typed request).
   * @returns {Promise<{ taskId: string, speakerName?: string } | { error: 'too-long'|'too-many-tasks'|'call-ended' }>}
   */
  // The daemon's refusals of a role that the model is told about at once
  // (it says the role could not be asked), instead of a task that fails later.
  const ROLE_REFUSALS = Object.freeze({ VOICE_CALL_UNKNOWN_ROLE: 'unknown-role', VOICE_CALL_NOT_MEMBER: 'not-member' });

  async function submitTask(call, rawTask, { confirmedByVoice = false, speakerLabel: givenLabel = null, role = null } = {}) {
    const task = typeof rawTask === 'string' ? rawTask.trim() : '';
    if (!task || task.length > MAX_TASK_CHARS) return { error: 'too-long' };
    if (call.taskCount >= MAX_TASKS_PER_CALL) return { error: 'too-many-tasks' };
    if (call.diarizer) {
      let timedOut = false;
      try {
        call.diarizer.commit?.();
        const settled = await call.diarizer.settle?.(DIARIZE_SETTLE_MS);
        if (settled && settled.timedOut === true) timedOut = true;
      } catch {
        timedOut = true;
      }
      if (timedOut) call.speakers?.noteDiarizerError?.();
      if (registry.peek(call.callId) !== call) return { error: 'call-ended' };
      if (call.taskCount >= MAX_TASKS_PER_CALL) return { error: 'too-many-tasks' };
    }
    // A Meet chat question names its sender; any other task, who spoke.
    const speakerLabel = givenLabel || (call.speakers ? call.speakers.taskSpeakerLabel() : null);
    const labeledTask = speakerLabel && !task.startsWith(`${speakerLabel}: `)
      ? `${speakerLabel}: ${task}`.slice(0, MAX_TASK_CHARS)
      : task;
    const confirmed = confirmedByVoice === true;
    const speakerName = speakerLabel || call.callerName || '';
    if (stubTasks) {
      const taskId = stubTasks.submit(call, labeledTask);
      logger.log?.(`[talk] task ref=${ref(call.callId)} id=${taskId} submitted (stub)`);
      return { taskId, speakerName };
    }
    // The service numbers the task and records it before the daemon hears of
    // it: ask_agent does not wait, so a task that could not be handed over
    // must still reach the talker, as a failed result.
    call.taskCount += 1;
    const taskId = `t${call.taskCount}`;
    // The role asked, if any: the talker's task list says whose task it is.
    const entry = { task, state: 'pending', result: null, submittedAt: now(), speakerName, ...(role ? { role } : {}) };
    call.tasks.set(taskId, entry);
    const t0 = now();
    try {
      await daemon.submitTask({
        callId: call.callId,
        taskId,
        task: labeledTask,
        ...(confirmed ? { confirmedByVoice: true } : {}),
        ...(role ? { role } : {}),
      });
      logger.log?.(`[talk] task ref=${ref(call.callId)} id=${taskId} submitted ms=${now() - t0} confirmed=${confirmed ? 1 : 0}${speakerLabel ? ' labeled=1' : ''}${role ? ` role=${role}` : ''}`);
    } catch (err) {
      if (role && Object.hasOwn(ROLE_REFUSALS, err?.code)) {
        call.tasks.delete(taskId);
        logger.log?.(`[talk] task ref=${ref(call.callId)} id=${taskId} role refused code=${err.code}`);
        return { error: ROLE_REFUSALS[err.code] };
      }
      entry.state = 'failed';
      logger.error?.(`[talk] task ref=${ref(call.callId)} id=${taskId} refused code=${err?.code || 'unknown'}`);
    }
    return { taskId, speakerName };
  }

  /**
   * A task's state, asking the daemon while it is pending.
   * @returns {Promise<?{ state: string, result?: string }>} null for an unknown task
   */
  async function refreshTask(call, taskId) {
    if (stubTasks) return typeof taskId === 'string' ? stubTasks.status(call, taskId) : null;
    const entry = typeof taskId === 'string' ? call.tasks.get(taskId) : null;
    if (!entry) return null;
    if (entry.state === 'pending') {
      try {
        const status = await daemon.taskStatus({ callId: call.callId, taskId });
        if (status.state === 'pending') {
          entry.progress = status.progress || null;
          entry.progressAt = now();
          // Queued (with its place in its session's queue) or running.
          entry.phase = status.phase || null;
          entry.position = status.phase === 'queued' ? status.position ?? null : null;
          // The daemon still has it running: it holds a silent call open
          // (calls.js). A poll the daemon refuses does not count.
          entry.lastPolledAt = now();
        } else {
          Object.assign(entry, { state: status.state, result: status.result ?? null, progress: null });
          // A settled task restarts the call's silence clock.
          registry.heard(call);
          logger.log?.(`[talk] task ref=${ref(call.callId)} id=${taskId} ${status.state} s=${Math.round((now() - entry.submittedAt) / 1000)}`);
        }
      } catch (err) {
        // The daemon is restarting: still pending as far as the talker knows.
        logger.log?.(`[talk] task status ref=${ref(call.callId)} id=${taskId} code=${err?.code || 'unknown'}`);
      }
    }
    if (entry.state === 'done') return { state: 'done', result: entry.result || '' };
    if (entry.state !== 'pending') return { state: entry.state };
    const out = { state: 'pending' };
    if (entry.phase) out.phase = entry.phase;
    if (entry.position) out.position = entry.position;
    const progress = progressNow(entry);
    if (progress) out.progress = progress;
    return out;
  }

  // A task's last known progress, its seconds counted on to now.
  function progressNow(entry) {
    if (!entry.progress) return null;
    return { label: entry.progress.label, elapsedS: entry.progress.elapsedS + Math.max(0, Math.floor((now() - entry.progressAt) / 1000)) };
  }

  // The call's pending tasks with their progress. GPT-Live hands its tasks
  // over itself (and keeps them fresh), so its page has no ids to poll.
  function callTasks(body) {
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    const tasks = [];
    for (const [taskId, entry] of call.tasks || []) {
      if (entry.state !== 'pending') continue;
      const progress = progressNow(entry);
      tasks.push(progress ? { taskId, progress } : { taskId });
    }
    // A result waits for a paused GPT-Live session to wake: the page asks
    // the caller to say something.
    const resultReady = call.live?.controller?.state?.().resultReady === true;
    return [200, resultReady ? { tasks, resultReady: true } : { tasks }];
  }

  async function taskSubmit(body) {
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    const out = await submitTask(call, body.task, { confirmedByVoice: body.confirmedByVoice === true });
    if (out.error === 'call-ended') return [404, { error: 'unknown-call' }];
    if (out.error === 'too-many-tasks') return [429, { error: 'too-many-tasks' }];
    if (out.error) return [400, { error: 'bad-request' }];
    return [200, { taskId: out.taskId }];
  }

  async function taskStatus(body) {
    const call = liveCall(body);
    if (!call) return [404, { error: 'unknown-call' }];
    const status = await refreshTask(call, body.taskId);
    return status ? [200, status] : [404, { error: 'unknown-task' }];
  }

  // A persona image answers only under its current content version: an old
  // or missing ?v= must not get today's bytes with a year-long cache.
  function personaFile(url) {
    const file = persona?.files.get(url.pathname);
    if (!file) return null;
    if (file.version && url.searchParams.getAll('v').join() !== file.version) return null;
    return file;
  }

  const meetRoute = (name) => (body) => (meetManager ? meetManager[name](body) : [404, { error: 'not-found' }]);
  const API = {
    '/api/meet/token': meetRoute('pageToken'),
    '/api/meet/connect': meetRoute('pageConnect'),
    '/api/meet/next': meetRoute('pageNext'),
    '/api/meet/report': meetRoute('pageReport'),
    '/api/call/start': callStart,
    '/api/call/connect': callConnect,
    '/api/call/audio': callAudio,
    '/api/call/ping': callPing,
    '/api/call/mute': callMute,
    '/api/call/pause': callPause,
    '/api/call/visibility': callVisibility,
    '/api/call/barge-in': callBargeIn,
    '/api/call/tasks': callTasks,
    '/api/call/end': callEnd,
    '/api/task': taskSubmit,
    '/api/task/status': taskStatus,
  };

  // ── custom LLM ──────────────────────────────────────────────────────
  let authLoggedAt = -Infinity;
  const llmModel = llm?.model || DEFAULT_LLM_MODEL;
  const fetchImpl = llm?.fetchImpl || globalThis.fetch;

  function sendFallback(res, { text }) {
    if (res.destroyed) return;
    const body = shim.fallbackStream({ text, model: llmModel });
    res.writeHead(200, { ...COMMON_HEADERS, ...shim.SSE_HEADERS });
    res.end(body);
  }

  function allowLlmRequest(call) {
    const t = now();
    const counters = call.llm;
    if (t - counters.windowStart >= 60_000) { counters.windowStart = t; counters.windowCount = 0; }
    if (counters.total >= MAX_LLM_REQUESTS_PER_CALL) return 'limit';
    if (counters.windowCount >= MAX_LLM_REQUESTS_PER_MINUTE) return 'rate';
    counters.total += 1;
    counters.windowCount += 1;
    return null;
  }

  async function llmCompletion(req, res) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
    if (!llm) return sendJson(res, 503, { error: 'llm-unavailable' });
    let secret;
    try { secret = readLlmSecret(llm.secretFile); } catch (err) {
      logger.error?.(`[talk] llm secret unavailable code=${err?.code || 'unknown'}`);
      return sendJson(res, 503, { error: 'llm-unavailable' });
    }
    // The credential is checked before the (large) body is read.
    const header = String(req.headers.authorization || '');
    const given = /^Bearer [\x21-\x7E]{1,512}$/.test(header) ? header.slice(7) : '';
    if (!given || !sameSecret(given, secret)) {
      if (now() - authLoggedAt >= AUTH_LOG_INTERVAL_MS) {
        authLoggedAt = now();
        logger.log?.(`[talk] llm refused code=AUTH ${authShape(req)}`);
      }
      res.setHeader('connection', 'close');
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    if (!/^application\/json(\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return sendJson(res, 415, { error: 'unsupported-media-type' });
    }
    const read = await readJsonBody(req, MAX_LLM_BODY_BYTES);
    if (read.status === 413) {
      res.setHeader('connection', 'close');
      res.once('finish', () => req.destroy());
      return sendJson(res, 413, { error: 'too-large' });
    }
    if (read.status) return sendJson(res, read.status, { error: 'bad-request' });
    const body = read.value;
    const call = registry.byRef(body.elevenlabs_extra_body?.callRef);
    if (!call) return sendJson(res, 404, { error: 'unknown-call' });
    registry.touch(call);
    // The conversation as ElevenLabs holds it is the transcript so far; the
    // answer streamed below is added once it is complete. Requests can
    // overlap (a barge-in starts the next before the last has ended): only
    // the newest one writes the transcript.
    const seq = (call.llmSeq = (call.llmSeq || 0) + 1);
    // The caller's words: a request with a new caller turn. ElevenLabs'
    // turn-timeout requests and result markers are not turns, so silence
    // and room noise do not count.
    const callerTurnCount = shim.callerTurns(body.messages);
    const prevHeard = call.callerTurnsHeard || 0;
    if (callerTurnCount > prevHeard) {
      call.callerTurnsHeard = callerTurnCount;
      registry.heard(call);
      // Non-blocking flush on a new caller turn (never on `again=` repeats).
      call.diarizer?.commit?.();
      // When diarization is still in flight (~2.5 s REST lag), defer binding
      // these turns until onUtterance lands instead of stamping the previous
      // speaker permanently onto turnSpeakers.
      if (call.diarizer?.isBusy?.() === true && call.pendingTurnSpeakers) {
        for (let idx = prevHeard; idx < callerTurnCount; idx += 1) {
          call.pendingTurnSpeakers.push(idx);
        }
      } else {
        const activeId = call.speakers?.activeSpeakerId?.() || null;
        if (activeId && call.turnSpeakers) {
          for (let idx = prevHeard; idx < callerTurnCount; idx += 1) {
            if (!call.turnSpeakers.has(idx)) call.turnSpeakers.set(idx, activeId);
          }
        }
      }
    }
    call.turns = shim.boundTurns(shim.extractTurns(body.messages, call));
    call.lastReply = null;
    const quiet = shim.quietTurn({ messages: body.messages, tools: body.tools, call, model: llmModel, now: now() });
    if (quiet) {
      if (!res.destroyed) {
        res.writeHead(200, { ...COMMON_HEADERS, ...shim.SSE_HEADERS });
        res.end(quiet.stream);
      }
      if (quiet.text) {
        call.lastReply = [{ kind: 'talker', text: quiet.text }];
        registry.heard(call);
      }
      // Counted per task, whatever the caller says in between.
      shim.markStillWorking(quiet.tasks, now());
      logger.log?.(`[talk] llm ref=${ref(call.callId)} quiet=${quiet.kind}`);
      return undefined;
    }
    const askWhoId = call.speakers?.pendingAskWho?.() || null;
    const { payload, language, shape } = shim.buildUpstreamRequest({
      body, call, prompt: llm.prompt, model: llmModel, now: now(), timeZone: llm.timeZone || null,
    });
    const limited = allowLlmRequest(call);
    if (limited) {
      logger.log?.(`[talk] llm ref=${ref(call.callId)} code=${limited === 'limit' ? 'CALL_LIMIT' : 'RATE_LIMIT'}`);
      sendFallback(res, { text: shim.FALLBACK[limited === 'limit' ? 'limit' : 'retry'][language] });
      if (limited === 'limit') scheduleEnd(call, 'limit');
      return undefined;
    }
    let upstream;
    try { upstream = readCliproxyConfig(llm.cliproxyConfigFile); } catch (err) {
      upstream = { error: err?.code || 'CLIPROXY_CONFIG' };
    }
    const t0 = now();
    let outcome;
    if (upstream.error || !upstream.enabled) {
      outcome = { committed: false, ok: false, code: upstream.error || 'CLIPROXY_DISABLED', firstEventMs: null, reply: { text: '', toolCalls: [] } };
    } else {
      outcome = await shim.relayCompletion({
        fetchImpl, url: `${upstream.baseUrl}/v1/chat/completions`, clientKey: upstream.clientKey, payload, res, now,
        headers: { ...COMMON_HEADERS, ...shim.SSE_HEADERS },
        ...(llm.firstEventTimeoutMs ? { firstEventTimeoutMs: llm.firstEventTimeoutMs } : {}),
      });
    }
    // ElevenLabs may ask for the same turn again (the log of Ivan's call on
    // 0.62.1 had four requests for one): `again=` counts the requests that
    // repeat the previous one's conversation, so latency can be traced to it.
    const turn = shim.callerTurns(body.messages);
    const turnKey = `${turn}:${payload.messages.length}`;
    call.llmAgain = call.llmTurnKey === turnKey ? (call.llmAgain || 0) + 1 : 0;
    call.llmTurnKey = turnKey;
    const tags = `ref=${ref(call.callId)} messages=${payload.messages.length} tools=${payload.tools?.length || 0} turn=${turn}`
      + `${call.llmAgain ? ` again=${call.llmAgain}` : ''}${shape ? ` shape=${shape}` : ''}`;
    if (outcome.code === 'CLIENT_CLOSED') {
      // A barge-in or a dropped connection: neither a failure nor an answer.
      logger.log?.(`[talk] llm ${tags} code=CLIENT_CLOSED ms=${now() - t0}`);
      if (!res.writableEnded) res.end();
      return undefined;
    }
    if (outcome.committed) {
      call.llm.failures = 0;
      // A stream cut after it began still ends cleanly for ElevenLabs, and
      // one that ended without its [DONE] gets it.
      if (!outcome.done && !res.writableEnded) res.write(outcome.ok ? 'data: [DONE]\n\n' : shim.closingChunk(llmModel, outcome.reply));
      if (!res.writableEnded) res.end();
      if (seq === call.llmSeq) call.lastReply = replyTurns(outcome.reply);
      // The talker spoke.
      if (outcome.reply?.text?.trim()) {
        registry.heard(call);
        if (askWhoId) call.speakers?.markAskWhoDelivered?.(askWhoId);
      }
      if (outcome.ok && seq === call.llmSeq && call.speakers) {
        const nameCalls = (outcome.reply?.toolCalls || []).filter((tc) => tc?.name === 'name_speaker').slice(0, 2);
        const parsed = [];
        for (const tc of nameCalls) {
          try {
            const args = JSON.parse(tc.arguments);
            if (typeof args?.name === 'string' && args.name.trim()) {
              parsed.push({
                name: args.name,
                previousName: typeof args.previous_name === 'string' ? args.previous_name : undefined,
              });
            }
          } catch { /* ignore malformed tool arguments */ }
        }
        if (parsed.length) {
          const applyNames = () => {
            if (registry.peek(call.callId) !== call) return;
            for (const item of parsed) {
              if ((call.nameSpeakerCalls || 0) >= MAX_NAME_SPEAKER_PER_CALL) break;
              call.nameSpeakerCalls = (call.nameSpeakerCalls || 0) + 1;
              call.speakers.nameSpeaker(item.name, { previousName: item.previousName, source: 'tool' });
            }
          };
          if (call.diarizer) {
            void (async () => {
              try {
                call.diarizer.commit?.();
                await call.diarizer.settle?.(DIARIZE_SETTLE_MS);
              } catch { /* ignore diarizer errors */ }
              applyNames();
            })();
          } else {
            applyNames();
          }
        }
      }
      logger.log?.(`[talk] llm ${tags} first_ms=${outcome.firstEventMs} ms=${now() - t0}${outcome.ok ? '' : ` code=${outcome.code}`}`);
      return undefined;
    }
    call.llm.failures += 1;
    logger.error?.(`[talk] llm ${tags} code=${outcome.code} failures=${call.llm.failures} ms=${now() - t0}`);
    sendFallback(res, { text: shim.FALLBACK.retry[language] });
    return undefined;
  }

  function replyTurns(reply) {
    const turns = [];
    const text = reply.text.replace(/\s+/g, ' ').trim();
    if (text) turns.push({ kind: 'talker', text });
    for (const tool of reply.toolCalls) {
      if (tool?.name !== 'ask_agent') continue;
      let task = '';
      try { task = JSON.parse(tool.arguments)?.task; } catch { task = ''; }
      if (typeof task === 'string' && task.trim()) turns.push({ kind: 'task', text: task.replace(/\s+/g, ' ').trim() });
    }
    return turns;
  }

  function scheduleEnd(call, reason) {
    if (call.endTimer) return;
    call.endTimer = setTimer(() => registry.end(call.callId, reason), END_CALL_GRACE_MS);
    call.endTimer?.unref?.();
  }

  function send(res, status, headers, body) {
    res.writeHead(status, { ...COMMON_HEADERS, ...headers });
    res.end(body);
  }

  function sendJson(res, status, obj) {
    send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(obj));
  }

  // A body as text, or null past maxBytes (the connection then closes).
  function readRawBody(req, maxBytes) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (value) => { if (!done) { done = true; resolve(value); } };
      req.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        if (size > maxBytes) { req.pause(); finish(null); return; }
        chunks.push(chunk);
      });
      req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => finish(null));
    });
  }

  function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (value) => { if (!done) { done = true; resolve(value); } };
      req.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        // Answer now and stop reading; the connection closes after the reply.
        if (size > maxBytes) { req.pause(); finish({ status: 413 }); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(value && typeof value === 'object' && !Array.isArray(value) ? { value } : { status: 400 });
        } catch { finish({ status: 400 }); }
      });
      req.on('error', () => finish({ status: 400 }));
    });
  }

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://talk.invalid'); } catch { return sendJson(res, 400, { error: 'bad-request' }); }
    const { pathname } = url;

    if (pathname === '/llm/v1/chat/completions') return llmCompletion(req, res);
    if (pathname.startsWith('/llm/')) return sendJson(res, 404, { error: 'not-found' });

    // Recall's webhook for a meeting: the raw body is what its signature covers.
    if (meetManager && pathname.startsWith('/meet/events/') && req.method === 'POST') {
      const raw = await readRawBody(req, MEET_EVENT_MAX_BYTES);
      if (raw === null) return sendJson(res, 413, { error: 'too-large' });
      const [status, payload] = meetManager.webhook(pathname.slice('/meet/events/'.length), req.headers, raw);
      return sendJson(res, status, payload);
    }
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { 'content-type': 'text/plain; charset=utf-8' }, 'Method not allowed');
      if (pathname === '/healthz') return send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'ok');
      // The Meet bot page and its files, from the same allowlist.
      const meetPage = meetManager && pathname.startsWith('/meet/bot/') ? `/${pathname.slice('/meet/bot/'.length) || 'meet-bot.html'}` : null;
      const file = (meetPage ? files.get(meetPage) : files.get(pathname)) || (meetPage ? null : personaFile(url));
      if (!file) return send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'Not found');
      const headers = { 'content-type': file.type, 'cache-control': file.cache, 'content-length': file.body.length };
      if (meetPage === '/meet-bot.html') {
        headers['content-security-policy'] = MEET_PAGE_CSP;
        headers['content-security-policy-report-only'] = MEET_PAGE_STRICT_CSP;
      } else if (file.html) headers['content-security-policy'] = PAGE_CSP;
      return send(res, 200, headers, req.method === 'HEAD' ? undefined : file.body);
    }

    const route = Object.hasOwn(API, pathname) ? API[pathname] : null;
    if (!route) return sendJson(res, 404, { error: 'not-found' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
    if (!/^application\/json(\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return sendJson(res, 415, { error: 'unsupported-media-type' });
    }
    const maxBytes = pathname === '/api/call/connect' || pathname === '/api/meet/connect'
      ? MAX_CONNECT_BODY_BYTES
      : pathname === '/api/call/audio'
        ? MAX_AUDIO_BODY_BYTES
        : MAX_BODY_BYTES;
    const body = await readJsonBody(req, maxBytes);
    if (body.status === 413) {
      res.setHeader('connection', 'close');
      res.once('finish', () => req.destroy());
      return sendJson(res, 413, { error: 'too-large' });
    }
    if (body.status) return sendJson(res, body.status, { error: 'bad-request' });
    const [status, payload] = await route(body.value, clientOf(req));
    return sendJson(res, status, payload);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      logger.error?.(`[talk] request failed: ${err?.code || err?.name || 'unknown'}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  // Longer than Caddy's upstream keep-alive (2 min): a connection Caddy
  // reuses must still be open here, or a POST to /llm fails with a 502
  // (Caddy does not retry a POST).
  server.keepAliveTimeout = 125_000;

  /**
   * Ends every call and hands its transcript over (service stop). Resolves
   * once the hand-overs settled or `ms` passed.
   */
  if (meet) {
    meetManager = createMeetManager({
      daemon, registry, openai, recall: meet.recall, submitTask, refreshTask,
      publicBase: meet.publicBase, webhookSecretFile: meet.webhookSecretFile || null, stateDir: meet.stateDir || null, maxCalls,
      loginGroupId: meet.loginGroupId || null,
      now, setTimer, logger, ...(meet.pollMs ? { pollMs: meet.pollMs } : {}), ...(meet.statusMs ? { statusMs: meet.statusMs } : {}),
    });
    void meetManager.start();
  }

  function shutdown(ms = 8_000) {
    meetManager?.stop();
    clearInterval(sweeper);
    registry.endAll('service-stop');
    return Promise.all([finalizer.drain(ms), openai ? openai.drain(ms) : null, meetManager ? meetManager.drain(ms) : null]).then(() => {});
  }

  server.on('close', () => clearInterval(sweeper));

  return { server, registry, shutdown, resumed, leftovers };
}

// Whether a WebRTC offer carries a data channel (an SCTP m-line), for the log.
function offerHasDataChannel(sdp) {
  return /^m=application [^\r\n]*(?:SCTP|DTLS\/SCTP)/m.test(String(sdp));
}

module.exports = { createTalkServer, loadStaticFiles, PAGE_CSP, START_REFUSALS };
