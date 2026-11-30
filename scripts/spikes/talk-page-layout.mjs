#!/usr/bin/env node
// Layout check of the voice call page in headless Chrome at phone sizes,
// portrait and landscape, and in Telegram Desktop's 480×800 Mini App frame.
// For each size it opens the page the way Telegram does (initData in the
// hash), lets the call start against a stub voice client (by itself, else
// with a tap of the orb; the result says which), drives the stage at full
// voice level as the user and as the agent (with --persona, also with a
// task open), and checks that:
//   - nothing the stage draws touches the canvas edge (a hard cut-off line);
//   - the canvas (and the persona's sticker) lies inside the viewport, and
//     the page does not scroll either way;
//   - the stage ends above the status line, and the stage, the status line
//     and an open task's chip sit above the call buttons;
//   - with --persona, the persona replaced the orb and a voice draws waves.
// Screenshots go to --out: talk-<size>.png at the end, and with --persona
// one per state (talk-<size>-user.png, -agent.png, -working.png).
//
// Not run by `npm test`: it needs a local Chrome (Playwright's
// chrome-headless-shell works). No network: the page, its API and the
// voice client are served from 127.0.0.1.
//
//   node scripts/spikes/talk-page-layout.mjs [--chrome <path>] [--out <dir>] [--web <dir>]
//        [--persona <persona dir>]   (build one with polygram-talk-persona)
//
// Exit codes: 0 all sizes pass, 1 a check failed, 2 no Chrome found.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { loadPersona } = createRequire(import.meta.url)('../../lib/talk/persona.js');
const SIZES = [[320, 568], [360, 740], [390, 844], [414, 896], [430, 932]];
// Telegram Desktop opens a Mini App in a 480×800 window.
const DESKTOP = { width: 480, height: 800, deviceScaleFactor: 2, mobile: false };
const SAMPLE_MS = 1500;
const MAX_EDGE_ALPHA = 4;

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function findChrome() {
  const explicit = arg('--chrome') || process.env.CHROME_BIN;
  if (explicit) return explicit;
  for (const base of [path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'), path.join(os.homedir(), '.cache', 'ms-playwright')]) {
    let dirs = [];
    try { dirs = fs.readdirSync(base).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse(); } catch { continue; }
    for (const d of dirs) {
      for (const sub of fs.readdirSync(path.join(base, d))) {
        const bin = path.join(base, d, sub, 'chrome-headless-shell');
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

// Stands in for @elevenlabs/client: connects at once and reports the voice
// level the check sets, as the user's (listening) or Shumabit's (speaking).
const STUB_SDK = `
window.ElevenLabsClient = { Conversation: { async startSession(options) {
  window.__mode = 'listening';
  window.__tools = options.clientTools;
  // 'silent': listening with no voice on either side.
  window.__setMode = (mode) => { window.__mode = mode; options.onModeChange && options.onModeChange({ mode: mode === 'silent' ? 'listening' : mode }); };
  setTimeout(() => options.onConnect && options.onConnect({ conversationId: 'stub' }), 0);
  return {
    endSession: async () => {},
    getInputVolume: () => (window.__mode === 'listening' ? 1 : 0),
    getOutputVolume: () => (window.__mode === 'speaking' ? 1 : 0),
    setMicMuted() {}, sendContextualUpdate() {}, sendUserMessage() {},
  };
} } };
`;

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

function serve(webDir, persona) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST') {
      const body = url.pathname === '/api/call/start' ? { conversationToken: 'stub', callId: 'stub-call', chatLabel: 'Layout check' }
        : url.pathname === '/api/task' ? { taskId: 't1' }
          : url.pathname === '/api/task/status' ? { state: 'pending', progress: { label: 'Searching the web', elapsedS: 12 } }
            : url.pathname === '/api/call/tasks' ? { tasks: [] }
            : { ended: true };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      return;
    }
    if (url.pathname.endsWith('/lib.iife.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(STUB_SDK);
      return;
    }
    if (url.pathname.startsWith('/persona/')) {
      const file = persona?.files.get(url.pathname);
      if (!file) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': file.type }).end(file.body);
      return;
    }
    const file = path.join(webDir, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(webDir) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function launchChrome(bin, profile) {
  const child = spawn(bin, [
    '--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--hide-scrollbars',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let err = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${err.slice(-500)}`)), 15_000);
    child.stderr.on('data', (chunk) => {
      err += chunk;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) { clearTimeout(timer); resolve({ child, wsUrl: m[1] }); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${err.slice(-500)}`)); });
  });
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const waiters = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method) {
      for (const w of waiters.splice(0)) if (w.method === msg.method) w.resolve(msg.params); else waiters.push(w);
    }
  };
  return new Promise((resolve) => {
    ws.onopen = () => resolve({
      send(method, params = {}, sessionId) {
        id += 1;
        ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
        return new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
      },
      once(method) { return new Promise((res) => waiters.push({ method, resolve: res })); },
      close() { ws.close(); },
    });
  });
}

// Run in the page, one step at a time so a screenshot can follow each state.
// START waits for the live call (tapping the orb if it did not start by
// itself); STATE(name) drives one state and samples the canvas border for a
// while; MEASURE reads the layout.
const PAGE_START = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const isLive = () => !document.getElementById('end').disabled;
  for (let i = 0; i < 40 && !isLive(); i += 1) await wait(50);
  if (isLive()) return 'auto';
  document.getElementById('orbButton').click();
  for (let i = 0; i < 60 && !isLive(); i += 1) await wait(50);
  return isLive() ? 'tap' : 'no';
})()`;

const pageState = (name, ms) => `(async () => {
  window.__edgeAlpha = window.__edgeAlpha || 0;
  window.__frames = window.__frames || 0;
  window.__painted = window.__painted || {};
  window.__painted[${JSON.stringify(name)}] = 0;
  if (${JSON.stringify(name)} === 'working') {
    window.__setMode && window.__setMode('silent');
    if (window.__tools) await window.__tools.ask_agent({ task: 'Check the orders', label: 'Checking this week\\u2019s orders' });
    // The first status poll (2 s) brings the progress line.
    await new Promise((r) => setTimeout(r, 2300));
  } else if (window.__setMode) {
    window.__setMode(${JSON.stringify(name === 'user' ? 'listening' : 'speaking')});
  }
  const canvas = document.getElementById('orb');
  const g = canvas.getContext('2d');
  const until = performance.now() + ${ms};
  while (performance.now() < until) {
    await new Promise((r) => requestAnimationFrame(r));
    const W = canvas.width, H = canvas.height;
    for (const d of [g.getImageData(0, 0, W, 1), g.getImageData(0, H - 1, W, 1), g.getImageData(0, 0, 1, H), g.getImageData(W - 1, 0, 1, H)]) {
      for (let k = 3; k < d.data.length; k += 4) if (d.data[k] > window.__edgeAlpha) window.__edgeAlpha = d.data[k];
    }
    window.__frames += 1;
    // How much of the canvas the stage paints (the waves, with a persona).
    const all = g.getImageData(0, 0, W, H).data;
    let painted = 0;
    for (let k = 3; k < all.length; k += 16) if (all[k] > 8) painted += 1;
    window.__painted[${JSON.stringify(name)}] = Math.max(window.__painted[${JSON.stringify(name)}], painted / (all.length / 16));
  }
})()`;

const PAGE_MEASURE = `(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
  const persona = document.getElementById('orbButton').classList.contains('persona');
  const buttons = [...document.querySelectorAll('.bar .btn')].map(box);
  return JSON.stringify({
    frames: window.__frames || 0, edgeAlpha: window.__edgeAlpha || 0, persona, painted: window.__painted || {},
    viewport: { w: innerWidth, h: innerHeight },
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    orb: box(document.getElementById('orb')),
    sticker: persona ? box(document.getElementById('sticker')) : null,
    task: document.getElementById('task').hidden ? null : box(document.getElementById('task')),
    progress: document.getElementById('progress').hidden ? null : box(document.getElementById('progress')),
    state: box(document.getElementById('state')),
    barTop: Math.min(...buttons.map((b) => b.top)),
  });
})()`;

function judge(m, expectPersona) {
  const fails = [];
  if (m.started === 'no') fails.push('the call did not go live');
  if (expectPersona && !m.persona) fails.push('the persona did not replace the orb');
  const inside = (b) => b.left >= 0 && b.top >= 0 && b.right <= m.viewport.w + 0.5 && b.bottom <= m.viewport.h + 0.5;
  if (m.sticker && !inside(m.sticker)) fails.push(`sticker outside the viewport ${JSON.stringify(m.sticker)}`);
  if (m.edgeAlpha > MAX_EDGE_ALPHA) fails.push(`orb drawing touches the canvas edge (alpha ${m.edgeAlpha})`);
  if (m.orb.left < 0 || m.orb.top < 0 || m.orb.right > m.viewport.w + 0.5 || m.orb.bottom > m.viewport.h + 0.5) fails.push(`orb outside the viewport ${JSON.stringify(m.orb)}`);
  if (m.scrollWidth > m.viewport.w) fails.push(`horizontal overflow ${m.scrollWidth} > ${m.viewport.w}`);
  if (m.scrollHeight > m.viewport.h) fails.push(`vertical overflow ${m.scrollHeight} > ${m.viewport.h}`);
  if (m.orb.bottom > m.state.top + 0.5) fails.push(`the stage (bottom ${m.orb.bottom.toFixed(0)}) runs into the status line (top ${m.state.top.toFixed(0)})`);
  if (m.state.bottom > m.barTop + 0.5) fails.push(`orb and status (bottom ${m.state.bottom.toFixed(0)}) run under the buttons (top ${m.barTop.toFixed(0)})`);
  if (m.task && m.task.bottom > m.barTop + 0.5) fails.push(`task chip (bottom ${m.task.bottom.toFixed(0)}) runs under the buttons (top ${m.barTop.toFixed(0)})`);
  if (expectPersona && !m.task) fails.push('the task chip did not show while a task was open');
  if (m.progress && m.progress.bottom > m.barTop + 0.5) fails.push(`task progress (bottom ${m.progress.bottom.toFixed(0)}) runs under the buttons (top ${m.barTop.toFixed(0)})`);
  if (expectPersona && !m.progress) fails.push('the task progress did not show');
  // With a persona the canvas holds only the waves: a voice must draw some.
  for (const state of expectPersona ? ['user', 'agent'] : []) {
    if (!(m.painted[state] > 0.05)) fails.push(`no waves while the ${state} spoke (${((m.painted[state] || 0) * 100).toFixed(1)}% painted)`);
  }
  return fails;
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.error('BLOCKED: no Chrome found; pass --chrome <path> or set CHROME_BIN');
    process.exit(2);
  }
  const webDir = path.resolve(arg('--web', path.join(ROOT, 'voice-call', 'web')));
  const out = path.resolve(arg('--out', fs.mkdtempSync(path.join(os.tmpdir(), 'talk-layout-'))));
  fs.mkdirSync(out, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-layout-profile-'));
  const personaDir = arg('--persona');
  const persona = personaDir ? loadPersona(path.resolve(personaDir)) : null;
  const server = await serve(webDir, persona);
  const { child, wsUrl } = await launchChrome(chrome, profile);
  const browser = await cdp(wsUrl);
  let failed = 0;
  try {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => browser.send(method, params, sessionId);
    await send('Page.enable');
    const initData = 'user=%7B%22id%22%3A1%7D&auth_date=1&start_param=LAYOUT&hash=00';
    const base = `http://127.0.0.1:${server.address().port}/`;
    const hash = `#tgWebAppData=${encodeURIComponent(initData)}`;
    const sizes = [
      ...SIZES.flatMap(([w, h]) => [[w, h], [h, w]]).map(([width, height]) => ({ width, height, deviceScaleFactor: 3, mobile: true })),
      DESKTOP,
    ];
    const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
    const shoot = async (file) => {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(out, file), Buffer.from(shot.data, 'base64'));
    };
    for (const metrics of sizes) {
      const name = `${metrics.width}x${metrics.height}${metrics.mobile ? '' : '-desktop'}`;
      await send('Emulation.setDeviceMetricsOverride', metrics);
      const loaded = browser.once('Page.loadEventFired');
      // A distinct query per size: a hash-only change would not reload.
      await send('Page.navigate', { url: `${base}?size=${name}${hash}` });
      await loaded;
      const started = await evaluate(PAGE_START);
      const states = persona ? ['user', 'agent', 'working'] : ['user', 'agent'];
      for (const state of states) {
        await evaluate(pageState(state, state === 'working' ? 900 : SAMPLE_MS));
        if (persona) await shoot(`talk-${name}-${state}.png`);
      }
      const m = { started, ...JSON.parse(await evaluate(PAGE_MEASURE)) };
      await shoot(`talk-${name}.png`);
      const fails = judge(m, !!persona);
      if (fails.length) failed += 1;
      console.log(`${fails.length ? 'FAIL' : 'PASS'} ${name} start=${m.started}${persona ? ` persona=${m.persona}` : ''} frames=${m.frames} edgeAlpha=${m.edgeAlpha} stage=${Math.round(m.orb.right - m.orb.left)}px painted=${Object.entries(m.painted).map(([k, v]) => `${k}:${(v * 100).toFixed(1)}%`).join(',')} ${fails.join('; ')}`);
    }
  } finally {
    browser.close();
    const exited = new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 5000); });
    child.kill();
    await exited;
    server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(`screenshots: ${out}`);
  console.log(failed ? `FAIL (${failed} sizes)` : 'PASS');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
