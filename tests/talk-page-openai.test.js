'use strict';

// The page's GPT-Live module with a fake WebRTC peer and Web Audio. What
// must hold: the page only sends its microphone and plays the reply. It
// first offers no data channel at all, retries once with one only when the
// service says Live refused the offer, and never sends on it; the screen
// follows audio levels; every way out releases the microphone and the peer.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const TalkOpenAI = require('../voice-call/web/openai-engine');

function fakeEnv() {
  let clock = 0;
  const timers = [];
  const intervals = [];
  const peers = [];
  const players = [];
  const levels = new Map(); // stream → level (RMS of float samples)
  const contexts = [];

  class FakeStream {
    constructor(tracks = []) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks; }
  }

  class FakeChannel {
    constructor(label) { this.label = label; }
    send() { throw new Error('the page must never send on the data channel'); }
  }

  class FakePeer {
    constructor() {
      this.listeners = {};
      this.tracks = [];
      this.channels = [];
      this.connectionState = 'new';
      this.iceGatheringState = 'gathering';
      this.closed = false;
      this.remote = null;
      peers.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
    fire(type, event = {}) { for (const fn of [...(this.listeners[type] || [])]) fn(event); }
    addTrack(track, stream) { this.tracks.push({ track, stream }); }
    createDataChannel(label) { const c = new FakeChannel(label); this.channels.push(c); return c; }
    async createOffer() {
      const media = this.channels.length ? 'm=audio 9 x\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' : 'm=audio 9 x\r\n';
      return { type: 'offer', sdp: `v=0\r\n${media}` };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      // ICE gathering finishes a moment later.
      Promise.resolve().then(() => { this.iceGatheringState = 'complete'; this.fire('icegatheringstatechange'); });
    }
    async setRemoteDescription(desc) { this.remote = desc; }
    close() { this.closed = true; this.connectionState = 'closed'; }
    state(value) { this.connectionState = value; this.fire('connectionstatechange'); }
  }

  class FakeAudioContext {
    constructor() { this.closed = false; contexts.push(this); }
    createAnalyser() {
      const node = { fftSize: 2048, stream: null, getFloatTimeDomainData: (buf) => buf.fill(levels.get(node.stream) || 0) };
      return node;
    }
    createMediaStreamSource(stream) { return { connect: (node) => { node.stream = stream; } }; }
    close() { this.closed = true; return Promise.resolve(); }
  }

  const audio = { blocked: false };
  class FakeAudio {
    constructor() { this.srcObject = null; this.plays = 0; this.attrs = {}; players.push(this); }
    setAttribute(name, value) { this.attrs[name] = value; }
    play() { this.plays += 1; return audio.blocked ? Promise.reject(Object.assign(new Error('tap first'), { name: 'NotAllowedError' })) : Promise.resolve(); }
  }

  const env = {
    RTCPeerConnection: FakePeer,
    AudioContext: FakeAudioContext,
    Audio: FakeAudio,
    MediaStream: FakeStream,
    Date: { now: () => clock },
    setTimeout: (fn, ms) => { const t = { fn, at: clock + ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; intervals.push(t); return t; },
    clearInterval: (t) => { if (t) t.cleared = true; },
  };
  const stopped = [];
  const micTrack = { enabled: true, stop() { stopped.push('mic'); } };
  const mic = new FakeStream([micTrack]);
  return {
    env, peers, players, levels, contexts, mic, micTrack, stopped, FakeStream, audio,
    advance(ms) {
      const until = clock + ms;
      for (;;) {
        const due = timers.filter((t) => !t.cleared && t.at <= until).sort((a, b) => a.at - b.at)[0];
        const tick = intervals.find((t) => !t.cleared);
        if (!due && !tick) break;
        if (due && (!tick || due.at <= clock + (tick.ms || 100))) { due.cleared = true; clock = Math.max(clock, due.at); due.fn(); continue; }
        if (clock + tick.ms > until) break;
        clock += tick.ms;
        for (const t of intervals) if (!t.cleared) t.fn();
      }
      clock = until;
    },
  };
}

async function start(f, { connect, onConnect, onDisconnect, onModeChange, onAudioBlocked, signal } = {}) {
  const offers = [];
  const session = await TalkOpenAI.startSession({
    mic: f.mic,
    env: f.env,
    connect: connect || (async (sdp) => { offers.push(sdp); return 'v=0\r\nanswer\r\n'; }),
    onConnect, onDisconnect, onModeChange, onAudioBlocked, signal,
  });
  return { session, offers };
}

describe('GPT-Live on the page', () => {
  test('the first offer carries the microphone and no data channel; the answer is applied; live once media flows', async () => {
    const f = fakeEnv();
    let connected = 0;
    const { offers } = await start(f, { onConnect: () => { connected += 1; } });
    assert.equal(offers.length, 1);
    assert.doesNotMatch(offers[0], /m=application/);
    const [peer] = f.peers;
    assert.equal(peer.channels.length, 0);
    assert.deepEqual(peer.tracks.map((t) => t.track), [f.micTrack]);
    assert.deepEqual(peer.remote, { type: 'answer', sdp: 'v=0\r\nanswer\r\n' });
    assert.equal(connected, 0);
    peer.state('connected');
    peer.state('connected');
    assert.equal(connected, 1);
  });

  test('offer-rejected rebuilds the peer with a data channel, once; the page never sends on it', async () => {
    const f = fakeEnv();
    const offers = [];
    const { session } = await start(f, {
      connect: async (sdp) => {
        offers.push(sdp);
        if (offers.length === 1) throw Object.assign(new Error('offer-rejected'), { code: 'offer-rejected' });
        return 'v=0\r\nanswer\r\n';
      },
    });
    assert.equal(offers.length, 2);
    assert.match(offers[1], /m=application/);
    assert.equal(f.peers[0].closed, true);
    assert.deepEqual(f.peers[1].channels.map((c) => c.label), ['oai-events']);
    assert.ok(session);

    const g = fakeEnv();
    let tries = 0;
    await assert.rejects(start(g, { connect: async () => { tries += 1; throw Object.assign(new Error('x'), { code: 'offer-rejected' }); } }), (err) => err.code === 'offer-rejected');
    assert.equal(tries, 2);
    assert.ok(g.peers.every((p) => p.closed));
    assert.deepEqual(g.stopped, ['mic']);
  });

  test('any other refusal fails at once, with no retry, and releases the microphone and the peer', async () => {
    const f = fakeEnv();
    let tries = 0;
    await assert.rejects(start(f, { connect: async () => { tries += 1; throw Object.assign(new Error('voice-unavailable'), { code: 'voice-unavailable' }); } }));
    assert.equal(tries, 1);
    assert.equal(f.peers[0].closed, true);
    assert.deepEqual(f.stopped, ['mic']);
    assert.ok(f.contexts.every((c) => c.closed));
  });

  test('the reply plays, and speaking/listening follow its level with a short hold', async () => {
    const f = fakeEnv();
    const modes = [];
    const { session } = await start(f, { onModeChange: ({ mode }) => modes.push(mode) });
    const [peer] = f.peers;
    const reply = new f.FakeStream([{ kind: 'audio' }]);
    peer.fire('track', { streams: [reply], track: reply.tracks[0] });
    assert.equal(f.players[0].srcObject, reply);
    assert.equal(f.players[0].plays, 1);
    f.levels.set(reply, 0.1);
    f.levels.set(f.mic, 0.05);
    f.advance(200);
    assert.deepEqual(modes, ['speaking']);
    assert.ok(session.getOutputVolume() > TalkOpenAI.SPEECH_LEVEL);
    assert.ok(Math.abs(session.getInputVolume() - 0.2) < 1e-6);
    f.levels.set(reply, 0);
    f.advance(200);
    assert.deepEqual(modes, ['speaking'], 'held through a short dip');
    f.advance(400);
    assert.deepEqual(modes, ['speaking', 'listening']);
  });

  test('mute disables the microphone track; endSession releases everything and nothing reports a loss after', async () => {
    const f = fakeEnv();
    const lost = [];
    const { session } = await start(f, { onDisconnect: (d) => lost.push(d) });
    session.setMicMuted(true);
    assert.equal(f.micTrack.enabled, false);
    session.setMicMuted(false);
    assert.equal(f.micTrack.enabled, true);
    await session.endSession();
    assert.equal(f.peers[0].closed, true);
    assert.deepEqual(f.stopped, ['mic']);
    assert.ok(f.contexts.every((c) => c.closed));
    f.peers[0].state('failed');
    assert.deepEqual(lost, []);
  });

  test('in a page the player is a hidden inline element while the call lasts', async () => {
    const f = fakeEnv();
    const attached = [];
    f.env.document = { body: { appendChild: (el) => attached.push(el), removeChild: (el) => attached.splice(attached.indexOf(el), 1) } };
    const { session } = await start(f);
    assert.deepEqual(attached, f.players);
    assert.equal(f.players[0].hidden, true);
    assert.equal(f.players[0].attrs.playsinline, '');
    await session.endSession();
    assert.deepEqual(attached, []);
  });

  test('a failed peer, or one disconnected past the grace, is a lost call; a short blip is not; no media in 20 s is lost', async () => {
    const f = fakeEnv();
    const lost = [];
    await start(f, { onDisconnect: (d) => lost.push(d) });
    const [peer] = f.peers;
    peer.state('connected');
    peer.state('disconnected');
    f.advance(2000);
    peer.state('connected');
    f.advance(10_000);
    assert.deepEqual(lost, []);
    peer.state('disconnected');
    f.advance(6000);
    assert.deepEqual(lost, [{ reason: 'error' }]);
    assert.deepEqual(f.stopped, ['mic']);

    const g = fakeEnv();
    const gLost = [];
    await start(g, { onDisconnect: (d) => gLost.push(d) });
    g.peers[0].state('failed');
    g.peers[0].state('failed');
    assert.deepEqual(gLost, [{ reason: 'error' }]);

    const h = fakeEnv();
    const hLost = [];
    await start(h, { onDisconnect: (d) => hLost.push(d) });
    h.advance(21_000);
    assert.deepEqual(hLost, [{ reason: 'error' }]);
  });

  test('a reply the WebView refuses to play is reported once; resumeAudio plays it after a tap', async () => {
    const f = fakeEnv();
    f.audio.blocked = true;
    const blocked = [];
    const { session } = await start(f, { onAudioBlocked: () => blocked.push(1) });
    const reply = new f.FakeStream([{ kind: 'audio' }]);
    f.peers[0].fire('track', { streams: [reply], track: reply.tracks[0] });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(blocked, [1]);
    f.audio.blocked = false;
    assert.equal(await session.resumeAudio(), true);
    assert.equal(f.players[0].plays, 2);
    await session.endSession();
    assert.equal(await session.resumeAudio(), false, 'nothing plays after the end');
  });

  test('aborting the signal while the offer is out releases the microphone and the peer at once; the start rejects', async () => {
    const f = fakeEnv();
    const controller = new AbortController();
    let connectCalled;
    const called = new Promise((r) => { connectCalled = r; });
    const starting = start(f, {
      signal: controller.signal,
      connect: () => { connectCalled(); return new Promise(() => {}); },
    });
    await called;
    controller.abort();
    assert.deepEqual(f.stopped, ['mic']);
    assert.equal(f.peers[0].closed, true);
    // The pending connect is the app's fetch, cancelled by the same signal;
    // here it never answers, so the start is left pending, released.
    const g = fakeEnv();
    const done = new AbortController();
    done.abort();
    await assert.rejects(start(g, { signal: done.signal }), (err) => err.code === 'ended');
    assert.deepEqual(g.stopped, ['mic']);
    assert.equal(g.peers.length, 0);
    void starting;
  });
});
