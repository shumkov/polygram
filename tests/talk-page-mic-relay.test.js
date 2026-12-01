'use strict';

// Browser mic relay for ElevenLabs calls (voice-call/web/mic-relay.js):
// taps the SDK's LiveKit microphone track without a second getUserMedia,
// downsamples to 16 kHz PCM16LE mono, latches talkerSpeaking across 500 ms
// chunks, skips silent chunks after a trailing silence tail, handles mute /
// unmute / track re-attachment, and degrades cleanly if the track is absent.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RELAY_SRC = fs.readFileSync(path.join(__dirname, '..', 'voice-call', 'web', 'mic-relay.js'), 'utf8');

function loadRelay() {
  const ctx = {
    window: {},
    self: null,
    Int16Array,
    Float32Array,
    Uint8Array,
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
  };
  ctx.self = ctx.window;
  vm.runInNewContext(RELAY_SRC, ctx);
  return ctx.window.TalkMicRelay;
}

describe('TalkMicRelay', () => {
  test('downsamples 48 kHz Float32 to 16 kHz PCM16LE mono and latches talkerSpeaking across 500 ms chunk', async () => {
    const Relay = loadRelay();
    const posted = [];
    let processorFn = null;
    let trackListeners = {};
    const fakeTrack = {
      readyState: 'live',
      addEventListener: (ev, fn) => { (trackListeners[ev] ||= []).push(fn); },
      removeEventListener: () => {},
    };
    const fakeParticipant = {
      listeners: {},
      getTrackPublication: (source) => (source === 'microphone' ? { track: { mediaStreamTrack: fakeTrack } } : null),
      on: (ev, fn) => { (fakeParticipant.listeners[ev] ||= []).push(fn); },
      off: () => {},
    };
    const fakeConversation = { connection: { room: { localParticipant: fakeParticipant } } };
    let closedCtx = false;
    class FakeAudioContext {
      constructor() { this.sampleRate = 48000; this.state = 'running'; this.destination = {}; }
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() {
        return {
          connect() {},
          disconnect() {},
          set onaudioprocess(fn) { processorFn = fn; },
        };
      }
      close() { closedCtx = true; return Promise.resolve(); }
    }
    let speaking = false;
    const relay = Relay.start({
      conversation: fakeConversation,
      callId: 'AbCdEfGhIjKlMnOpQrStUv',
      isTalkerSpeaking: () => speaking,
      sendChunk: (payload) => { posted.push(payload); return Promise.resolve(); },
      env: { AudioContext: FakeAudioContext, MediaStream: function MS(tracks) { this.tracks = tracks; } },
    });
    assert.ok(relay.active);
    assert.equal(typeof processorFn, 'function');

    // Feed 500 ms at 48 kHz = 24,000 samples in two 12,000-sample voiced blocks.
    // Talker speaks only during the FIRST half; chunk must still latch talkerSpeaking = true!
    const voiced = new Float32Array(12000);
    for (let i = 0; i < voiced.length; i += 1) voiced[i] = Math.sin(i * 0.05) * 0.3;
    speaking = true;
    processorFn({ inputBuffer: { getChannelData: () => voiced } });
    speaking = false;
    processorFn({ inputBuffer: { getChannelData: () => voiced } });

    assert.equal(posted.length, 1);
    assert.equal(posted[0].callId, 'AbCdEfGhIjKlMnOpQrStUv');
    assert.equal(posted[0].rate, 16000);
    assert.equal(posted[0].talkerSpeaking, true);
    assert.equal(Buffer.from(posted[0].pcm, 'base64').length, 16000);

    // Next voiced chunk with talker silent -> talkerSpeaking = false.
    processorFn({ inputBuffer: { getChannelData: () => voiced } });
    processorFn({ inputBuffer: { getChannelData: () => voiced } });
    assert.equal(posted.length, 2);
    assert.equal(posted[1].talkerSpeaking, false);

    // Silence chunks: sends trailing-silence tail (~700 ms -> 2 chunks of 500 ms), then skips pure silence!
    const silent = new Float32Array(24000);
    processorFn({ inputBuffer: { getChannelData: () => silent } });
    processorFn({ inputBuffer: { getChannelData: () => silent } });
    processorFn({ inputBuffer: { getChannelData: () => silent } });
    processorFn({ inputBuffer: { getChannelData: () => silent } });
    assert.equal(posted.length, 4, 'sends 2 tail chunks then stops posting silence');

    // Muted: skips posting even voiced audio.
    relay.setMuted(true);
    processorFn({ inputBuffer: { getChannelData: () => voiced } });
    processorFn({ inputBuffer: { getChannelData: () => voiced } });
    assert.equal(posted.length, 4);

    relay.stop();
    assert.equal(closedCtx, true);
  });

  test('re-attaches when LiveKit publishes a new mic track after unmute or ended', () => {
    const Relay = loadRelay();
    const posted = [];
    const processors = [];
    let currentTrack = null;
    const makeTrack = () => {
      const ls = {};
      return {
        readyState: 'live',
        addEventListener: (ev, fn) => { (ls[ev] ||= []).push(fn); },
        removeEventListener: () => {},
        emitEnded() { this.readyState = 'ended'; for (const fn of ls.ended || []) fn(); },
      };
    };
    currentTrack = makeTrack();
    const pListeners = {};
    const fakeParticipant = {
      getTrackPublication: (source) => (source === 'microphone' && currentTrack ? { track: { mediaStreamTrack: currentTrack } } : null),
      on: (ev, fn) => { (pListeners[ev] ||= []).push(fn); },
      off: () => {},
    };
    class FakeAudioContext {
      constructor() { this.sampleRate = 16000; this.state = 'running'; this.destination = {}; }
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {}, onaudioprocess: null };
        processors.push(node);
        return node;
      }
      close() { return Promise.resolve(); }
    }
    const relay = Relay.start({
      conversation: { connection: { room: { localParticipant: fakeParticipant } } },
      callId: 'AbCdEfGhIjKlMnOpQrStUv',
      sendChunk: (p) => { posted.push(p); return Promise.resolve(); },
      env: { AudioContext: FakeAudioContext, MediaStream: function MS(t) { this.t = t; } },
    });
    assert.equal(relay.active, true);
    assert.equal(processors.length, 1);

    // Track ends (e.g. mute stops hardware track) -> inactive until new track published.
    currentTrack.emitEnded();
    assert.equal(relay.active, false);

    // Unmute publishes a fresh LiveKit mic track -> re-attaches automatically.
    currentTrack = makeTrack();
    for (const fn of pListeners.localTrackPublished || []) fn();
    assert.equal(relay.active, true);
    assert.equal(processors.length, 2);

    const voiced = new Float32Array(8000);
    for (let i = 0; i < voiced.length; i += 1) voiced[i] = Math.sin(i * 0.1) * 0.25;
    processors[1].onaudioprocess({ inputBuffer: { getChannelData: () => voiced } });
    assert.equal(posted.length, 1);
    relay.stop();
  });

  test('attaches AudioWorklet cleanly even if mic track swaps while addModule is in flight', async () => {
    const Relay = loadRelay();
    const posted = [];
    let resolveModule;
    let workletNodes = [];
    const makeTrack = () => ({ readyState: 'live', addEventListener() {}, removeEventListener() {} });
    let track = makeTrack();
    const pListeners = {};
    const participant = {
      getTrackPublication: (src) => (src === 'microphone' ? { track: { mediaStreamTrack: track } } : null),
      on: (ev, fn) => { (pListeners[ev] ||= []).push(fn); },
      off: () => {},
    };
    class FakeWorkletNode {
      constructor() { this.port = { onmessage: null }; workletNodes.push(this); }
      connect() {}
      disconnect() {}
    }
    class FakeAudioContext {
      constructor() {
        this.sampleRate = 16000;
        this.state = 'running';
        this.destination = {};
        this.audioWorklet = {
          addModule: () => new Promise((resolve) => { resolveModule = resolve; }),
        };
      }
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
      close() { return Promise.resolve(); }
    }
    const ctx = {
      window: {},
      self: null,
      document: { baseURI: 'https://chat.umi.store/talk/' },
      URL,
      Int16Array,
      Float32Array,
      Uint8Array,
      btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    };
    ctx.self = ctx.window;
    vm.runInNewContext(RELAY_SRC, ctx);
    const relay = ctx.window.TalkMicRelay.start({
      conversation: { connection: { room: { localParticipant: participant } } },
      callId: 'AbCdEfGhIjKlMnOpQrStUv',
      sendChunk: (p) => { posted.push(p); return Promise.resolve(); },
      env: { AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode, MediaStream: function MS(t) { this.t = t; } },
    });
    // Track swaps BEFORE addModule resolves!
    track = makeTrack();
    for (const fn of pListeners.localTrackPublished || []) fn();
    resolveModule();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(workletNodes.length, 1, 'second track must still attach worklet node once addModule resolves');
    const voiced = new Float32Array(8000);
    for (let i = 0; i < voiced.length; i += 1) voiced[i] = Math.sin(i * 0.1) * 0.25;
    workletNodes[0].port.onmessage({ data: voiced });
    assert.equal(posted.length, 1);
    relay.stop();
  });

  test('returns inactive no-op without throwing when LiveKit mic track is missing', () => {
    const Relay = loadRelay();
    const relay = Relay.start({
      conversation: {},
      callId: 'AbCdEfGhIjKlMnOpQrStUv',
      sendChunk: () => Promise.resolve(),
      env: {},
    });
    assert.equal(relay.active, false);
    relay.setMuted(true);
    relay.resume();
    relay.stop();
  });
});
