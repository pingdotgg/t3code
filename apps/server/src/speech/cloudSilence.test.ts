import { describe, expect, it } from "vite-plus/test";
import { trimCloudSpeechSilence } from "./cloudSilence.ts";

const RATE = 16_000;

function tone(seconds: number, amplitude = 0.25, freqHz = 440): Float32Array {
  const count = Math.round(seconds * RATE);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / RATE);
  }
  return out;
}

function silence(seconds: number, noiseAmp = 0): Float32Array {
  const count = Math.round(seconds * RATE);
  const out = new Float32Array(count);
  if (noiseAmp > 0) {
    for (let i = 0; i < count; i++) {
      out[i] = noiseAmp * Math.sin((2 * Math.PI * 60 * i) / RATE);
    }
  }
  return out;
}

function concat(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("trimCloudSpeechSilence", () => {
  it("leaves clips shorter than 1 second untouched", () => {
    const tiny = new Float32Array([0, 0.5]);
    expect(trimCloudSpeechSilence(tiny)).toBe(tiny);

    const shortSilence = silence(0.5);
    expect(trimCloudSpeechSilence(shortSilence)).toBe(shortSilence);
  });

  it("returns empty audio for pure silence of at least 1 second", () => {
    const empty = trimCloudSpeechSilence(silence(2));
    expect(empty.length).toBe(0);
  });

  it("trims leading, mid-recording, and trailing silence while preserving speech and padding", () => {
    // 2s silence + 1s speech + 3s pause + 1s speech + 2s silence = 9s raw
    const raw = concat(silence(2), tone(1), silence(3), tone(1), silence(2));
    const trimmed = trimCloudSpeechSilence(raw);

    // Expect ~2s of speech + ~0.92s of padding (~2.9s total), well under 4s and at least 2s.
    expect(trimmed.length).toBeGreaterThan(2.5 * RATE);
    expect(trimmed.length).toBeLessThan(3.5 * RATE);
    expect(trimmed.every((sample) => Number.isFinite(sample) && Math.abs(sample) <= 1)).toBe(true);
  });

  it("bridges short natural pauses between words without cutting them", () => {
    // 0.8s speech + 0.3s gap + 0.8s speech = 1.9s continuous speech
    const raw = concat(tone(0.8), silence(0.3), tone(0.8));
    const trimmed = trimCloudSpeechSilence(raw);
    expect(trimmed).toBe(raw);
  });

  it("adapts to steady low-level room hum and still trims long pauses", () => {
    // 0.01 amplitude 60Hz hum (~-40 dBFS) with 0.25 amplitude speech
    const raw = concat(
      silence(2, 0.01),
      tone(0.8, 0.25),
      silence(2.5, 0.01),
      tone(0.8, 0.25),
      silence(2, 0.01),
    );
    const trimmed = trimCloudSpeechSilence(raw);
    expect(trimmed.length).toBeGreaterThan(2.0 * RATE);
    expect(trimmed.length).toBeLessThan(3.2 * RATE);
  });

  it("preserves brief speech inside a long mostly-silent recording", () => {
    // 4.8s silence + 0.4s speech + 4.8s silence = 10s raw (speech is only 4% of frames)
    const raw = concat(silence(4.8), tone(0.4, 0.2), silence(4.8));
    const trimmed = trimCloudSpeechSilence(raw);
    expect(trimmed.length).toBeGreaterThan(0.6 * RATE);
    expect(trimmed.length).toBeLessThan(1.4 * RATE);
  });

  it("preserves continuous speech with no silence without copying", () => {
    const continuous = tone(3, 0.2);
    expect(trimCloudSpeechSilence(continuous)).toBe(continuous);
  });
});
