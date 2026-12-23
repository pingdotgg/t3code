import { expect, it } from "vite-plus/test";
import { createSpeechAudio } from "./audio.ts";

const frame = 512;
const make = (overrides = {}) =>
  createSpeechAudio({
    frameSamples: frame,
    filterSilence: true,
    nativeStreaming: false,
    longForm: false,
    maxAudioMs: 0,
    ...overrides,
  });
const frames = (count: number) =>
  Float32Array.from({ length: count * frame }, (_, i) => (Math.floor(i / frame) + 1) / 1000);
const seconds = (n: number) => Math.floor((n * 16000) / frame);

it("retains pre-roll, onset and offline/streaming tails without duplicating edges", () => {
  for (const nativeStreaming of [false, true]) {
    const audio = make({ nativeStreaming });
    const pcm = frames(100);
    const chunks: Float32Array[] = [];
    for (let i = 0; i < 100; i++) {
      audio.append(pcm.subarray(i * frame, (i + 1) * frame));
      audio.score(i, [i >= 20 && i < 24 ? 0.9 : 0]);
      chunks.push(...audio.take());
    }
    chunks.push(...audio.take(true));
    const retained = chunks.flatMap((chunk) => [...chunk]);
    expect(retained).toEqual([
      ...pcm.subarray(6 * frame, (24 + (nativeStreaming ? 52 : 15)) * frame),
    ]);
  }
});

it("keeps a last word that quiet recorded after the stop would filter out", () => {
  for (const nativeStreaming of [false, true]) {
    for (const quiet of [0, 5, 13]) {
      const audio = make({ nativeStreaming });
      const total = 80 + quiet;
      // The last frame is partial, so the flush scores it zero-padded.
      const pcm = frames(total + 1).subarray(0, total * frame + 100);
      // A word after a pause: a quiet beginning, then one frame loud enough to count as voiced.
      const score = (i: number) => (i < 10 || i === 79 ? 0.9 : i >= 72 && i < 79 ? 0.2 : 0);
      const chunks: Float32Array[] = [];
      let scored = 0;
      for (let at = 0; at < pcm.length; at += 1600) {
        audio.append(pcm.subarray(at, at + 1600));
        const complete = Math.floor(audio.samples() / frame);
        audio.score(
          scored,
          Array.from({ length: complete - scored }, (_, i) => score(scored + i)),
        );
        scored = complete;
        chunks.push(...audio.take());
      }
      audio.score(scored, [0]);
      chunks.push(...audio.take(true));
      const retained = chunks.flatMap((chunk) => [...chunk]);
      expect(retained).toEqual([
        ...pcm.subarray(0, (10 + (nativeStreaming ? 52 : 15)) * frame),
        ...pcm.subarray(64 * frame),
      ]);
    }
  }
});

it("plans at pauses while recording and preserves ordered audio and final tails", () => {
  const audio = make({ filterSilence: false });
  const pcm = frames(seconds(100));
  const chunks: Float32Array[] = [];
  for (let start = 0; start < pcm.length; start += frame * 7) {
    const piece = pcm.subarray(start, start + frame * 7);
    audio.append(piece);
    audio.score(
      start / frame,
      Array.from({ length: piece.length / frame }, (_, i) => {
        const t = ((start / frame + i) * frame) / 16000;
        return (t >= 28 && t < 29) || (t >= 55 && t < 56) ? 0 : 1;
      }),
    );
    chunks.push(...audio.take());
  }
  expect(chunks.length).toBeGreaterThan(0);
  expect(chunks[0]!.length / 16000).toBeCloseTo(28.5, 1);
  chunks.push(...audio.take(true));
  expect(Float32Array.from(chunks.flatMap((chunk) => [...chunk]))).toEqual(pcm);
  expect(chunks.every((chunk) => chunk.length <= 40 * 16000)).toBe(true);
  expect(chunks.at(-1)!.length).toBeGreaterThanOrEqual(5 * 16000);
});
