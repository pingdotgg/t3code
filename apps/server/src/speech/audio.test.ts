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

it("bounds retained blocks and frames after maxReplaySamples while preserving streaming output", () => {
  const bounded = make({ nativeStreaming: true, maxReplaySamples: 100 * frame });
  const reference = make({ nativeStreaming: true, maxReplaySamples: Number.MAX_SAFE_INTEGER });
  const totalFrames = 1200;
  const boundedOut: number[] = [];
  const referenceOut: number[] = [];

  for (let i = 0; i < totalFrames; i++) {
    const chunk = new Float32Array(frame).fill((i + 1) / 10_000);
    const prob = i % 160 >= 20 && i % 160 < 50 ? 0.9 : 0.05;
    bounded.append(chunk);
    reference.append(chunk);
    bounded.score(i, [prob]);
    reference.score(i, [prob]);
    for (const out of bounded.take()) boundedOut.push(...out);
    for (const out of reference.take()) referenceOut.push(...out);
    if (i < 99) expect(bounded.canReplayAll()).toBe(true);
  }
  for (const out of bounded.take(true)) boundedOut.push(...out);
  for (const out of reference.take(true)) referenceOut.push(...out);

  expect(bounded.canReplayAll()).toBe(false);
  expect(bounded.scoredFrames()).toBe(totalFrames);
  expect(bounded.retainedBlockCount()).toBeLessThan(80);
  expect(bounded.retainedFrameCount()).toBeLessThan(300);
  expect(boundedOut).toEqual(referenceOut);
});

it("bounds retained blocks and frames in non-streaming mode without altering pause cuts", () => {
  const maxReplaySamples = seconds(30) * frame;
  const bounded = make({ filterSilence: true, maxReplaySamples });
  const reference = make({ filterSilence: true, maxReplaySamples: Number.MAX_SAFE_INTEGER });
  const totalFrames = seconds(150);
  const boundedChunks: Float32Array[] = [];
  const referenceChunks: Float32Array[] = [];

  for (let i = 0; i < totalFrames; i += 7) {
    const count = Math.min(7, totalFrames - i);
    const chunk = Float32Array.from({ length: count * frame }, (_, idx) => (i + idx + 1) / 100_000);
    const probs = Array.from({ length: count }, (_, k) => {
      const t = ((i + k) * frame) / 16000;
      const inPause =
        (t >= 28 && t < 29) || (t >= 55 && t < 56) || (t >= 86 && t < 87) || (t >= 115 && t < 116);
      return inPause ? 0 : 0.95;
    });
    bounded.append(chunk);
    reference.append(chunk);
    bounded.score(i, probs);
    reference.score(i, probs);
    boundedChunks.push(...bounded.take());
    referenceChunks.push(...reference.take());
  }
  boundedChunks.push(...bounded.take(true));
  referenceChunks.push(...reference.take(true));

  expect(bounded.canReplayAll()).toBe(false);
  expect(bounded.scoredFrames()).toBe(totalFrames);
  expect(bounded.retainedBlockCount()).toBeLessThan(50);
  expect(bounded.retainedFrameCount()).toBeLessThan(300);
  expect(boundedChunks.map((c) => c.length)).toEqual(referenceChunks.map((c) => c.length));
  expect(boundedChunks.flatMap((c) => [...c])).toEqual(referenceChunks.flatMap((c) => [...c]));
});

it("keeps raw frames when silence filtering is disabled mid-stream after pruning", () => {
  const audio = make({ nativeStreaming: true, maxReplaySamples: 40 * frame });
  for (let i = 0; i < 400; i++) {
    audio.append(new Float32Array(frame).fill(i + 1));
    audio.score(i, [0.9]);
    audio.take();
  }
  expect(audio.canReplayAll()).toBe(false);
  audio.disableSilenceFilter();
  const kept: number[] = [];
  for (let i = 400; i < 420; i++) {
    audio.append(new Float32Array(frame).fill(i + 1));
    audio.score(i, [0]);
    for (const chunk of audio.take()) kept.push(...chunk);
  }
  for (const chunk of audio.take(true)) kept.push(...chunk);
  expect(kept.length).toBeGreaterThanOrEqual(20 * frame);
  expect(kept.at(-1)).toBe(420);
});
