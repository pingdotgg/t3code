import { expect, it } from "vite-plus/test";
import { alignedWords, mp3Duration, mp3FrameAt, speechLevels } from "./synthesisTimings.ts";

it("counts MP3 playing time across split chunks and after an ID3 tag", () => {
  // MPEG-1 Layer III at 64 kbps and 44.1 kHz: 208 bytes and 1152 samples per frame.
  const frame = Uint8Array.from({ length: 208 }, (_, index) =>
    index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : 0,
  );
  const tag = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3, 0xff, 0xfb, 0x50);
  const bytes = Uint8Array.from([...tag, ...frame, ...frame, ...frame.subarray(0, 100)]);
  const duration = mp3Duration();
  for (let at = 0; at < bytes.length; at += 7) duration.push(bytes.subarray(at, at + 7));
  expect(duration.seconds).toBeCloseTo((2 * 1152) / 44100, 9);
});

it("skips ID3v2 tags on concatenated pieces across chunk boundaries and when seeking", () => {
  const frameSeconds = 1152 / 44100;
  const frame = (marker: number) =>
    Uint8Array.from({ length: 208 }, (_, index) =>
      index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : index === 3 ? marker : 0,
    );
  const tag1 = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3, 0xff, 0xfb, 0x50);
  // ID3v2.4 tag with footer flag (0x10): 10-byte header + 104-byte body (with a 32 kbps false
  // MPEG sync that fits inside the tag) + 10-byte footer.
  const tag2Body = Uint8Array.from({ length: 104 }, (_, index) =>
    index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x10 : 0,
  );
  const tag2 = Uint8Array.of(
    0x49,
    0x44,
    0x33,
    4,
    0,
    0x10,
    0,
    0,
    0,
    104,
    ...tag2Body,
    0x33,
    0x44,
    0x49,
    4,
    0,
    0x10,
    0,
    0,
    0,
    104,
  );
  const piece1 = Uint8Array.from([...tag1, ...frame(1)]);
  const piece2 = Uint8Array.from([...tag2, ...frame(2)]);
  const combined = Uint8Array.from([...piece1, ...piece2]);
  const perPiece = [piece1, piece2].reduce((sum, piece) => {
    const duration = mp3Duration();
    duration.push(piece);
    return sum + duration.seconds;
  }, 0);

  for (const step of [combined.length, 7, 1]) {
    const duration = mp3Duration();
    for (let at = 0; at < combined.length; at += step)
      duration.push(combined.subarray(at, at + step));
    expect(duration.seconds).toBeCloseTo(perPiece, 9);
  }
  expect(perPiece).toBeCloseTo(2 * frameSeconds, 9);
  expect(mp3FrameAt(combined, frameSeconds)).toEqual({
    offset: piece1.length + tag2.length,
    seconds: frameSeconds,
  });

  // Trailing incomplete ID3 header at EOF does not loop or alter decoded duration.
  const trailing = mp3Duration();
  trailing.push(Uint8Array.from([...combined, 0x49, 0x44, 0x33, 4]));
  expect(trailing.seconds).toBeCloseTo(perPiece, 9);
});

it("does not skip frames past an invalid ID3v2 header", () => {
  const frameSeconds = 1152 / 44100;
  const frame = Uint8Array.from({ length: 208 }, (_, index) =>
    index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : 0,
  );
  for (const header of [
    Uint8Array.of(0x49, 0x44, 0x33, 0xff, 0, 0, 0, 0, 0, 100),
    Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0x80, 0x80, 0x80, 0x80),
    Uint8Array.of(0x49, 0x44, 0x33, 3, 0, 0x10, 0, 0, 0, 0),
  ]) {
    const bytes = Uint8Array.from([...header, ...frame]);
    const duration = mp3Duration();
    duration.push(bytes);
    expect(duration.seconds).toBeCloseTo(frameSeconds, 9);
    expect(mp3FrameAt(bytes, 0)).toEqual({ offset: header.length, seconds: 0 });
  }
  const withId3Payload = frame.slice();
  withId3Payload.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 100], 190);
  const twoFrames = Uint8Array.from([...withId3Payload, ...frame]);
  const duration = mp3Duration();
  duration.push(twoFrames);
  expect(duration.seconds).toBeCloseTo(2 * frameSeconds, 9);
  expect(mp3FrameAt(twoFrames, frameSeconds)).toEqual({ offset: 208, seconds: frameSeconds });
});

it("builds words from character alignment that spans chunks", () => {
  const text = "Hi 🙂 there, you";
  const characters = Array.from(text);
  const times = characters.map((character, index) =>
    character === "🙂" ? [index / 10, index / 10] : [index / 10, (index + 1) / 10],
  );
  const words = alignedWords(text);
  const alignment = (from: number, to: number) => ({
    characters: characters.slice(from, to),
    character_start_times_seconds: times.slice(from, to).map(([start]) => start!),
    character_end_times_seconds: times.slice(from, to).map(([, end]) => end!),
  });
  const spoken = [...words.push(alignment(0, 6)), ...words.push(alignment(6, 99)), ...words.end()];
  expect(spoken.map((word) => [text.slice(word.start, word.end), word.startSeconds])).toEqual([
    ["Hi", 0],
    ["there,", 0.5],
    ["you", 1.2],
  ]);
  const mismatch = alignedWords("Hi there");
  expect([...mismatch.push(alignment(0, 6)), ...mismatch.end()]).toEqual([
    { start: 0, end: 2, startSeconds: 0, endSeconds: 0.2 },
  ]);
});

it("keeps attached silent emoji in the text span but outside the spoken time span", () => {
  const text = "🙂Hi🙂";
  const words = alignedWords(text);
  words.push({
    characters: Array.from(text),
    character_start_times_seconds: [0, 0.2, 0.3, 0],
    character_end_times_seconds: [0, 0.3, 0.4, 0],
  });
  expect(words.end()).toEqual([{ start: 0, end: text.length, startSeconds: 0.2, endSeconds: 0.4 }]);
});

it("measures loudness in windows centered on the audio's clock, silence as 0 and loud as 1", () => {
  const rate = 20_000;
  // Windows of silence, a square wave at a sixteenth of full scale (halfway up), and full scale.
  const amplitudes = [0, 0x8000 / 16, 0x7fff];
  const pcm = Int16Array.from({ length: 3_000 }, (_, index) => {
    const amplitude = amplitudes[Math.floor(index / 1_000)]!;
    return index % 2 ? amplitude : -amplitude;
  });
  expect(speechLevels(pcm, rate, 2)).toEqual([
    { seconds: 2.025, level: 0 },
    { seconds: 2.075, level: 0.5 },
    { seconds: 2.125, level: 1 },
  ]);
});
