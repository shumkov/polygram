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
 *                              → { conversationToken, callId, chatLabel }
 *   POST /api/call/end         { callId } → { ended }
 *   POST /api/task             { callId, task } → { taskId }      (stub, see stub-tasks.js)
 *   POST /api/task/status      { callId, taskId } → { state, result? }
 *
 * The callId the daemon issued is the permission check on every call
 * request. The client of a request is the last X-Forwarded-For hop (the
 * address Caddy appended; earlier hops are whatever the client sent), else
 * the socket peer. API requests must be JSON (a cross-site form cannot send that
 * without a preflight) and at most 16 KB. Logs carry codes, timings and a
 * short call reference, never initData, tokens, keys or task text.
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const { createCallRegistry } = require('./calls');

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
const MAX_START_TOKEN_CHARS = 512;
const MAX_TASK_CHARS = 2000;
const MAX_TASKS_PER_CALL = 30;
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

const COMMON_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

// What the page is told about a refused start. The daemon's own code stays
// in the service log.
const START_REFUSALS = Object.freeze({
  VOICE_CALL_INIT_DATA_EXPIRED: 'expired',
  VOICE_CALL_TOKEN_EXPIRED: 'expired',
  VOICE_CALL_INIT_DATA_INVALID: 'invalid',
  VOICE_CALL_TOKEN_INVALID: 'invalid',
  VOICE_CALL_START_PARAM_MISMATCH: 'invalid',
  VOICE_CALL_NOT_OPERATOR: 'not-allowed',
  VOICE_CALL_NOT_ENABLED: 'unavailable',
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

/**
 * @param {object} opts
 * @param {string} opts.staticDir
 * @param {{ validateCall: Function }} opts.daemon      lib/talk/daemon-client.js
 * @param {{ mint: Function }} opts.minter             lib/talk/elevenlabs.js
 * @param {?object} [opts.stubTasks]                   lib/talk/stub-tasks.js; null: tasks are unavailable
 * @param {?object} [opts.persona]                     lib/talk/persona.js loadPersona(); null: the page shows the orb
 * @param {() => number} [opts.now]
 * @param {object} [opts.logger]
 */
function createTalkServer({ staticDir, daemon, minter, stubTasks = null, persona = null, now = Date.now, logger = console }) {
  const files = loadStaticFiles(staticDir);
  const registry = createCallRegistry({
    now,
    onDrop: (call, reason) => {
      stubTasks?.cancel(call);
      logger.log?.(`[talk] call end ref=${ref(call.callId)} reason=${reason} tasks=${call.taskCount} s=${Math.round((now() - call.openedAt) / 1000)}`);
    },
  });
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

  async function callStart(body, client) {
    if (!startAllowed(client)) return [429, { error: 'busy' }];
    const { initData, startToken } = body;
    if (typeof initData !== 'string' || !initData || typeof startToken !== 'string' || !startToken || startToken.length > MAX_START_TOKEN_CHARS) {
      return [400, { error: 'bad-request' }];
    }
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
    let conversationToken;
    try {
      conversationToken = await minter.mint();
    } catch (err) {
      logger.error?.(`[talk] conversation token failed ref=${ref(call.callId)} code=${err?.code || 'unknown'}`);
      return [502, { error: 'voice-unavailable' }];
    }
    registry.open(call.callId);
    logger.log?.(`[talk] call start ref=${ref(call.callId)} ms=${now() - t0}`);
    return [200, { conversationToken, callId: call.callId, chatLabel: call.chatLabel }];
  }

  function callEnd(body) {
    return [200, { ended: registry.end(body.callId) }];
  }

  function taskSubmit(body) {
    if (!stubTasks) return [501, { error: 'tasks-unavailable' }];
    const call = registry.get(body.callId);
    if (!call) return [404, { error: 'unknown-call' }];
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task || task.length > MAX_TASK_CHARS) return [400, { error: 'bad-request' }];
    if (call.taskCount >= MAX_TASKS_PER_CALL) return [429, { error: 'too-many-tasks' }];
    const taskId = stubTasks.submit(call, task);
    logger.log?.(`[talk] task ref=${ref(call.callId)} id=${taskId} submitted (stub)`);
    return [200, { taskId }];
  }

  function taskStatus(body) {
    if (!stubTasks) return [501, { error: 'tasks-unavailable' }];
    const call = registry.get(body.callId);
    if (!call) return [404, { error: 'unknown-call' }];
    const status = typeof body.taskId === 'string' ? stubTasks.status(call, body.taskId) : null;
    if (!status) return [404, { error: 'unknown-task' }];
    return [200, status];
  }

  // A persona image answers only under its current content version: an old
  // or missing ?v= must not get today's bytes with a year-long cache.
  function personaFile(url) {
    const file = persona?.files.get(url.pathname);
    if (!file) return null;
    if (file.version && url.searchParams.getAll('v').join() !== file.version) return null;
    return file;
  }

  const API = {
    '/api/call/start': callStart,
    '/api/call/end': callEnd,
    '/api/task': taskSubmit,
    '/api/task/status': taskStatus,
  };

  function send(res, status, headers, body) {
    res.writeHead(status, { ...COMMON_HEADERS, ...headers });
    res.end(body);
  }

  function sendJson(res, status, obj) {
    send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(obj));
  }

  function readJsonBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (value) => { if (!done) { done = true; resolve(value); } };
      req.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        // Answer now and stop reading; the connection closes after the reply.
        if (size > MAX_BODY_BYTES) { req.pause(); finish({ status: 413 }); return; }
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

    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { 'content-type': 'text/plain; charset=utf-8' }, 'Method not allowed');
      if (pathname === '/healthz') return send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'ok');
      const file = files.get(pathname) || personaFile(url);
      if (!file) return send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'Not found');
      const headers = { 'content-type': file.type, 'cache-control': file.cache, 'content-length': file.body.length };
      if (file.html) headers['content-security-policy'] = PAGE_CSP;
      return send(res, 200, headers, req.method === 'HEAD' ? undefined : file.body);
    }

    const route = Object.hasOwn(API, pathname) ? API[pathname] : null;
    if (!route) return sendJson(res, 404, { error: 'not-found' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
    if (!/^application\/json(\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return sendJson(res, 415, { error: 'unsupported-media-type' });
    }
    const body = await readJsonBody(req);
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

  return { server, registry };
}

module.exports = { createTalkServer, loadStaticFiles, PAGE_CSP, START_REFUSALS };
