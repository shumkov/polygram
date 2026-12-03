'use strict';

// The bot page runs the call page's GPT-Live module with a gated output:
// the reply's element is muted and the reply plays only through a gain node
// that starts at zero. Without Web Audio there is no gate, so the reply
// stays muted: the gate fails closed.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const TalkOpenAI = require('../voice-call/web/openai-engine');
const MeetReport = require('../voice-call/web/meet-report');

function env({ audio = true } = {}) {
  const gains = [];
  const players = [];
  let peer = null;
  class FakeStream {
    constructor(tracks = []) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks; }
  }
  class FakePeer {
    constructor() { this.listeners = {}; this.iceGatheringState = 'complete'; this.connectionState = 'new'; peer = this; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener() {}
    fire(type, event) { for (const fn of this.listeners[type] || []) fn(event); }
    addTrack() {}
    createDataChannel() { return {}; }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription(d) { this.remote = d; }
    close() {}
  }
  class FakeAudioContext {
    constructor() { this.destination = { name: 'speakers' }; this.currentTime = 0; this.state = 'running'; }
    createAnalyser() { return { fftSize: 1024, getFloatTimeDomainData: (b) => b.fill(0) }; }
    createGain() {
      const node = { gain: { value: 1, setTargetAtTime(v) { this.value = v; } }, to: [], connect(n) { this.to.push(n); } };
      gains.push(node);
      return node;
    }
    createMediaStreamSource(stream) { return { stream, connect() {} }; }
    close() { return Promise.resolve(); }
  }
  class FakeAudio {
    constructor() { this.muted = false; this.srcObject = null; players.push(this); }
    setAttribute() {}
    play() { return Promise.resolve(); }
  }
  const w = {
    RTCPeerConnection: FakePeer, MediaStream: FakeStream, Audio: FakeAudio,
    ...(audio ? { AudioContext: FakeAudioContext } : {}),
    setTimeout: (fn) => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, Date,
  };
  return { w, gains, players, peer: () => peer, mic: new FakeStream([{ stop() {} }]), FakeStream };
}

describe('gated reply on the bot page', () => {
  test('the reply plays only through a gain that starts closed; setGate opens and shuts it', async () => {
    const e = env();
    const session = await TalkOpenAI.startSession({ mic: e.mic, connect: async () => 'answer-sdp', gated: true, env: e.w });
    e.peer().fire('track', { streams: [new e.FakeStream([{}])], track: {} });
    assert.equal(e.players[0].muted, true, 'the element itself never plays the reply');
    assert.equal(e.gains.length, 1);
    assert.equal(e.gains[0].gain.value, 0);
    assert.equal(e.gains[0].to[0].name, 'speakers');
    assert.equal(session.setGate(true), true);
    assert.equal(e.gains[0].gain.value, 1);
    session.setGate(false);
    assert.equal(e.gains[0].gain.value, 0);
  });

  test('without Web Audio the reply stays muted: no gate, no voice', async () => {
    const e = env({ audio: false });
    const session = await TalkOpenAI.startSession({ mic: e.mic, connect: async () => 'answer-sdp', gated: true, env: e.w });
    e.peer().fire('track', { streams: [new e.FakeStream([{}])], track: {} });
    assert.equal(e.players[0].muted, true);
    assert.equal(session.setGate(true), false);
  });

  test('a call (not gated) plays the reply from its element as before', async () => {
    const e = env();
    const session = await TalkOpenAI.startSession({ mic: e.mic, connect: async () => 'answer-sdp', env: e.w });
    e.peer().fire('track', { streams: [new e.FakeStream([{}])], track: {} });
    assert.equal(e.players[0].muted, false);
    assert.equal(e.gains.length, 0);
    assert.equal(session.setGate(true), false);
  });
});

// What the bot page tells the talk service when it fails: the next failure in
// Recall's browser must be readable from the service log alone, and a URL's
// path or query (where a token can sit) never leaves the page.
describe('the bot page\'s failure reports', () => {
  test('an error goes by name, code, message and stack; URLs in it lose their query', () => {
    const err = Object.assign(new Error('Failed to construct \'Worker\': blob:https://chat.umi.store/3f2a?x=1 is denied'), { name: 'SecurityError', code: 18 });
    err.stack = 'SecurityError: denied\n    at getUserMedia (https://bot.example/inject.js?token=secret#k:4:15)\n    at main (https://chat.umi.store/talk/meet/bot/meet-bot.js:86:52)';
    const event = MeetReport.errorEvent(err, 'Mozilla/5.0 Chrome/131.0.0.0');
    assert.equal(event.type, 'error');
    assert.equal(event.name, 'SecurityError');
    assert.equal(event.code, 18);
    assert.equal(event.message, 'Failed to construct \'Worker\': blob:https://chat.umi.store/3f2a is denied');
    assert.match(event.stack, /at getUserMedia \(https:\/\/bot\.example\/inject\.js:4:15\)/);
    assert.match(event.stack, /at main \(https:\/\/chat\.umi\.store\/talk\/meet\/bot\/meet-bot\.js:86:52\)/);
    assert.ok(!/secret|token=|#k/.test(JSON.stringify(event)));
    assert.equal(event.ua, 'Mozilla/5.0 Chrome/131.0.0.0');
  });

  test('a thrown string or code-only error still reports something to read', () => {
    assert.deepEqual(MeetReport.errorEvent('boom', ''), { type: 'error', name: 'string', code: null, message: 'boom', stack: '', ua: '' });
    const fromService = Object.assign(new Error('voice-unavailable'), { code: 'voice-unavailable' });
    assert.equal(MeetReport.errorEvent(fromService, '').code, 'voice-unavailable');
    assert.ok(MeetReport.errorEvent(Object.assign(new Error('x'), { stack: 'y'.repeat(10_000) }), '').stack.length <= 2001);
  });

  test('a refused action goes by directive and the origin it pointed at, nothing more', () => {
    const ws = MeetReport.violationEvent({
      effectiveDirective: 'connect-src', blockedURI: 'wss://meeting-data.bot.recall.ai/api/v1/audio?token=secret',
      sourceFile: 'https://chat.umi.store/talk/meet/bot/meet-bot.js?v=1', lineNumber: 86, disposition: 'report',
    });
    assert.deepEqual(ws, { type: 'csp', directive: 'connect-src', blocked: 'wss://meeting-data.bot.recall.ai', source: 'https://chat.umi.store/talk/meet/bot/meet-bot.js', line: 86, enforced: false });
    const worker = MeetReport.violationEvent({ effectiveDirective: 'worker-src', blockedURI: 'blob', sourceFile: '', lineNumber: 0, disposition: 'enforce' });
    assert.deepEqual(worker, { type: 'csp', directive: 'worker-src', blocked: 'blob', source: '', line: 0, enforced: true });
    assert.equal(MeetReport.violationEvent({ effectiveDirective: 'worker-src', blockedURI: 'blob:https://chat.umi.store/3f2a' }).blocked, 'blob');
    assert.equal(MeetReport.violationEvent({ violatedDirective: 'script-src', blockedURI: 'inline' }).blocked, 'inline');
  });
});
