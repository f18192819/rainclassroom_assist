// The node has one mono input and no output, so the microphone is never played back.
class MicrophonePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(sampleRate * 5);
    this.used = 0;
    this.stopped = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'stop' && !this.stopped) {
        this.stopped = true;
        this.sendChunk(true);
      }
    };
  }

  sendChunk(final) {
    const pcm = this.samples.subarray(0, this.used);
    this.port.postMessage({ pcm, final }, [pcm.buffer]);
    if (!final) this.samples = new Int16Array(sampleRate * 5);
    this.used = 0;
  }

  process(inputs) {
    if (this.stopped) return false;
    const channel = inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        const value = Math.max(-1, Math.min(1, channel[i]));
        this.samples[this.used++] = Math.round(value * (value < 0 ? 32768 : 32767));
        if (this.used === this.samples.length) this.sendChunk(false);
      }
    }
    return true;
  }
}

registerProcessor('microphone-pcm', MicrophonePcmProcessor);
