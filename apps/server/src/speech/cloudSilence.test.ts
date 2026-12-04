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
  it("returns empty audio for a silent recording", () => {
    expect(trimCloudSpeechSilence(silence(2)).length).toBe(0);
  });

  it("drops long pauses and keeps padded speech", () => {
    const raw = concat(silence(2), tone(1), silence(3), tone(1), silence(2));
    const trimmed = trimCloudSpeechSilence(raw);
    expect(trimmed.length).toBeGreaterThan(2.5 * RATE);
    expect(trimmed.length).toBeLessThan(3.5 * RATE);
  });

  it("keeps short pauses between words", () => {
    const raw = concat(tone(0.8), silence(0.3), tone(0.8));
    expect(trimCloudSpeechSilence(raw)).toBe(raw);
  });

  it("treats steady room hum as silence", () => {
    const raw = concat(
      silence(2, 0.01),
      tone(0.8),
      silence(2.5, 0.01),
      tone(0.8),
      silence(2, 0.01),
    );
    const trimmed = trimCloudSpeechSilence(raw);
    expect(trimmed.length).toBeGreaterThan(2.0 * RATE);
    expect(trimmed.length).toBeLessThan(3.2 * RATE);
  });

  it("keeps brief speech in a mostly silent recording", () => {
    const trimmed = trimCloudSpeechSilence(concat(silence(4.8), tone(0.4, 0.2), silence(4.8)));
    expect(trimmed.length).toBeGreaterThan(0.6 * RATE);
    expect(trimmed.length).toBeLessThan(1.4 * RATE);
  });

  it("keeps quiet speech when a loud click is in the same recording", () => {
    const raw = concat(silence(3), tone(0.04, 0.9), silence(3), tone(1.5, 0.01), silence(3));
    const trimmed = trimCloudSpeechSilence(raw);
    expect(trimmed.length).toBeGreaterThan(1.9 * RATE);
  });
});
