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
    const classes = new Set();
    this.classList = {
      toggle: (c, on) => { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
      contains: (c) => classes.has(c),
    };
  }

  get firstChild() { return this.children[0] || null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { if (!this.disabled) for (const fn of this.listeners.click || []) fn({ type: 'click' }); }
  getContext() {
    const gradient = { addColorStop() {} };
    return new Proxy({}, {
      get: (_, prop) => (prop === 'createRadialGradient' || prop === 'createLinearGradient' ? () => gradient : () => {}),
      set: () => true,
    });
  }
}

const IDS = ['chat', 'orbButton', 'orb', 'state', 'task', 'taskText', 'caps', 'notice', 'mute', 'captions', 'end'];

function permissionError() {
  return Object.assign(new Error('The request is not allowed by the user agent'), { name: 'NotAllowedError' });
}

/**
 * Loads the page. `mic` is a list of outcomes for successive getUserMedia
 * calls ('ok' or 'denied'); `audio` is what a fresh AudioContext does
 * ('running' or 'suspended', which never resumes without a tap);
 * `sessionError` makes startSession throw it.
 */
function openPage({ hash = TELEGRAM_HASH, mic = ['ok'], audio = 'running', sessionError = null, start = { status: 200, body: { conversationToken: 'conv-token', callId: 'call-1', chatLabel: 'Test chat' } } } = {}) {
  const elements = new Map(IDS.map((id) => [id, new FakeElement(id)]));
  const requests = [];
  const micCalls = [];
  const sessions = [];
  const stoppedTracks = [];
  const audioContexts = [];

  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    const res = url === 'api/call/start' ? start : { status: 200, body: { ended: true } };
    return { ok: res.status < 400, status: res.status, json: async () => res.body };
  };

  const navigator = {
    mediaDevices: {
      async getUserMedia(constraints) {
        const outcome = mic[Math.min(micCalls.length, mic.length - 1)];
        micCalls.push(constraints);
        if (outcome === 'denied') throw permissionError();
        const track = { stop() { stoppedTracks.push(micCalls.length); } };
        return { getTracks: () => [track] };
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
  }

  const ElevenLabsClient = {
    Conversation: {
      async startSession(options) {
        sessions.push(options);
        if (sessionError) throw sessionError;
        const conversation = {
          endSession: async () => {},
          getInputVolume: () => 0,
          getOutputVolume: () => 0,
          setMicMuted() {},
          sendContextualUpdate() {},
          sendUserMessage() {},
        };
        options.onConnect?.({ conversationId: 'c' });
        return conversation;
      },
    },
  };

  const document = {
    visibilityState: 'visible',
    baseURI: 'https://chat.example/talk/',
    getElementById: (id) => elements.get(id) || null,
    createElement: () => new FakeElement('p'),
    addEventListener() {},
  };

  const sandbox = {
    document,
    navigator,
    fetch,
    location: { hash },
    URL,
    URLSearchParams,
    console,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 0,
    // Timers run at once so the audio probe's wait does not slow the suite.
    setTimeout: (fn) => setImmediate(fn),
    clearTimeout: () => {},
    AudioContext: FakeAudioContext,
    ElevenLabsClient,
    addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.parent = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LOGIC_SRC, sandbox, { filename: 'call-logic.js' });
  vm.runInContext(APP_SRC, sandbox, { filename: 'app.js' });

  return {
    el: (id) => elements.get(id),
    requests, micCalls, sessions, stoppedTracks, audioContexts,
    paths: () => requests.map((r) => r.url),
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
    assert.equal(page.sessions[0].customLlmExtraBody.callId, 'call-1');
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
    assert.deepEqual(page.requests[1].body, { callId: 'call-1' });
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
