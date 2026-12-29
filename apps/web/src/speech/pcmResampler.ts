const TARGET_RATE = 16_000;
const FIR_TAPS = 63;
// Power-of-2 ring buffer lets the FIR inner loop mask with `& 63` instead of integer `%`.
const HISTORY_SIZE = 64;
const HISTORY_MASK = HISTORY_SIZE - 1;
const PHASES = 64;

// One 16-bit step. The browser's noise suppression fades for seconds after a microphone goes
// silent, so its output is not exactly zero.
const SOUND_THRESHOLD = 1 / 32_768;
export const isSound = (sample: number) => Math.abs(sample) >= SOUND_THRESHOLD;

// Browsers can deliver microphone samples slightly past ±1; the server rejects those.
const clamp = (sample: number) => (sample < -1 ? -1 : sample > 1 ? 1 : sample);

/**
 * Low-pass before downsampling, preserving filter and sample phase across capture blocks. Slower
 * rates, such as a Bluetooth headset on its 8 kHz call profile, are interpolated up instead.
 */
export class PcmResampler {
  private readonly phases: Float32Array;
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
    const downsampling = sampleRate > TARGET_RATE;
    this.history = new Float32Array(downsampling ? HISTORY_SIZE : 1);
    // Windowed-sinc low-pass sampled at PHASES fractional delays, so each output is filtered at
    // its exact position between input samples. Every row spans all 64 history slots: shifting
    // the 63-tap kernel by a fraction of a sample moves its support one slot later.
    this.phases = new Float32Array(downsampling ? (PHASES + 1) * HISTORY_SIZE : 0);
    if (!downsampling) return;
    const middle = (FIR_TAPS - 1) / 2;
    const cutoff = 7_200 / sampleRate;
    for (let phase = 0; phase <= PHASES; phase++) {
      const row = phase * HISTORY_SIZE;
      let sum = 0;
      for (let tap = 0; tap < HISTORY_SIZE; tap++) {
        const x = tap - middle - phase / PHASES;
        if (Math.abs(x) > middle) continue;
        const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        const window = 0.54 + 0.46 * Math.cos((Math.PI * x) / middle);
        this.phases[row + tap] = sinc * window;
        sum += sinc * window;
      }
      for (let tap = 0; tap < HISTORY_SIZE; tap++) this.phases[row + tap]! /= sum;
    }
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

    const phases = this.phases;
    const history = this.history;
    for (let i = 0; i < sampleCount; i++) {
      history[this.position] = samples[i]!;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        // The output instant lies `this.phase` input samples before the newest one.
        const offset = this.phase * PHASES;
        const lower = Math.floor(offset);
        const blend = offset - lower;
        const row = lower * HISTORY_SIZE;
        let value = 0;
        for (let tap = 0; tap < HISTORY_SIZE; tap++) {
          const low = phases[row + tap]!;
          const coefficient = low + (phases[row + HISTORY_SIZE + tap]! - low) * blend;
          value += history[(this.position - tap) & HISTORY_MASK]! * coefficient;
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
    return this.phases.length === 0
      ? new Float32Array(0)
      : this.push(new Float32Array(HISTORY_SIZE - 1));
  }
}
