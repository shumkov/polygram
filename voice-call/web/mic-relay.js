/*
 * Browser microphone relay for ElevenLabs voice calls.
 *
 * Taps the LiveKit microphone track owned by the ElevenLabs SDK (never calling
 * getUserMedia a second time, and never stopping the SDK's track), downsamples
 * to 16 kHz mono PCM16LE in 500 ms chunks (~21.5 KB JSON, inside Caddy's 64 KB
 * cap), latches talkerSpeaking across the whole chunk, skips pure silence after
 * a short trailing tail so server VAD closes utterances cleanly, and degrades
 * to an inactive no-op if the SDK track or Web Audio API is unavailable.
 */
(function () {
  'use strict';

  const TARGET_RATE = 16000;
  const CHUNK_SAMPLES = 8000; // 500 ms at 16 kHz = 16,000 PCM16LE bytes
  const SILENCE_RMS = 0.005;
  const SILENCE_TAIL_CHUNKS = 2; // 1000 ms >= 700 ms trailing silence tail

  function encodePcmBase64(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 4096) {
      const end = Math.min(bytes.length, i + 4096);
      let part = '';
      for (let j = i; j < end; j += 1) part += String.fromCharCode(bytes[j]);
      bin += part;
    }
    return btoa(bin);
  }

  function participantOf(conversation) {
    return (conversation && conversation.connection && conversation.connection.room
      && conversation.connection.room.localParticipant) || null;
  }

  function micTrackOf(participant) {
    if (!participant || typeof participant.getTrackPublication !== 'function') return null;
    try {
      const pub = participant.getTrackPublication('microphone');
      const track = pub && pub.track && pub.track.mediaStreamTrack;
      return track && track.readyState !== 'ended' ? track : null;
    } catch (e) {
      return null;
    }
  }

  function start(opts) {
    const noop = { active: false, setMuted() {}, resume() {}, stop() {} };
    if (!opts || !opts.conversation || !opts.callId || typeof opts.sendChunk !== 'function') return noop;
    const root = opts.env || window;
    const AudioCtx = root.AudioContext || root.webkitAudioContext;
    const MediaStreamCtor = root.MediaStream;
    const participant = participantOf(opts.conversation);
    const initialTrack = micTrackOf(participant);
    if (!AudioCtx || !MediaStreamCtor || (!initialTrack && !participant)) return noop;

    let ctx;
    try {
      ctx = new AudioCtx();
    } catch (e) {
      return noop;
    }
    if (ctx.state && ctx.state !== 'running' && typeof ctx.resume === 'function') {
      try { Promise.resolve(ctx.resume()).catch(() => {}); } catch (e) { /* resumed on user tap */ }
    }

    const isTalkerSpeaking = typeof opts.isTalkerSpeaking === 'function' ? opts.isTalkerSpeaking : () => false;
    const sendChunk = opts.sendChunk;
    const callId = opts.callId;
    const sampleRate = ctx.sampleRate || 48000;
    const ratio = sampleRate / TARGET_RATE;

    let stopped = false;
    let muted = false;
    let currentTrack = null;
    let sourceNode = null;
    let captureNode = null;
    let sinkNode = null;
    let workletPromise = null;

    const outBuf = new Int16Array(CHUNK_SAMPLES);
    let outLen = 0;
    let chunkSpeaking = false;
    let chunkEnergy = 0;
    let tailLeft = 0;
    let phase = 0;

    function resetBuffer() {
      outLen = 0;
      chunkSpeaking = false;
      chunkEnergy = 0;
      tailLeft = 0;
      phase = 0;
    }

    function flushChunk() {
      const rms = Math.sqrt(chunkEnergy / CHUNK_SAMPLES);
      const speaking = chunkSpeaking;
      const voiced = rms >= SILENCE_RMS;
      let shouldSend = false;
      if (voiced) {
        tailLeft = SILENCE_TAIL_CHUNKS;
        shouldSend = true;
      } else if (tailLeft > 0) {
        tailLeft -= 1;
        shouldSend = true;
      }
      let pcmB64 = null;
      if (shouldSend) pcmB64 = encodePcmBase64(outBuf);
      outLen = 0;
      chunkSpeaking = false;
      chunkEnergy = 0;
      if (pcmB64 && !stopped) {
        try {
          Promise.resolve(sendChunk({
            callId,
            rate: TARGET_RATE,
            pcm: pcmB64,
            talkerSpeaking: speaking,
          })).catch(() => {});
        } catch (e) { /* best-effort relay */ }
      }
    }

    function ingest(samples) {
      if (stopped || muted || !samples || !samples.length) return;
      const speakingNow = Boolean(isTalkerSpeaking());
      if (speakingNow) chunkSpeaking = true;
      const len = samples.length;
      while (phase < len) {
        const idx = Math.floor(phase);
        const frac = phase - idx;
        const s0 = samples[idx];
        const s1 = idx + 1 < len ? samples[idx + 1] : s0;
        let v = s0 + (s1 - s0) * frac;
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        chunkEnergy += v * v;
        outBuf[outLen] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
        outLen += 1;
        if (outLen >= CHUNK_SAMPLES) {
          flushChunk();
          if (speakingNow) chunkSpeaking = true;
        }
        phase += ratio;
      }
      phase -= len;
    }

    function disconnectAudio() {
      if (sourceNode) { try { sourceNode.disconnect(); } catch (e) {} sourceNode = null; }
      if (captureNode) {
        try {
          if (captureNode.port) captureNode.port.onmessage = null;
          captureNode.onaudioprocess = null;
          captureNode.disconnect();
        } catch (e) {}
        captureNode = null;
      }
      if (sinkNode) { try { sinkNode.disconnect(); } catch (e) {} sinkNode = null; }
    }

    function detachTrack() {
      if (currentTrack && typeof currentTrack.removeEventListener === 'function') {
        try { currentTrack.removeEventListener('ended', onTrackChange); } catch (e) {}
      }
      currentTrack = null;
      disconnectAudio();
    }

    function attachScriptProcessor(src) {
      if (typeof ctx.createScriptProcessor !== 'function') return false;
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => {
        const ch = ev && ev.inputBuffer && typeof ev.inputBuffer.getChannelData === 'function'
          ? ev.inputBuffer.getChannelData(0) : null;
        if (ch) ingest(ch);
      };
      src.connect(proc);
      if (typeof ctx.createGain === 'function') {
        const gain = ctx.createGain();
        gain.gain.value = 0;
        proc.connect(gain);
        gain.connect(ctx.destination);
        sinkNode = gain;
      } else if (ctx.destination) {
        proc.connect(ctx.destination);
      }
      captureNode = proc;
      return true;
    }

    function attachTrack(track) {
      if (stopped) return false;
      const next = track || micTrackOf(participant);
      if (!next) return false;
      if (next === currentTrack && captureNode) return true;
      detachTrack();
      let src;
      try {
        src = ctx.createMediaStreamSource(new MediaStreamCtor([next]));
      } catch (e) {
        return false;
      }
      currentTrack = next;
      sourceNode = src;
      if (typeof next.addEventListener === 'function') {
        try { next.addEventListener('ended', onTrackChange); } catch (e) {}
      }
      const WorkletNode = root.AudioWorkletNode;
      const baseUri = typeof document !== 'undefined' && document.baseURI ? document.baseURI : null;
      if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && WorkletNode && baseUri) {
        if (!workletPromise) {
          workletPromise = Promise.resolve(ctx.audioWorklet.addModule(new URL('pcm-worklet.js', baseUri).href));
        }
        workletPromise
          .then(() => {
            if (stopped || currentTrack !== next || !sourceNode) return;
            const node = new WorkletNode(ctx, 'talk-pcm-processor');
            node.port.onmessage = (ev) => { if (ev && ev.data) ingest(ev.data); };
            sourceNode.connect(node);
            if (typeof ctx.createGain === 'function') {
              const gain = ctx.createGain();
              gain.gain.value = 0;
              node.connect(gain);
              gain.connect(ctx.destination);
              sinkNode = gain;
            }
            captureNode = node;
          })
          .catch(() => {
            if (stopped || currentTrack !== next || !sourceNode) return;
            attachScriptProcessor(sourceNode);
          });
        return true;
      }
      return attachScriptProcessor(src);
    }

    function onTrackChange() {
      if (stopped) return;
      const next = micTrackOf(participant);
      if (next && next !== currentTrack) attachTrack(next);
      else if (!next) detachTrack();
    }

    const attached = attachTrack(initialTrack);
    if (!attached && !participant) {
      try { Promise.resolve(ctx.close()).catch(() => {}); } catch (e) {}
      return noop;
    }

    const participantEvents = ['localTrackPublished', 'localTrackUnmuted'];
    if (participant && typeof participant.on === 'function') {
      for (const ev of participantEvents) {
        try { participant.on(ev, onTrackChange); } catch (e) {}
      }
    }
    const mediaDevices = root.navigator && root.navigator.mediaDevices;
    if (mediaDevices && typeof mediaDevices.addEventListener === 'function') {
      try { mediaDevices.addEventListener('devicechange', onTrackChange); } catch (e) {}
    }

    return {
      get active() { return !stopped && currentTrack != null; },
      setMuted(nextMuted) {
        muted = Boolean(nextMuted);
        resetBuffer();
        if (!muted && !stopped) {
          const next = micTrackOf(participant);
          if (!currentTrack || currentTrack.readyState === 'ended' || (next && next !== currentTrack) || !captureNode) {
            attachTrack(next);
          }
        }
      },
      resume() {
        if (stopped || !ctx) return;
        if (ctx.state && ctx.state !== 'running' && typeof ctx.resume === 'function') {
          try { Promise.resolve(ctx.resume()).catch(() => {}); } catch (e) {}
        }
      },
      stop() {
        if (stopped) return;
        stopped = true;
        resetBuffer();
        if (participant && typeof participant.off === 'function') {
          for (const ev of participantEvents) {
            try { participant.off(ev, onTrackChange); } catch (e) {}
          }
        }
        if (mediaDevices && typeof mediaDevices.removeEventListener === 'function') {
          try { mediaDevices.removeEventListener('devicechange', onTrackChange); } catch (e) {}
        }
        detachTrack();
        try { Promise.resolve(ctx.close()).catch(() => {}); } catch (e) {}
      },
    };
  }

  window.TalkMicRelay = { start, TARGET_RATE, CHUNK_SAMPLES, SILENCE_TAIL_CHUNKS };
}());
