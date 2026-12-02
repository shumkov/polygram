/*
 * The page's side of a call on OpenAI's GPT-Live: a WebRTC peer that sends
 * the microphone and plays the reply, nothing more.
 *
 * The talk service holds the key and the session's configuration: the page
 * posts its SDP offer (api/call/connect, through `connect`) and gets the
 * answer. It sends no event to the session and reads none. Its first offer
 * has no data channel at all; if the service answers 'offer-rejected' (Live
 * refused that offer), it builds the peer again with one and retries once,
 * and still never uses it (the session also forbids it every event).
 * Tasks, results and the transcript run on the service's own connection.
 *
 * With `gated` (the Meet bot page), the reply's element is muted and the
 * reply plays only through a gain node that starts at zero, opened and shut
 * by `setGate`; without Web Audio there is no gain, so the reply stays
 * muted (the gate fails closed).
 *
 * The call screen animates from audio levels: an analyser on the microphone
 * and one on the reply (before the gate). Speaking/listening is the reply's level with a short
 * hold. The page loads it as a plain script; it defines window.TalkOpenAI.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TalkOpenAI = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The level above which the reply counts as speech (the same scale as
  // TalkLogic.isSpeech), and how long it stays "speaking" after it drops.
  const SPEECH_LEVEL = 0.06;
  const SPEAKING_HOLD_MS = 350;
  const MODE_EVERY_MS = 100;
  // An RMS of float samples is small for speech; this brings it to 0..1.
  const LEVEL_GAIN = 4;
  const ICE_GATHER_MS = 3000;
  const CONNECT_TIMEOUT_MS = 20000;
  // A peer "disconnected" this long is lost; a shorter blip recovers itself.
  const DISCONNECTED_GRACE_MS = 5000;
  const DATA_CHANNEL_LABEL = 'oai-events';

  function levelOf(analyser, buffer) {
    if (!analyser) return 0;
    try {
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
      return Math.min(1, Math.sqrt(sum / buffer.length) * LEVEL_GAIN);
    } catch (e) {
      return 0;
    }
  }

  function waitForIce(pc, ms, setTimer, clearTimer) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimer(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
      const check = () => { if (pc.iceGatheringState === 'complete') done(); };
      // Past the wait, the candidates gathered so far go out.
      const timer = setTimer(done, ms);
      pc.addEventListener('icegatheringstatechange', check);
    });
  }

  /**
   * Starts the call. Resolves once the answer is applied; `onConnect` runs
   * when media flows. The returned object is what app.js uses for a
   * session: endSession, setMicMuted, getInputVolume, getOutputVolume, and
   * resumeAudio for a reply the WebView would not play without a tap.
   * Aborting `signal` (the call ended while connecting) releases the
   * microphone and the peer at once, and the start rejects.
   *
   * @param {object} opts
   * @param {MediaStream} opts.mic                  the page's microphone; this module stops it at the end
   * @param {(sdp: string) => Promise<string>} opts.connect  posts the offer, resolves with the answer
   * @param {Function} [opts.onConnect]
   * @param {(details: { reason: string }) => void} [opts.onDisconnect]
   * @param {(mode: { mode: 'speaking'|'listening' }) => void} [opts.onModeChange]
   * @param {Function} [opts.onAudioBlocked]  the reply cannot play until a tap (resumeAudio then)
   * @param {AbortSignal} [opts.signal]
   * @param {object} [opts.env]  window-like: RTCPeerConnection, AudioContext, Audio, MediaStream, setTimeout, clearTimeout, setInterval, clearInterval, Date
   */
  async function startSession(opts) {
    const env = opts.env || self;
    const setTimer = env.setTimeout.bind(env);
    const clearTimer = env.clearTimeout.bind(env);
    const nowMs = () => (env.Date || Date).now();
    let pc = null;
    let ended = false;
    let connected = false;
    let audioCtx = null;
    let inputAnalyser = null;
    let outputAnalyser = null;
    let gateNode = null;
    let buffer = null;
    let modeTimer = null;
    let lostTimer = null;
    let connectTimer = null;
    let mode = 'listening';
    let speakingAt = 0;
    const player = new env.Audio();
    player.autoplay = true;
    player.muted = false;
    // Some WebViews play a WebRTC stream only from an element in the page.
    const body = env.document && env.document.body;
    if (body) {
      try { player.setAttribute('playsinline', ''); player.hidden = true; body.appendChild(player); } catch (e) { /* plays detached */ }
    }

    function analyserFor(stream) {
      if (!audioCtx || !stream) return null;
      try {
        const node = audioCtx.createAnalyser();
        node.fftSize = 1024;
        audioCtx.createMediaStreamSource(stream).connect(node);
        if (!buffer) buffer = new Float32Array(node.fftSize);
        return node;
      } catch (e) {
        return null;
      }
    }

    // The reply through a gain starting at zero, for a gated page.
    function gainFor(stream) {
      if (!audioCtx || !stream) return null;
      try {
        const node = audioCtx.createGain();
        node.gain.value = 0;
        audioCtx.createMediaStreamSource(stream).connect(node);
        node.connect(audioCtx.destination);
        return node;
      } catch (e) {
        return null;
      }
    }

    function cleanup() {
      ended = true;
      if (modeTimer) env.clearInterval(modeTimer);
      clearTimer(lostTimer);
      clearTimer(connectTimer);
      modeTimer = null;
      if (pc) { try { pc.close(); } catch (e) { /* closed */ } }
      try { for (const track of opts.mic.getTracks()) track.stop(); } catch (e) { /* already stopped */ }
      try { player.srcObject = null; } catch (e) { /* gone */ }
      if (body) { try { body.removeChild(player); } catch (e) { /* not attached */ } }
      if (audioCtx) { try { Promise.resolve(audioCtx.close()).catch(() => {}); } catch (e) { /* closed */ } }
    }

    const stopped = () => Object.assign(new Error('ended'), { code: 'ended' });
    if (opts.signal) {
      if (opts.signal.aborted) { cleanup(); throw stopped(); }
      opts.signal.addEventListener('abort', () => { if (!ended) cleanup(); });
    }

    // Plays the reply; a WebView that wants a tap first refuses, and the page
    // asks for one (onAudioBlocked). Resolves whether it plays.
    function play() {
      let started;
      try { started = Promise.resolve(player.play()); } catch (e) { started = Promise.reject(e); }
      return started.then(() => true, () => false);
    }

    function lost() {
      if (ended) return;
      cleanup();
      if (opts.onDisconnect) opts.onDisconnect({ reason: 'error' });
    }

    function watchMode() {
      modeTimer = env.setInterval(() => {
        const speaking = levelOf(outputAnalyser, buffer) > SPEECH_LEVEL;
        if (speaking) speakingAt = nowMs();
        const next = speaking || nowMs() - speakingAt < SPEAKING_HOLD_MS ? 'speaking' : 'listening';
        if (next !== mode) {
          mode = next;
          if (opts.onModeChange) opts.onModeChange({ mode });
        }
      }, MODE_EVERY_MS);
    }

    // One peer and one offer; `withChannel` adds the (unused) data channel.
    async function negotiate(withChannel) {
      const peer = new env.RTCPeerConnection();
      pc = peer;
      peer.addEventListener('track', (event) => {
        if (peer !== pc) return;
        const stream = (event.streams && event.streams[0]) || new env.MediaStream([event.track]);
        player.srcObject = stream;
        if (opts.gated) {
          player.muted = true;
          gateNode = gainFor(stream);
        }
        outputAnalyser = analyserFor(stream);
        play().then((playing) => { if (!playing && !ended && opts.onAudioBlocked) opts.onAudioBlocked(); });
      });
      peer.addEventListener('connectionstatechange', () => {
        if (peer !== pc || ended) return;
        const state = peer.connectionState;
        if (state === 'connected') {
          clearTimer(lostTimer);
          lostTimer = null;
          if (!connected) {
            connected = true;
            clearTimer(connectTimer);
            if (opts.onConnect) opts.onConnect();
          }
        } else if (state === 'failed' || state === 'closed') {
          lost();
        } else if (state === 'disconnected' && !lostTimer) {
          lostTimer = setTimer(() => { lostTimer = null; if (peer.connectionState !== 'connected') lost(); }, DISCONNECTED_GRACE_MS);
        }
      });
      for (const track of opts.mic.getAudioTracks()) peer.addTrack(track, opts.mic);
      if (withChannel) peer.createDataChannel(DATA_CHANNEL_LABEL);
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await waitForIce(peer, ICE_GATHER_MS, setTimer, clearTimer);
      if (ended) throw stopped();
      return peer.localDescription.sdp;
    }

    try {
      const AudioCtx = env.AudioContext || env.webkitAudioContext;
      try { audioCtx = AudioCtx ? new AudioCtx() : null; } catch (e) { audioCtx = null; }
      // Only the screen's levels need it running; the reply plays without it.
      if (audioCtx && audioCtx.state !== 'running' && audioCtx.resume) Promise.resolve(audioCtx.resume()).catch(() => {});
      inputAnalyser = analyserFor(opts.mic);
      let answer;
      try {
        answer = await opts.connect(await negotiate(false));
      } catch (err) {
        if (!err || err.code !== 'offer-rejected' || ended) throw err;
        try { pc.close(); } catch (e) { /* closed */ }
        answer = await opts.connect(await negotiate(true));
      }
      if (ended) throw stopped();
      await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      connectTimer = setTimer(lost, CONNECT_TIMEOUT_MS);
      watchMode();
    } catch (err) {
      cleanup();
      throw err;
    }

    return {
      async endSession() { if (!ended) cleanup(); },
      resumeAudio() {
        if (ended) return Promise.resolve(false);
        if (audioCtx && audioCtx.state !== 'running' && audioCtx.resume) Promise.resolve(audioCtx.resume()).catch(() => {});
        return play();
      },
      /** Opens or shuts a gated reply; false when there is no gate. */
      setGate(open) {
        if (!gateNode || ended) return false;
        const target = open ? 1 : 0;
        try { gateNode.gain.setTargetAtTime(target, audioCtx.currentTime, 0.007); } catch (e) { gateNode.gain.value = target; }
        return true;
      },
      setMicMuted(muted) {
        for (const track of opts.mic.getAudioTracks()) track.enabled = !muted;
      },
      /**
       * Mutes the talker's audio on the page (a barge-in) or plays it again.
       * The levels still read the reply's stream, so the page sees when the
       * talker goes quiet. A gated page keeps its own gate.
       */
      setOutputMuted(muted) {
        if (ended || opts.gated) return;
        player.muted = Boolean(muted);
      },
      getInputVolume: () => levelOf(inputAnalyser, buffer),
      getOutputVolume: () => levelOf(outputAnalyser, buffer),
    };
  }

  return { startSession, SPEECH_LEVEL, SPEAKING_HOLD_MS, DATA_CHANNEL_LABEL };
}));
