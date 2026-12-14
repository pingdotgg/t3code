const TARGET_RATE = 16_000;
const FIR_TAPS = 63;
// Power-of-2 ring buffer lets the 63-tap inner loop mask with `& 63` instead of integer `%`.
const HISTORY_SIZE = 64;
const HISTORY_MASK = HISTORY_SIZE - 1;

// Browsers can deliver microphone samples slightly past ±1; the server rejects those.
const clamp = (sample: number) => (sample < -1 ? -1 : sample > 1 ? 1 : sample);

/**
 * Low-pass before downsampling, preserving filter and sample phase across capture blocks. Slower
 * rates, such as a Bluetooth headset on its 8 kHz call profile, are interpolated up instead.
 */
export class PcmResampler {
  private readonly coefficients: Float64Array;
  private readonly history: Float32Array;
  private scratch = new Float32Array(256);
  private position = 0;
  private phase = 0;
  private previous = 0;
  private readonly ratio: number;
  private readonly passthrough: boolean;

  constructor(sampleRate: number) {
    if (!(sampleRate > 0)) throw new Error("Invalid microphone sample rate.");
    this.ratio = sampleRate / TARGET_RATE;
    this.passthrough = sampleRate === TARGET_RATE;
    // The first interpolated sample lands on the first input sample.
    if (this.ratio < 1) this.phase = 1;
    const tapCount = sampleRate <= TARGET_RATE ? 1 : FIR_TAPS;
    this.coefficients = new Float64Array(tapCount);
    this.history = new Float32Array(tapCount === 1 ? 1 : HISTORY_SIZE);
    const middle = (tapCount - 1) / 2;
    const cutoff = 7_200 / sampleRate;
    let sum = 0;
    for (let i = 0; i < tapCount; i++) {
      const x = i - middle;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(Math.PI * 2 * cutoff * x) / (Math.PI * x);
      const window = middle === 0 ? 1 : 0.54 - 0.46 * Math.cos((Math.PI * i) / middle);
      this.coefficients[i] = sinc * window;
      sum += this.coefficients[i]!;
    }
    for (let i = 0; i < tapCount; i++) this.coefficients[i]! /= sum;
  }

  /**
   * Resamples `samples` into an internal reusable scratch buffer and invokes `emit` with the
   * filled view, avoiding per-quantum heap allocations on the real-time AudioWorklet thread.
   */
  pushInto(samples: Float32Array, emit: (output: Float32Array, count: number) => void): void {
    const sampleCount = samples.length;
    if (sampleCount === 0) return;
    const maxOutput = this.ratio < 1 ? Math.ceil(sampleCount / this.ratio) + 2 : sampleCount;
    if (this.scratch.length < maxOutput) this.scratch = new Float32Array(maxOutput);
    const out = this.scratch;
    let written = 0;

    if (this.passthrough) {
      for (let i = 0; i < sampleCount; i++) out[written++] = clamp(samples[i]!);
      emit(out, written);
      return;
    }

    if (this.ratio < 1) {
      for (let i = 0; i < sampleCount; i++) {
        const sample = samples[i]!;
        const delta = sample - this.previous;
        for (; this.phase <= 1; this.phase += this.ratio)
          out[written++] = clamp(this.previous + delta * this.phase);
        this.phase -= 1;
        this.previous = sample;
      }
      if (written > 0) emit(out, written);
      return;
    }

    const coeffs = this.coefficients;
    const tapCount = coeffs.length;
    const history = this.history;
    for (let i = 0; i < sampleCount; i++) {
      history[this.position] = samples[i]!;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        let value = 0;
        for (let tap = 0; tap < tapCount; tap++) {
          value += history[(this.position - tap) & HISTORY_MASK]! * coeffs[tap]!;
        }
        out[written++] = clamp(value);
      }
      this.position = (this.position + 1) & HISTORY_MASK;
    }
    if (written > 0) emit(out, written);
  }

  push(samples: Float32Array): Float32Array {
    let result: Float32Array = new Float32Array(0);
    this.pushInto(samples, (out, count) => {
      result = out.slice(0, count);
    });
    return result;
  }

  flush(): Float32Array {
    return this.coefficients.length === 1
      ? new Float32Array(0)
      : this.push(new Float32Array(this.coefficients.length - 1));
  }
}
