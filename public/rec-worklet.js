// The mic tap for public/rec.js: posts the mic's sound in 2048-sample chunks, each with the AudioContext time of
// its first sample, so a take can be cut out by time afterwards.
class RecTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
    this.t = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) { this.flush(); return true; }
    if (this.n === 0) this.t = currentTime; // eslint-disable-line no-undef
    let i = 0;
    while (i < ch.length) {
      const take = Math.min(ch.length - i, this.buf.length - this.n);
      this.buf.set(ch.subarray(i, i + take), this.n);
      this.n += take;
      i += take;
      if (this.n === this.buf.length) {
        this.flush();
        if (i < ch.length) this.t = currentTime + i / sampleRate; // eslint-disable-line no-undef
      }
    }
    return true;
  }

  flush() {
    if (!this.n) return;
    const d = this.n === this.buf.length ? this.buf : this.buf.slice(0, this.n);
    this.port.postMessage({ t: this.t, d }, [d.buffer]);
    this.buf = new Float32Array(2048);
    this.n = 0;
  }
}
registerProcessor('rec-tap', RecTap); // eslint-disable-line no-undef
