/*
 * AudioWorklet processor that forwards raw mono Float32 mic frames to the main
 * thread for 16 kHz PCM16LE downsampling and speaker diarization.
 */
class TalkPcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      this.port.postMessage(new Float32Array(channel));
    }
    return true;
  }
}

registerProcessor('talk-pcm-processor', TalkPcmProcessor);
