// Records one input device (two channels) on the audio thread while armed. Blocks are gathered and
// posted to the page in chunks; 'stop' flushes the rest and answers { done: true }.
class MixmageTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.blocks = [];
    this.frames = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'start') { this.blocks = []; this.frames = 0; this.on = true; this.told = false; }
      else if (e.data === 'stop') { this.flush(); this.on = false; this.port.postMessage({ done: true }); }
    };
  }

  flush() {
    if (!this.frames) return;
    const chans = [0, 1].map((c) => {
      const a = new Float32Array(this.frames);
      let o = 0;
      for (const b of this.blocks) { a.set(b[c] || b[0], o); o += b[0].length; }
      return a;
    });
    this.port.postMessage({ chunk: chans }, chans.map((a) => a.buffer));
    this.blocks = [];
    this.frames = 0;
  }

  process(inputs) {
    const inp = inputs[0];
    if (this.on) {
      // The audio clock frame of the take's first sample, so takes line up with the click.
      if (!this.told) { this.told = true; this.port.postMessage({ started: currentFrame }); }
      // An input with nothing arriving yet still counts as silence, so devices recorded together stay aligned.
      const block = inp && inp.length ? inp.map((c) => c.slice()) : [new Float32Array(128)];
      this.blocks.push(block);
      this.frames += block[0].length;
      if (this.frames >= 16384) this.flush();
    }
    return true;
  }
}
registerProcessor('mixmage-tap', MixmageTap);

// Sends the mix, interleaved stereo, in blocks (256 frames by default) straight from the audio thread
// while on ({ on }); the main process writes them to a pipe. Used for the XCaster link, and in 128-frame
// blocks for playing Mixmage through the ASIO driver.
class MixmageSend extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.on = false;
    this.block = (options && options.processorOptions && options.processorOptions.block) || 256;
    this.buf = new Float32Array(this.block * 2);
    this.n = 0;
    this.out = null; // a direct port to the main process, once given one
    this.port.onmessage = (e) => {
      if (e.data.port) { this.out = e.data.port; return; }
      this.on = !!e.data.on;
      this.n = 0;
    };
  }

  process(inputs) {
    if (!this.on) return true;
    const inp = inputs[0] || [];
    const L = inp[0];
    const R = inp[1] || L;
    const len = L ? L.length : 128;
    for (let i = 0; i < len; i++) {
      this.buf[this.n * 2] = L ? L[i] : 0;
      this.buf[this.n * 2 + 1] = R ? R[i] : 0;
      if (++this.n === this.block) {
        // To the main process the block is copied: a transferred buffer arrives there as null.
        if (this.out) this.out.postMessage({ b: this.buf.buffer, r: sampleRate });
        else {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(this.block * 2);
        }
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('mixmage-send', MixmageSend);
