'use strict';

// The voice call page starts the call by itself when Telegram opens it from
// the chat's "Start call" button: one tap in the chat is the whole start.
// Some WebViews refuse the microphone or keep audio suspended until a tap
// inside the page; then the page must fall back to its start button, one tap
// must recover, and nothing may retry by itself (a retry loop would spam the
// talk service and the permission prompt).
//
// app.js runs here in a vm context with a minimal fake DOM, microphone,
// AudioContext and ElevenLabs client: the real page code, no browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..', 'voice-call', 'web');
const LOGIC_SRC = fs.readFileSync(path.join(WEB, 'call-logic.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const OPENAI_SRC = fs.readFileSync(path.join(WEB, 'openai-engine.js'), 'utf8');

const INIT_DATA = 'user=%7B%22id%22%3A42%7D&auth_date=1&start_param=TOKEN&hash=ab';
const TELEGRAM_HASH = `#tgWebAppData=${encodeURIComponent(INIT_DATA)}&tgWebAppVersion=8.0`;

class FakeElement {
  constructor(id) {
    this.id = id;
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.className = '';
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.width = 640;
    this.height = 560;
    this.style = {};
    // The stage's CSS width, and a sticker image that has loaded.
    this.clientWidth = id === 'orbButton' ? 300 : 0;
    if (id === 'img') { this.complete = true; this.naturalWidth = 512; this.naturalHeight = 768; }
    this.calls = [];
    const classes = new Set(id === 'orbButton' ? ['loading'] : []);
    this.classList = {
      toggle: (c, on) => { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    };
  }

  get firstChild() { return this.children[0] || null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { if (!this.disabled) for (const fn of this.listeners.click || []) fn({ type: 'click' }); }
  // A 2D context that records the drawing calls it gets.
  getContext() {
    const gradient = { addColorStop() {} };
    const calls = this.calls;
    return new Proxy({}, {
      get: (_, prop) => (prop === 'createRadialGradient' || prop === 'createLinearGradient'
        ? () => gradient
        : (...args) => { calls.push(prop); return undefined; }),
      set: () => true,
    });
  }
}

const IDS = ['chat', 'openChat', 'pause', 'pauseLabel', 'muteLabel', 'orbButton', 'orb', 'state', 'task', 'taskText', 'progress', 'progressLabel', 'progressTime', 'caps', 'notice', 'mute', 'captions', 'end', 'head', 'avatar', 'name', 'sticker'];

const WALL0 = Date.UTC(2026, 10, 30, 12, 0, 0);

// What the talk service answers at persona/persona.json for a bot with a persona.
const PERSONA = {
  name: 'Shumabit',
  avatar: 'persona/avatar.png?v=aaaaaaaaaaaa',
  images: {
    happy: 'persona/happy.png?v=111111111111',
    laughing: 'persona/laughing.png?v=222222222222',
    shocked: 'persona/shocked.png?v=333333333333',
    working: 'persona/working.png?v=444444444444',
    neutral: 'persona/happy.png?v=111111111111',
  },
};

function permissionError() {
  return Object.assign(new Error('The request is not allowed by the user agent'), { name: 'NotAllowedError' });
}

/**
 * Loads the page. `mic` is a list of outcomes for successive getUserMedia
 * calls ('ok' or 'denied'); `audio` is what a fresh AudioContext does
 * ('running' or 'suspended', which never resumes without a tap);
 * `sessionError` makes startSession throw it; `persona` is the manifest the
 * service answers (null: 404, no persona), held until releasePersona() when
 * `personaHeld`; `taskState` what task status says.
 */
function openPage({ hash = TELEGRAM_HASH, mic = ['ok'], audio = 'running', sessionError = null, persona = null, personaHeld = false, taskState = 'pending', taskAnswer = null, start = { status: 200, body: { conversationToken: 'conv-token', callId: 'call-1', callRef: 'ref-1', chatLabel: 'Test chat' } }, connectAnswer = { status: 200, body: { answer: 'v=0 answer' } }, connectHeld = false, pingStatus = 200, pingBody = null, playRejects = false, reducedMotion = false, wallClock = false, taskProgress = null, callTasks = [] } = {}) {
  const elements = new Map(IDS.map((id) => [id, new FakeElement(id)]));
  for (const id of ['sticker', 'avatar', 'progress']) elements.get(id).hidden = true;
  elements.get('name').textContent = 'Shumabit';
  const requests = [];
  const gets = [];
  const frames = [];
  const timers = [];
  let clock = 0;
  const status = { task: taskState, progress: taskProgress, callTasks };
  const levels = { input: 0, output: 0 };
  let releasePersona = () => {};
  const personaAnswered = personaHeld ? new Promise((resolve) => { releasePersona = resolve; }) : Promise.resolve();
  const micCalls = [];
  const sessions = [];
  const userMessages = [];
  const stoppedTracks = [];
  const audioContexts = [];
  const intervals = [];

  // call/connect may be held until releaseConnect(); an abort of its
  // signal rejects it the way fetch does.
  const net = { connectAborted: false, release: null };
  const fetch = async (url, init = {}) => {
    if (url === 'api/call/connect' && connectHeld) {
      requests.push({ url, body: JSON.parse(init.body) });
      await new Promise((resolve, reject) => {
        net.release = resolve;
        init.signal?.addEventListener('abort', () => { net.connectAborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
      return { ok: connectAnswer.status < 400, status: connectAnswer.status, json: async () => connectAnswer.body };
    }
    if (!init.body) {
      gets.push(url);
      await personaAnswered;
      const found = url === 'persona/persona.json' && persona;
      return { ok: !!found, status: found ? 200 : 404, json: async () => (found ? JSON.parse(JSON.stringify(persona)) : { error: 'not-found' }) };
    }
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    const res = url === 'api/call/start' ? start
      : url === 'api/call/connect' ? connectAnswer
      : url === 'api/call/ping' ? { status: pingStatus, body: pingBody || (pingStatus === 200 ? { ok: true } : { error: 'unknown-call' }) }
      : url === 'api/task' ? (taskAnswer || { status: 200, body: { taskId: `t${requests.length}` } })
        : url === 'api/task/status' ? { status: 200, body: { state: status.task, result: 'Twelve orders.', ...(status.progress ? { progress: status.progress } : {}) } }
          : url === 'api/call/tasks' ? { status: 200, body: { tasks: status.callTasks, ...(status.resultReady ? { resultReady: true } : {}) } }
          : { status: 200, body: { ended: true } };
    return { ok: res.status < 400, status: res.status, json: async () => res.body };
  };

  const navigator = {
    mediaDevices: {
      async getUserMedia(constraints) {
        const outcome = mic[Math.min(micCalls.length, mic.length - 1)];
        micCalls.push(constraints);
        if (outcome === 'denied') throw permissionError();
        const track = { enabled: true, stop() { stoppedTracks.push(micCalls.length); } };
        micTracks.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  };

  class FakeAudioContext {
    constructor() {
      this.state = audio === 'running' ? 'running' : 'suspended';
      this.closed = false;
      audioContexts.push(this);
    }

    resume() { return audio === 'running' ? Promise.resolve() : new Promise(() => {}); }
    close() { this.closed = true; return Promise.resolve(); }
    // GPT-Live's levels: the microphone stream reads levels.input, the
    // reply's (a FakeMediaStream) levels.output; openai-engine.js scales
    // RMS by 4.
    createAnalyser() {
      const node = { fftSize: 0, kind: 'input', getFloatTimeDomainData: (buf) => buf.fill(levels[node.kind] / 4) };
      return node;
    }
    createMediaStreamSource(stream) {
      return { connect: (node) => { node.kind = stream instanceof FakeMediaStream ? 'output' : 'input'; } };
    }
  }

  const conversations = [];
  const ElevenLabsClient = {
    Conversation: {
      async startSession(options) {
        sessions.push(options);
        if (sessionError) throw sessionError;
        const conversation = {
          ended: 0,
          endSession: async () => { conversation.ended += 1; },
          getInputVolume: () => levels.input,
          getOutputVolume: () => levels.output,
          setMicMuted() {},
          sendContextualUpdate() {},
          sendUserMessage(text) { userMessages.push(text); },
        };
        options.onConnect?.({ conversationId: 'c' });
        conversations.push(conversation);
        return conversation;
      },
    },
  };

  // WebRTC and media fakes for the real GPT-Live module (openai-engine.js).
  const micTracks = [];
  const peers = [];
  const players = [];
  const audioPlay = { rejects: playRejects };
  class FakePeer {
    constructor() { this.listeners = {}; this.channels = []; this.connectionState = 'new'; this.iceGatheringState = 'new'; this.closed = false; peers.push(this); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
    fire(type, event = {}) { for (const fn of [...(this.listeners[type] || [])]) fn(event); }
    addTrack() {}
    createDataChannel(label) { this.channels.push(label); return { send() { throw new Error('never sent'); } }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0 offer' }; }
    async setLocalDescription(desc) { this.localDescription = desc; this.iceGatheringState = 'complete'; }
    async setRemoteDescription(desc) { this.remote = desc; }
    close() { this.closed = true; this.connectionState = 'closed'; }
    state(value) { this.connectionState = value; this.fire('connectionstatechange'); }
  }
  class FakeAudio {
    constructor() { this.plays = 0; players.push(this); }
    play() { this.plays += 1; return audioPlay.rejects ? Promise.reject(Object.assign(new Error('needs a tap'), { name: 'NotAllowedError' })) : Promise.resolve(); }
  }
  class FakeMediaStream { constructor(tracks) { this.tracks = tracks; } }

  const docListeners = {};
  const winListeners = {};
  const document = {
    visibilityState: 'visible',
    baseURI: 'https://chat.example/talk/',
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
  };

  const sandbox = {
    document,
    navigator,
    fetch,
    location: { hash },
    URL,
    URLSearchParams,
    console,
    performance: { now: () => clock },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    // Short timers (the audio probe's wait) run at once; long ones (the
    // task poll, the stage's loading fallback) wait for runTimers().
    setTimeout: (fn, ms) => {
      if (ms <= 500) { setImmediate(fn); return 0; }
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timer.fn = null; },
    // The heartbeat is recorded, not run.
    setInterval: (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length; },
    clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true; },
    AudioContext: FakeAudioContext,
    ElevenLabsClient,
    RTCPeerConnection: FakePeer,
    Audio: FakeAudio,
    MediaStream: FakeMediaStream,
    AbortController,
    matchMedia: (query) => ({ matches: reducedMotion && query === '(prefers-reduced-motion: reduce)' }),
    // With wallClock, Date.now follows the frames (16 ms each) from a fixed start.
    ...(wallClock ? { Date: class extends Date { static now() { return WALL0 + clock; } } } : {}),
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    // What the page posts to Telegram (a native client's bridge).
    TelegramWebviewProxy: { postEvent: (type, data) => posted.push({ type, data: JSON.parse(data) }) },
  };
  const posted = [];
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.parent = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LOGIC_SRC, sandbox, { filename: 'call-logic.js' });
  vm.runInContext(OPENAI_SRC, sandbox, { filename: 'openai-engine.js' });
  vm.runInContext(APP_SRC, sandbox, { filename: 'app.js' });

  return {
    el: (id) => elements.get(id),
    requests, gets, micCalls, sessions, stoppedTracks, audioContexts, status, levels, intervals, userMessages, posted,
    peers, players, micTracks, net, audioPlay,
    // The GPT-Live peer's media connects (or fails).
    peerState: (value) => peers.at(-1).state(value),
    // The reply's track arrives on the GPT-Live peer.
    replyArrives: () => { const track = { kind: 'audio' }; peers.at(-1).fire('track', { streams: [new FakeMediaStream([track])], track }); },
    // The heartbeat runs once.
    ping: () => { for (const i of intervals) if (!i.cleared && i.ms === 30_000) i.fn(); },
    tapScreen: () => { for (const fn of docListeners.click || []) fn({ type: 'click' }); },
    paths: () => requests.map((r) => r.url),
    // The image shown on the stage (the one with the "on" class).
    face: () => {
      const on = elements.get('sticker').children.filter((img) => img.classList.contains('on'));
      return on.length === 1 ? on[0].src : on.map((img) => img.src);
    },
    runTimers: () => { for (const timer of timers.splice(0)) timer.fn?.(); },
    // The page going to the background, the WebView closing, a Telegram event.
    hide: () => { document.visibilityState = 'hidden'; for (const fn of docListeners.visibilitychange || []) fn({}); },
    show: () => { document.visibilityState = 'visible'; for (const fn of docListeners.visibilitychange || []) fn({}); },
    timerDelays: () => timers.filter((timer) => timer.fn).map((timer) => timer.ms),
    pagehide: () => { for (const fn of winListeners.pagehide || []) fn({}); },
    telegram: (type, data) => sandbox.Telegram.WebView.receiveEvent(type, data),
    ends: () => requests.filter((r) => r.url === 'api/call/end').map((r) => r.body),
    releasePersona: () => releasePersona(),
    // The ElevenLabs session the page holds.
    conversation: () => conversations.at(-1),
    // Runs animation frames 16 ms apart.
    runFrames: (n) => { for (let i = 0; i < n; i += 1) { clock += 16; for (const fn of frames.splice(0)) fn(clock); } },
  };
}

// Lets every pending promise and immediate timer of the page run.
async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('voice call page: automatic start', () => {
  test('opening the page from the chat button starts the call with no tap inside the page', async () => {
    const page = openPage();
    await settle();
    assert.deepEqual(page.paths(), ['api/call/start']);
    assert.deepEqual(page.requests[0].body, { initData: INIT_DATA, startToken: 'TOKEN' });
    assert.equal(page.micCalls.length, 1, 'the page asks for the microphone itself');
    assert.equal(page.sessions.length, 1);
    assert.equal(page.sessions[0].conversationToken, 'conv-token');
    // ElevenLabs gets the callRef, never the callId the page's own requests carry.
    assert.deepEqual({ ...page.sessions[0].customLlmExtraBody }, { callRef: 'ref-1' });
    // While live the page sends its heartbeat every 30 s.
    assert.deepEqual(page.intervals.map((i) => [i.ms, i.cleared]), [[30_000, false]]);
    assert.equal(page.el('state').textContent, 'Listening');
    assert.equal(page.el('orbButton').disabled, true);
    assert.equal(page.el('end').disabled, false);
    // The page's own stream is released once the session has the microphone.
    assert.equal(page.stoppedTracks.length, 1);
    assert.ok(page.audioContexts.every((ctx) => ctx.closed), 'the audio probe closes its context');
  });

  test('a microphone refused before any tap falls back to the start button, and one tap starts the call', async () => {
    const page = openPage({ mic: ['denied', 'ok'] });
    await settle();
    assert.equal(page.sessions.length, 0);
    assert.equal(page.el('state').textContent, 'Tap to talk');
    assert.equal(page.el('orbButton').disabled, false);
    assert.equal(page.el('notice').hidden, true, 'a WebView that wants a tap is not reported as an error');
    // The call the talk service opened for the automatic start is closed.
    assert.deepEqual(page.paths(), ['api/call/start', 'api/call/end']);
    assert.deepEqual(page.requests[1].body, { callId: 'call-1', trigger: 'mic-blocked' });
    await settle();
    assert.equal(page.micCalls.length, 1, 'nothing retries by itself');

    page.el('orbButton').click();
    await settle();
    assert.equal(page.micCalls.length, 2);
    assert.equal(page.sessions.length, 1);
    assert.equal(page.el('state').textContent, 'Listening');
  });

  test('audio that stays suspended before any tap falls back too, and the tap starts without the probe', async () => {
    const page = openPage({ audio: 'suspended' });
    await settle();
    assert.equal(page.sessions.length, 0, 'a session whose voice could not play is not started');
    assert.equal(page.stoppedTracks.length, 1, 'the microphone is released while waiting for the tap');
    assert.deepEqual(page.paths(), ['api/call/start', 'api/call/end']);
    assert.equal(page.el('state').textContent, 'Tap to talk');

    page.el('orbButton').click();
    await settle();
    assert.equal(page.sessions.length, 1, 'inside a tap the session starts even though the probe context was suspended');
    assert.equal(page.el('state').textContent, 'Listening');
  });

  test('a microphone refused again after the tap is final: the page says why and stops', async () => {
    const page = openPage({ mic: ['denied'] });
    await settle();
    page.el('orbButton').click();
    await settle();
    assert.equal(page.sessions.length, 0);
    assert.equal(page.el('notice').hidden, false);
    assert.match(page.el('notice').textContent, /Microphone access is needed/);
    await settle();
    assert.equal(page.micCalls.length, 2, 'one automatic attempt and one tap, no more');
  });

  test('a session that fails after the microphone was granted is a failed call, whatever its message says', async () => {
    const page = openPage({ sessionError: new Error('Permission denied by the voice service') });
    await settle();
    assert.equal(page.sessions.length, 1);
    assert.equal(page.el('state').textContent, 'Call ended · tap to call again');
    assert.equal(page.el('notice').textContent, 'Could not start the voice session. Try again.');
    assert.deepEqual(page.paths(), ['api/call/start', 'api/call/end']);
    assert.equal(page.stoppedTracks.length, 1);
  });

  test('a refused link says so without asking for the microphone', async () => {
    const page = openPage({ start: { status: 403, body: { error: 'expired' } } });
    await settle();
    assert.equal(page.micCalls.length, 0);
    assert.equal(page.sessions.length, 0);
    assert.match(page.el('notice').textContent, /expired/);
    assert.equal(page.el('state').textContent, 'Tap to talk');
  });

  test('outside Telegram the page starts nothing', async () => {
    const page = openPage({ hash: '' });
    await settle();
    assert.deepEqual(page.paths(), []);
    assert.equal(page.micCalls.length, 0);
    assert.match(page.el('notice').textContent, /Open this from Telegram/);
  });
});

describe('voice call page: a task that could not be handed over', () => {
  // PR #179 review: ask_agent does not wait for the page, so ElevenLabs puts
  // its own placeholder in the history, the talk service answers the next
  // turn with silence, and a refused hand-over was never said. The page
  // shows it and, at the next pause, tells the talker with a marker.
  test('a refused task is shown and told to the talker, by reason', async () => {
    for (const [answer, reason] of [
      [{ status: 429, body: { error: 'too-many-tasks' } }, 'too-many-tasks'],
      [{ status: 400, body: { error: 'bad-request' } }, 'too-long'],
      [{ status: 404, body: { error: 'unknown-call' } }, 'call-ended'],
      [{ status: 503, body: { error: 'daemon-unavailable' } }, 'unavailable'],
    ]) {
      const page = openPage({ taskAnswer: answer });
      await settle();
      assert.equal(await page.sessions[0].clientTools.ask_agent({ task: 'orders', label: 'Заказы' }), 'The task could not be handed over right now.');
      assert.equal(page.el('notice').textContent, 'The task could not be handed over. Ask again, or type it in the chat.');
      assert.equal(page.el('task').hidden, true);
      page.runFrames(1);
      assert.deepEqual(page.userMessages, [`⟦refused:${reason}⟧`], reason);
    }
  });

  // ElevenLabs: the page holds a result marker while paused, never while
  // only muted.
  test('a result waits while paused and is told after resume; muted, it is told at once', async () => {
    const page = openPage({ taskAnswer: { status: 429, body: { error: 'too-many-tasks' } } });
    await settle();
    page.el('pause').click();
    await settle();
    await page.sessions[0].clientTools.ask_agent({ task: 'orders', label: 'Заказы' });
    page.runFrames(1);
    assert.deepEqual(page.userMessages, [], 'held while paused');
    assert.equal(page.el('state').textContent, 'Paused · result ready');
    page.el('pause').click();
    await settle();
    page.runFrames(1);
    assert.deepEqual(page.userMessages, ['⟦refused:too-many-tasks⟧']);

    const muted = openPage({ taskAnswer: { status: 429, body: { error: 'too-many-tasks' } } });
    await settle();
    muted.el('mute').click();
    await settle();
    await muted.sessions[0].clientTools.ask_agent({ task: 'orders', label: 'Заказы' });
    muted.runFrames(1);
    assert.deepEqual(muted.userMessages, ['⟦refused:too-many-tasks⟧'], 'told while muted');
  });

  test('the next task handed over clears the notice', async () => {
    const answer = { status: 503, body: { error: 'daemon-unavailable' } };
    const page = openPage({ taskAnswer: answer });
    await settle();
    await page.sessions[0].clientTools.ask_agent({ task: 'orders' });
    assert.equal(page.el('notice').hidden, false);
    Object.assign(answer, { status: 200, body: { taskId: 't9' } });
    await page.sessions[0].clientTools.ask_agent({ task: 'orders' });
    assert.equal(page.el('notice').hidden, true);
  });
});

describe('voice call page: what ends a call', () => {
  // Ivan's call on 0.62.1 from Telegram Desktop on macOS: the page ended the
  // call at 51 s with no End press. The Mini App is a panel there; focus and
  // visibility change with screenshots and window switches while the
  // microphone keeps working.
  const opened = (platform) => openPage({ hash: `${TELEGRAM_HASH}&tgWebAppPlatform=${platform}` });

  test('on Desktop, hiding or leaving the window does not end the call; End does, and says so', async () => {
    for (const platform of ['macos', 'tdesktop', 'weba', 'unknownclient']) {
      const page = opened(platform);
      await settle();
      page.hide();
      page.telegram('visibility_changed', { is_visible: false });
      page.telegram('deactivated', {});
      await settle();
      assert.deepEqual(page.ends(), [], platform);
      assert.equal(page.el('state').textContent, 'Listening', platform);
      page.el('end').click();
      await settle();
      assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'end-button' }], platform);
    }
  });

  test('on Desktop a call hidden for five minutes ends; one shown again in time goes on', async () => {
    // PR #179 review: a forgotten Desktop window must not keep a call (and
    // the microphone) open for the full hour.
    const page = opened('macos');
    await settle();
    page.hide();
    assert.ok(page.timerDelays().includes(5 * 60_000));
    page.runTimers();
    await settle();
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'hidden-timeout' }]);
    for (const [hide, show] of [
      [(p) => p.hide(), (p) => p.show()],
      [(p) => p.telegram('visibility_changed', { is_visible: false }), (p) => p.telegram('visibility_changed', { is_visible: true })],
    ]) {
      const back = opened('macos');
      await settle();
      hide(back);
      show(back);
      back.runTimers();
      await settle();
      assert.deepEqual(back.ends(), []);
      assert.equal(back.el('state').textContent, 'Listening');
    }
  });

  test('a closing WebView ends the call everywhere', async () => {
    const page = opened('macos');
    await settle();
    page.pagehide();
    await settle();
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'pagehide' }]);
  });

  // Ivan, 2026-12-02: an experiment on phones. Minimizing the Mini App
  // inside Telegram, or the page going hidden, no longer ends the call:
  // it goes on while the page lives, and the talk service ends it when
  // the heartbeat stops. Each change is reported (counts only) so the
  // logs show whether the microphone keeps working behind the chat.
  test('on a phone a hidden or minimized page keeps the call and reports each change', async () => {
    for (const platform of ['ios', 'android']) {
      const page = opened(platform);
      await settle();
      page.telegram('visibility_changed', { is_visible: false });
      page.hide();
      page.runTimers();
      await settle();
      assert.deepEqual(page.ends(), [], platform);
      assert.equal(page.el('state').textContent, 'Listening', platform);
      assert.ok(!page.timerDelays().includes(5 * 60_000), 'no hidden timer on a phone');
      page.show();
      page.telegram('visibility_changed', { is_visible: true });
      await settle();
      assert.deepEqual(page.requests.filter((r) => r.url === 'api/call/visibility').map((r) => r.body), [
        { callId: 'call-1', hidden: true, source: 'telegram', platform },
        { callId: 'call-1', hidden: true, source: 'page', platform },
        { callId: 'call-1', hidden: false, source: 'page', platform },
        { callId: 'call-1', hidden: false, source: 'telegram', platform },
      ], platform);
    }
  });

  test('a lost session or a call the service dropped ends with its reason', async () => {
    const page = opened('macos');
    await settle();
    page.sessions[0].onDisconnect({ reason: 'error' });
    await settle();
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'disconnected' }]);
    assert.equal(page.el('notice').textContent, 'The connection was lost.');
  });
});

describe('voice call page: persona', () => {
  const urls = PERSONA.images;

  test('with a persona the stage shows the portrait, the header the avatar and name', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    assert.deepEqual(page.gets, ['persona/persona.json']);
    assert.ok(page.el('orbButton').classList.contains('persona'));
    assert.ok(!page.el('orbButton').classList.contains('loading'), 'the stage shows once the persona is known');
    assert.equal(page.el('sticker').hidden, false);
    // One image per distinct URL: neutral shares happy's.
    assert.deepEqual(page.el('sticker').children.map((img) => img.src), [urls.happy, urls.laughing, urls.shocked, urls.working]);
    assert.equal(page.el('avatar').src, PERSONA.avatar);
    assert.equal(page.el('avatar').hidden, false);
    assert.equal(page.el('name').textContent, 'Shumabit');
    assert.equal(page.el('orb').width, 720);
    // In the call, the default face is happy.
    assert.equal(page.el('state').textContent, 'Listening');
    assert.equal(page.face(), urls.happy);
  });

  // Ivan, 2026-12-01: an outward-facing, paid or destructive request is read
  // back and handed over only after a clear yes, marked so the agent treats
  // it like the same typed request.
  test('ask_agent passes confirmed_by_voice on only when it is exactly true', async () => {
    const page = openPage();
    await settle();
    const { clientTools } = page.sessions[0];
    await clientTools.ask_agent({ task: 'Send Nastya the price list', confirmed_by_voice: true });
    await clientTools.ask_agent({ task: 'Count the orders', confirmed_by_voice: 'true' });
    await clientTools.ask_agent({ task: 'Count the returns' });
    const bodies = page.requests.filter((r) => r.url === 'api/task').map((r) => r.body);
    assert.equal(bodies[0].confirmedByVoice, true);
    assert.equal(bodies[1].confirmedByVoice, undefined);
    assert.equal(bodies[2].confirmedByVoice, undefined);
  });

  test('the task chip shows the talker\'s short label, never the task text', async () => {
    const page = openPage();
    await settle();
    const { clientTools } = page.sessions[0];
    const framed = 'Ivan asked by voice call (Mon 30 Nov 2026, 14:59): check what is on fire in the shop today';
    await clientTools.ask_agent({ task: framed, label: '  Что горит ' });
    assert.equal(page.el('taskText').textContent, 'Что горит');
    assert.equal(page.requests.find((r) => r.url === 'api/task').body.task, framed, 'the task itself goes to the service whole');
    const other = openPage();
    await settle();
    await other.sessions[0].clientTools.ask_agent({ task: framed });
    assert.equal(other.el('taskText').textContent, 'Working on it');
    const long = openPage();
    await settle();
    await long.sessions[0].clientTools.ask_agent({ task: 'x', label: 'Посчитать все неоплаченные заказы за прошлую неделю' });
    assert.equal(long.el('taskText').textContent, 'Посчитать все неоплаченные заказы за про…');
  });

  test('an open task shows the working face until its result is in', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    const { clientTools } = page.sessions[0];
    assert.equal(await clientTools.ask_agent({ task: 'Check this week\'s orders' }), 'Task accepted; its result will come later in this call.');
    assert.equal(page.face(), urls.working);
    assert.equal(page.el('task').hidden, false);
    // A laugh does not replace the working face while the task is open.
    clientTools.show_emotion({ emotion: 'laughing' });
    assert.equal(page.face(), urls.working);
    page.status.task = 'done';
    page.runTimers();
    await settle();
    assert.equal(page.el('task').hidden, true);
    assert.equal(page.face(), urls.laughing, 'the emotion shown during the task still holds');
  });

  test('show_emotion changes the face; unknown values and "working" change nothing', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    const { clientTools } = page.sessions[0];
    assert.equal(clientTools.show_emotion({ emotion: 'laughing' }), 'Shown.');
    assert.equal(page.face(), urls.laughing);
    clientTools.show_emotion({ emotion: 'shocked' });
    assert.equal(page.face(), urls.shocked);
    for (const bad of [{ emotion: 'working' }, { emotion: 'angry' }, {}, null]) {
      assert.equal(clientTools.show_emotion(bad), 'Unknown emotion; nothing changed.');
      assert.equal(page.face(), urls.shocked);
    }
    clientTools.show_emotion({ emotion: 'neutral' });
    assert.equal(page.face(), urls.neutral, 'neutral falls back to the happy image');
  });

  test('the user\'s next turn ends the emotion of the previous reply', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    const session = page.sessions[0];
    session.clientTools.show_emotion({ emotion: 'laughing' });
    session.onModeChange({ mode: 'speaking' });
    page.levels.output = 0.5;
    page.runFrames(5);
    assert.equal(page.face(), urls.laughing);
    // The user answers; the talker starts its next reply without an emotion.
    session.onModeChange({ mode: 'listening' });
    session.onMessage({ role: 'user', message: 'And how many were returned?' });
    session.onModeChange({ mode: 'speaking' });
    page.runFrames(5);
    assert.equal(page.face(), urls.happy);
  });

  test('ending the call drops the emotion and shows the neutral face', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    page.sessions[0].clientTools.show_emotion({ emotion: 'shocked' });
    page.el('end').click();
    await settle();
    assert.equal(page.el('state').textContent, 'Call ended · tap to call again');
    assert.equal(page.face(), urls.neutral);
  });

  // The sticker's inline style, read back: its motion and its glow colour.
  const motion = (page) => {
    const m = /^translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)$/.exec(page.el('sticker').style.transform);
    return { dx: Number(m[1]), dy: Number(m[2]), scale: Number(m[3]) };
  };
  const glowColor = (page) => /rgba\((\d+,\d+,\d+),/.exec(page.el('sticker').style.filter)[1];

  test('the ring is gone: the stage draws only the sticker\'s waves, no circle or arc', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    const calls = page.el('orb').calls;
    page.levels.input = 0.8;
    page.runFrames(40);
    page.sessions[0].clientTools.ask_agent({ task: 'Check the orders', label: 'Checking orders' });
    await settle();
    page.runFrames(20);
    assert.ok(calls.includes('drawImage'), 'the user\'s voice draws waves (the sticker\'s silhouette)');
    for (const shape of ['arc', 'stroke', 'fillRect']) assert.ok(!calls.includes(shape), `the persona stage draws no ${shape}`);
  });

  test('the sticker moves only while the agent speaks, a little, in proportion to its voice', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    // The user talking: blue glow, the sticker holds still.
    page.levels.input = 0.8;
    page.runFrames(20);
    assert.deepEqual(motion(page), { dx: 0, dy: 0, scale: 1 });
    assert.equal(glowColor(page), '59,167,255');
    // The agent talking: warm glow, breathing and a small bob, well inside the stage's margin.
    page.levels.input = 0;
    page.levels.output = 0.8;
    page.sessions[0].onModeChange({ mode: 'speaking' });
    let moved = false;
    for (let i = 0; i < 30; i += 1) {
      page.runFrames(1);
      const m = motion(page);
      assert.ok(m.scale >= 1 && m.scale <= 1.03, String(m.scale));
      assert.ok(Math.abs(m.dx) <= 300 * 0.003 + 0.01 && Math.abs(m.dy) <= 300 * 0.006 + 0.01, JSON.stringify(m));
      if (m.scale > 1.005 || m.dy !== 0) moved = true;
    }
    assert.ok(moved, 'the sticker is alive while the agent speaks');
    assert.equal(glowColor(page), '242,120,60');
    // The agent goes quiet: the sticker settles back to still.
    page.levels.output = 0;
    page.runFrames(60);
    assert.deepEqual(motion(page), { dx: 0, dy: 0, scale: 1 });
  });

  test('the sticker\'s style is written only when it changes: frozen outside a call, a few steps when calm', async () => {
    // A filter rewritten every frame repaints continuously on mobile WebKit.
    const countWrites = (page) => {
      const writes = { filter: 0, transform: 0 };
      const style = {};
      page.el('sticker').style = new Proxy(style, { set: (o, k, v) => { if (k in writes) writes[k] += 1; o[k] = v; return true; } });
      return writes;
    };
    const outside = openPage({ persona: PERSONA, hash: '' });
    await settle();
    const before = countWrites(outside);
    outside.runFrames(120);
    assert.ok(before.filter <= 1 && before.transform <= 1, JSON.stringify(before));
    const live = openPage({ persona: PERSONA });
    await settle();
    const calm = countWrites(live);
    live.runFrames(120); // about 2 s of a quiet call
    assert.ok(calm.filter <= 12, `the calm glow wrote its filter ${calm.filter} times in 120 frames`);
    assert.ok(calm.transform <= 1, JSON.stringify(calm));
  });

  test('an open task turns the glow gold with a shimmer, instead of the old arc', async () => {
    const page = openPage({ persona: PERSONA });
    await settle();
    page.sessions[0].clientTools.ask_agent({ task: 'Check the orders', label: 'Checking orders' });
    await settle();
    const filters = new Set();
    for (let i = 0; i < 130; i += 1) { page.runFrames(1); filters.add(page.el('sticker').style.filter); }
    assert.equal(glowColor(page), '242,190,90');
    assert.ok(filters.size > 3, 'the glow pulses');
    assert.equal(page.face(), urls.working);
  });

  test('with reduced motion the sticker never moves and no waves spread; the glow still follows the voice', async () => {
    const page = openPage({ persona: PERSONA, reducedMotion: true });
    await settle();
    const calls = page.el('orb').calls;
    page.levels.output = 0.9;
    page.sessions[0].onModeChange({ mode: 'speaking' });
    page.runFrames(40);
    assert.deepEqual(motion(page), { dx: 0, dy: 0, scale: 1 });
    assert.ok(!calls.includes('drawImage'), 'no waves');
    assert.equal(glowColor(page), '242,120,60');
  });

  test('a persona that answers after the stage was shown is ignored: the screen does not jump', async () => {
    const page = openPage({ persona: PERSONA, personaHeld: true });
    await settle();
    assert.ok(page.el('orbButton').classList.contains('loading'), 'hidden while the manifest is on its way');
    page.runTimers(); // the 2 s wait for the manifest is over
    assert.ok(!page.el('orbButton').classList.contains('loading'));
    page.releasePersona();
    await settle();
    assert.ok(!page.el('orbButton').classList.contains('persona'));
    assert.equal(page.el('sticker').hidden, true);
    assert.equal(page.el('orb').width, 640);
  });

  test('without a persona, or with a malformed one, the page keeps the orb', async () => {
    for (const persona of [null, { ...PERSONA, avatar: 'https://evil.example/a.png' }, { ...PERSONA, images: { happy: urls.happy } }]) {
      const page = openPage({ persona });
      await settle();
      assert.ok(!page.el('orbButton').classList.contains('persona'));
      assert.ok(!page.el('orbButton').classList.contains('loading'));
      assert.equal(page.el('sticker').hidden, true);
      assert.equal(page.el('avatar').hidden, true);
      assert.equal(page.el('orb').width, 640);
      page.runFrames(3);
    }
  });
});

describe('voice call page: a chat on GPT-Live', () => {
  // These run the real openai-engine.js with a fake RTCPeerConnection.
  const OPENAI_START = { status: 200, body: { engine: 'openai', callId: 'call-1', chatLabel: 'Test chat' } };
  const gpt = (opts = {}) => openPage({ start: OPENAI_START, ...opts });
  const live = async (opts) => {
    const page = gpt(opts);
    await settle();
    page.peerState('connected');
    await settle();
    return page;
  };

  test('after call/start the offer goes to call/connect with the callId; live once media flows; no ElevenLabs, no captions button', async () => {
    const page = gpt();
    await settle();
    assert.deepEqual(page.paths(), ['api/call/start', 'api/call/connect']);
    assert.deepEqual(page.requests[1].body, { callId: 'call-1', sdp: 'v=0 offer' });
    assert.equal(page.sessions.length, 0, 'no ElevenLabs session');
    assert.deepEqual({ ...page.peers[0].remote }, { type: 'answer', sdp: 'v=0 answer' });
    assert.deepEqual(page.peers[0].channels, [], 'no data channel on the first offer');
    assert.equal(page.el('state').textContent, 'Connecting…');
    page.peerState('connected');
    assert.equal(page.el('state').textContent, 'Listening');
    // The page's own microphone stream is the call's: not released.
    assert.equal(page.stoppedTracks.length, 0);
    assert.ok(page.intervals.some((i) => i.ms === 30_000 && !i.cleared), 'the heartbeat runs');
    assert.equal(page.el('captions').hidden, true, 'GPT-Live has no captions');
    assert.equal(page.el('task').hidden, true);
  });

  test('End while call/connect is pending releases the microphone at once and cancels the request', async () => {
    const page = gpt({ connectHeld: true });
    await settle();
    assert.equal(page.el('state').textContent, 'Connecting…');
    page.el('end').click();
    // Before the service answers: the microphone and the peer are gone.
    assert.equal(page.stoppedTracks.length, 1);
    assert.equal(page.peers[0].closed, true);
    await settle();
    assert.equal(page.net.connectAborted, true);
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'end-button' }]);
    assert.equal(page.el('notice').textContent, '');
  });

  test('a heartbeat answered 404 ends the call: session ended, peer closed, microphone released', async () => {
    const page = await live({ pingStatus: 404 });
    page.ping();
    await settle();
    assert.equal(page.peers[0].closed, true);
    assert.equal(page.stoppedTracks.length, 1);
    assert.equal(page.el('notice').textContent, 'The call has ended.');
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'gone' }]);
  });

  test('a call the service ended for its silence says so, and the microphone stops', async () => {
    // A forgotten call ends by itself after ten minutes of silence; the
    // heartbeat (or the peer check) brings the reason.
    const silence = { error: 'ended', reason: 'silence', minutes: 10 };
    const page = await live({ pingStatus: 404, pingBody: silence });
    page.ping();
    await settle();
    assert.equal(page.el('notice').textContent, 'Call ended: 10 minutes of silence.');
    assert.equal(page.stoppedTracks.length, 1, 'the microphone is released');
    assert.equal(page.peers[0].closed, true);
    const lost = await live({ pingStatus: 404, pingBody: { ...silence, minutes: 1 } });
    lost.peerState('failed');
    await settle();
    assert.equal(lost.el('notice').textContent, 'Call ended: 1 minute of silence.');
  });

  test('the service ending the call reads as ended, not as a lost connection; a real loss still says lost', async () => {
    const ended = await live({ pingStatus: 404 });
    ended.peerState('failed');
    await settle();
    assert.equal(ended.el('notice').textContent, 'The call has ended.');
    assert.deepEqual(ended.ends(), [{ callId: 'call-1', trigger: 'gone' }]);
    const lost = await live();
    lost.peerState('failed');
    await settle();
    assert.equal(lost.el('notice').textContent, 'The connection was lost.');
    assert.deepEqual(lost.ends(), [{ callId: 'call-1', trigger: 'disconnected' }]);
    assert.equal(lost.stoppedTracks.length, 1);
  });

  test('a closing WebView ends a live call and closes the peer', async () => {
    const page = await live();
    page.pagehide();
    await settle();
    assert.equal(page.peers[0].closed, true);
    assert.equal(page.stoppedTracks.length, 1);
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'pagehide' }]);
  });

  test('on Desktop a GPT-Live call hidden for five minutes ends and closes the peer', async () => {
    const page = await live({ hash: `${TELEGRAM_HASH}&tgWebAppPlatform=macos` });
    page.hide();
    assert.ok(page.timerDelays().includes(5 * 60_000));
    page.runTimers();
    await settle();
    assert.equal(page.peers[0].closed, true);
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'hidden-timeout' }]);
  });

  test('a reply the WebView will not play asks for a tap, and a tap plays it', async () => {
    const page = await live({ playRejects: true });
    page.replyArrives();
    await settle();
    assert.equal(page.el('notice').textContent, 'Tap the screen to hear Shumabit.');
    page.audioPlay.rejects = false;
    page.tapScreen();
    await settle();
    assert.equal(page.players[0].plays, 2);
    assert.equal(page.el('notice').textContent, '');
  });

  // Ivan, after testing 0.72.1 (2026-12-02): Pause next to Mute. Pause
  // turns the microphone off and tells the service (results wait); with both
  // on, the microphone stays off until both are off; Pause wins the status.
  test('pause and resume; with mute, the microphone stays off until both are off', async () => {
    const page = await live();
    page.el('pause').click();
    await settle();
    assert.equal(page.micTracks[0].enabled, false);
    assert.equal(page.el('state').textContent, 'Paused');
    assert.equal(page.el('pause').getAttribute('aria-pressed'), 'true');
    assert.equal(page.el('pause').getAttribute('aria-label'), 'Resume');
    assert.equal(page.el('pauseLabel').textContent, 'Resume');
    page.el('mute').click();
    await settle();
    assert.equal(page.el('state').textContent, 'Paused', 'Pause wins');
    assert.equal(page.el('muteLabel').textContent, 'Unmute');
    page.el('pause').click();
    await settle();
    assert.equal(page.micTracks[0].enabled, false, 'still muted');
    assert.equal(page.el('state').textContent, 'Muted');
    page.el('mute').click();
    await settle();
    assert.equal(page.micTracks[0].enabled, true);
    assert.equal(page.el('state').textContent, 'Listening');
    assert.deepEqual(page.requests.filter((r) => r.url === 'api/call/pause').map((r) => r.body),
      [{ callId: 'call-1', paused: true }, { callId: 'call-1', paused: false }]);
    assert.deepEqual(page.requests.filter((r) => r.url === 'api/call/mute').map((r) => r.body),
      [{ callId: 'call-1', muted: true }, { callId: 'call-1', muted: false }]);
  });

  // Ivan (0.72.x): he could not interrupt the talker. His voice over the
  // talker's audio for BARGE_IN_MS mutes that audio at once and tells the
  // service (which tells the session to stop); the audio comes back once
  // the talker goes quiet.
  test('barge-in: the caller\'s voice over the talker mutes its audio at once and tells the service; quiet brings it back', async () => {
    const page = await live({ wallClock: true });
    page.replyArrives();
    const mode = () => { for (const i of page.intervals) if (!i.cleared && i.ms === 100) i.fn(); };
    page.levels.output = 0.5;
    page.runFrames(1);
    mode();
    assert.equal(page.el('state').textContent, 'Speaking');
    page.levels.input = 0.5;
    page.runFrames(10); // 160 ms: not yet
    assert.equal(page.players[0].muted, false);
    page.runFrames(10); // 320 ms of his voice over the talker
    await settle();
    assert.equal(page.players[0].muted, true, 'the talker is muted on the page at once');
    assert.deepEqual(page.requests.filter((r) => r.url === 'api/call/barge-in').map((r) => r.body), [{ callId: 'call-1' }]);
    page.runFrames(20);
    await settle();
    assert.equal(page.requests.filter((r) => r.url === 'api/call/barge-in').length, 1, 'once per stretch of speech');
    // The talker stops: its next reply is heard.
    page.levels.output = 0;
    page.levels.input = 0;
    page.runFrames(30);
    mode();
    page.runFrames(1);
    assert.equal(page.players[0].muted, false);
    // Muted or paused, his voice is not a barge-in.
    page.levels.output = 0.5;
    page.runFrames(1);
    mode();
    page.el('mute').click();
    page.levels.input = 0.5;
    page.runFrames(30);
    await settle();
    assert.equal(page.requests.filter((r) => r.url === 'api/call/barge-in').length, 1);
  });

  test('mute disables the microphone track; End closes the peer and tells the talk service', async () => {
    const page = await live();
    page.el('mute').click();
    assert.equal(page.micTracks[0].enabled, false);
    // The talk service hears of it, to mute the session's input and hold
    // results until unmute (Ivan, 2026-12-02).
    await settle();
    page.el('mute').click();
    await settle();
    assert.deepEqual(page.requests.filter((r) => r.url === 'api/call/mute').map((r) => r.body),
      [{ callId: 'call-1', muted: true }, { callId: 'call-1', muted: false }]);
    assert.equal(page.micTracks[0].enabled, true);
    page.el('mute').click();
    page.el('end').click();
    await settle();
    assert.equal(page.peers[0].closed, true);
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'end-button' }]);
  });

  test('a session that cannot start ends the attempt with the reason and tells the talk service', async () => {
    const page = gpt({ connectAnswer: { status: 502, body: { error: 'voice-unavailable' } } });
    await settle();
    assert.equal(page.el('notice').textContent, 'Could not start the voice session. Try again.');
    assert.deepEqual(page.ends(), [{ callId: 'call-1', trigger: 'start-failed' }]);
    assert.ok(page.stoppedTracks.length >= 1, 'the microphone is released');
    assert.equal(page.peers[0].closed, true);
  });
});

describe('voice call page: live status', () => {
  // The progress line as shown: its label, then its seconds.
  const line = (page) => `${page.el('progressLabel').textContent}${page.el('progressTime').textContent}`;

  // The screen said only "Listening" while Shumabit worked. The status line
  // follows the talker (Listening, Thinking…, Speaking) and, while a task
  // runs, a line under its chip says what the real agent's turn is doing.

  test('ElevenLabs: Thinking… from the caller\'s transcript until the talker speaks, longer than the 4 s result wait', async () => {
    const page = openPage({ wallClock: true });
    await settle();
    const session = page.sessions[0];
    session.onMessage({ role: 'user', message: 'What are this week\'s orders?' });
    assert.equal(page.el('state').textContent, 'Thinking…');
    page.runFrames(320); // about 5 s
    assert.equal(page.el('state').textContent, 'Thinking…');
    session.onModeChange({ mode: 'speaking' });
    assert.equal(page.el('state').textContent, 'Speaking');
  });

  test('Thinking… ends when the caller speaks again, or after 15 s without an answer', async () => {
    const page = openPage({ wallClock: true });
    await settle();
    const session = page.sessions[0];
    session.onMessage({ role: 'user', message: 'Hmm.' });
    page.runFrames(950); // about 15 s
    assert.equal(page.el('state').textContent, 'Listening');
    session.onMessage({ role: 'user', message: 'Are you there?' });
    page.levels.input = 0.5;
    page.runFrames(30);
    assert.equal(page.el('state').textContent, 'Listening');
  });

  test('ElevenLabs: the open task\'s progress shows under its chip, its seconds counting on between polls', async () => {
    const page = openPage({ wallClock: true, taskProgress: { label: 'Reading files', elapsedS: 3 } });
    await settle();
    await page.sessions[0].clientTools.ask_agent({ task: 'Check the orders', label: 'Checking orders' });
    assert.equal(page.el('progress').hidden, true, 'nothing before the first status');
    page.runTimers();
    await settle();
    assert.equal(page.el('progress').hidden, false);
    assert.equal(line(page), 'Reading files · 3 s');
    const label = page.el('progressLabel');
    let announced = 0;
    let text = label.textContent;
    Object.defineProperty(label, 'textContent', { get: () => text, set: (v) => { text = v; announced += 1; } });
    page.runFrames(130); // about 2 s
    assert.equal(line(page), 'Reading files · 5 s');
    assert.equal(announced, 0, 'the live region (the label) is not rewritten as the seconds tick');
    assert.equal(page.el('state').textContent, 'Listening · working on it');
    page.status.task = 'done';
    page.runTimers();
    await settle();
    assert.equal(page.el('progress').hidden, true);
  });

  test('GPT-Live: the service\'s open tasks show the chip, the progress and the working face', async () => {
    const page = openPage({
      wallClock: true, persona: PERSONA,
      start: { status: 200, body: { engine: 'openai', callId: 'call-1', chatLabel: 'Test chat' } },
      callTasks: [{ taskId: 't1', progress: { label: 'Running a command', elapsedS: 7 } }],
    });
    await settle();
    page.peerState('connected');
    await settle();
    assert.equal(page.el('task').hidden, true);
    page.runTimers();
    await settle();
    assert.ok(page.paths().includes('api/call/tasks'));
    assert.equal(page.el('task').hidden, false);
    assert.equal(page.el('taskText').textContent, 'Working on it');
    assert.equal(line(page), 'Running a command · 7 s');
    assert.equal(page.el('state').textContent, 'Listening · working on it');
    assert.equal(page.face(), PERSONA.images.working);
    page.status.callTasks = [];
    page.runTimers();
    await settle();
    assert.equal(page.el('task').hidden, true);
    assert.equal(page.el('progress').hidden, true);
    // A result waiting for a paused session to wake asks the caller to speak.
    page.status.resultReady = true;
    page.runTimers();
    await settle();
    assert.equal(page.el('state').textContent, 'Result ready — say something');
    page.status.resultReady = false;
    page.runTimers();
    await settle();
    assert.equal(page.el('state').textContent, 'Listening');
  });
});

describe('voice call page: silence end on ElevenLabs', () => {
  test('the heartbeat brings the silence end: the page says so and ends its session', async () => {
    const page = openPage({ pingStatus: 404, pingBody: { error: 'ended', reason: 'silence', minutes: 10 } });
    await settle();
    page.ping();
    await settle();
    assert.equal(page.el('notice').textContent, 'Call ended: 10 minutes of silence.');
    assert.equal(page.el('state').textContent, 'Call ended · tap to call again');
    assert.equal(page.conversation().ended, 1, 'the voice session (and its microphone) ends');
  });
});

describe('voice call page: the heartbeat says whether the caller is speaking', () => {
  // The service ends a silent call; words reach it only at a turn's end, so
  // the heartbeat tells it a sentence is in progress (speech-level input
  // since the last heartbeat) and the end waits a little.
  test('speech since the last heartbeat is sent with it; quiet, or the microphone muted, is not', async () => {
    const page = openPage({ wallClock: true });
    await settle();
    page.ping();
    page.levels.input = 0.5;
    page.runFrames(5);
    page.ping();
    page.levels.input = 0;
    page.runFrames(2000); // about 32 s of quiet
    page.ping();
    page.el('mute').click();
    page.levels.input = 0.5;
    page.runFrames(5);
    page.ping();
    await settle();
    const pings = page.requests.filter((r) => r.url === 'api/call/ping').map((r) => r.body.speaking);
    assert.deepEqual(pings, [false, true, false, false]);
  });
});

// Ivan, 2026-12-02: a button on the call screen opens the call's chat to
// read the answers there (Telegram's web_app_open_tg_link, as
// openTelegramLink posts it), on Desktop and the web clients, where the
// call goes on.
describe('voice call page: the chat button', () => {
  const LINK = 'https://t.me/c/3369922517/24';
  const withLink = (platform, link = LINK) => openPage({
    hash: `${TELEGRAM_HASH}&tgWebAppPlatform=${platform}`,
    start: { status: 200, body: { conversationToken: 'conv-token', callId: 'call-1', callRef: 'ref-1', chatLabel: 'Team · Ads', ...(link ? { chatLink: link } : {}) } },
  });
  const opened = (page) => page.posted.filter((e) => e.type === 'web_app_open_tg_link').map((e) => e.data);

  test('no link, no button', async () => {
    const page = withLink('macos', null);
    await settle();
    assert.equal(page.el('openChat').hidden, true);
  });

  test('on Desktop the chat opens and the call goes on, and the screen says so', async () => {
    const page = withLink('macos');
    await settle();
    assert.equal(page.el('openChat').hidden, false);
    page.el('openChat').click();
    await settle();
    assert.deepEqual(opened(page), [{ path_full: '/c/3369922517/24' }]);
    assert.deepEqual(page.ends(), []);
    assert.equal(page.el('state').textContent, 'Listening');
    assert.equal(page.el('notice').textContent, 'The chat is open in Telegram. The call goes on.');
  });

  test('on a phone there is no chat button: Ivan minimizes the Mini App himself', async () => {
    for (const platform of ['ios', 'android']) {
      const page = withLink(platform);
      await settle();
      assert.equal(page.el('openChat').hidden, true, platform);
    }
  });
});
