import { PcmResampler } from "./pcmResampler";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

// Speech from just before Stop is still in the device and OS input buffers. "stop-after-speech"
// keeps capturing until this much quiet has been heard, so a pause before Stop costs nothing.
const TAIL_QUIET_SECONDS = 0.15;
const TAIL_LIMIT_SECONDS = 0.4;
// About -40 dBFS: above a processed microphone's noise floor, below quiet speech.
const QUIET_MEAN_SQUARE = 0.01 * 0.01;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly resampler = new PcmResampler(sampleRate);
  // 100 ms at 16 kHz: a shorter chunk reaches the recognizer sooner.
  private chunk = new Float32Array(1_600);
  private monoScratch = new Float32Array(128);
  private length = 0;
  private recording = false;
  private flushed = false;
  private quietSamples = Number.POSITIVE_INFINITY;
  private tailSamples: number | undefined;
  private levelSamples = 0;
  private levelEnergy = 0;
  private level = 0;
  private readonly meterOnly: boolean;
  private readonly levelInterval = sampleRate / 20;
  private readonly emitChunk = (pcm: Float32Array, count: number) => {
    this.append(pcm, count);
  };

  constructor(options?: { readonly processorOptions?: { readonly meterOnly?: boolean } }) {
    super();
    this.meterOnly = options?.processorOptions?.meterOnly === true;
    this.port.onmessage = ({ data }) => {
      if (data === "start") this.recording = true;
      if (data !== "stop" && data !== "stop-after-speech") return;
      if (
        data === "stop-after-speech" &&
        this.recording &&
        !this.meterOnly &&
        this.quietSamples < TAIL_QUIET_SECONDS * sampleRate
      )
        this.tailSamples = TAIL_LIMIT_SECONDS * sampleRate;
      else this.stop();
    };
  }

  private stop() {
    this.recording = false;
    this.tailSamples = undefined;
    if (!this.meterOnly && !this.flushed) {
      const tail = this.resampler.flush();
      if (tail.length > 0) this.append(tail, tail.length);
    }
    this.flushed = true;
    if (this.length) this.publish();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    this.port.postMessage("stopped");
  }

  private publish() {
    const pcm = this.chunk.slice(0, this.length);
    this.port.postMessage(pcm, [pcm.buffer]);
    this.length = 0;
  }

  private append(pcm: Float32Array, count: number) {
    let offset = 0;
    while (offset < count) {
      const space = this.chunk.length - this.length;
      const take = Math.min(space, count - offset);
      this.chunk.set(pcm.subarray(offset, offset + take), this.length);
      this.length += take;
      offset += take;
      if (this.length === this.chunk.length) this.publish();
    }
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.recording) return true;
    const channels = inputs[0];
    const firstChannel = channels?.[0];
    if (!firstChannel) {
      if (this.tailSamples !== undefined) this.stop();
      return true;
    }
    const frames = firstChannel.length;
    let mono: Float32Array;
    if (channels.length === 1) {
      mono = firstChannel;
    } else {
      if (this.monoScratch.length < frames) this.monoScratch = new Float32Array(frames);
      mono = this.monoScratch.subarray(0, frames);
      mono.fill(0);
      const scale = 1 / channels.length;
      for (let ch = 0; ch < channels.length; ch++) {
        const channel = channels[ch]!;
        for (let i = 0; i < frames; i++) mono[i]! += channel[i]! * scale;
      }
    }
    let energy = 0;
    // Metering must not wait for the transcription chunks.
    for (let i = 0; i < frames; i++) {
      const sample = mono[i]!;
      energy += sample * sample;
      this.levelEnergy += sample * sample;
      this.levelSamples++;
      if (this.levelSamples >= this.levelInterval) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4);
        // Soften brief peaks without delaying meter updates or transcription.
        const timeConstant = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / timeConstant);
        this.level = target + (this.level - target) * decay;
        this.port.postMessage(this.level, []);
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }
    if (!this.meterOnly) this.resampler.pushInto(mono, this.emitChunk);
    this.quietSamples = energy < QUIET_MEAN_SQUARE * frames ? this.quietSamples + frames : 0;
    if (this.tailSamples !== undefined) {
      this.tailSamples -= frames;
      if (this.tailSamples <= 0 || this.quietSamples >= TAIL_QUIET_SECONDS * sampleRate)
        this.stop();
    }
    return true;
  }
}

registerProcessor("t3-pcm-capture", PcmCaptureProcessor);
