import type { SpeechPcm } from "@t3tools/shared/speech";
import { expect, it, vi } from "vite-plus/test";
import { createEnvironmentTranscriber } from "./environmentTranscriber";

it("never uploads a recording whose grant changed while the phone decoded it", async () => {
  let grant = 1;
  const decoding = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<Uint8Array>();
  const upload = vi.fn(async () => "hello");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => grant === 1,
    prepare: async () => "en",
    decode: () => {
      decoding.resolve();
      return decoded.promise;
    },
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const transcription = recording.transcribe("file:///draft.m4a", options);
  await decoding.promise;
  grant++;
  decoded.resolve(new Uint8Array([0, 128, 0, 64]));
  await expect(transcription).rejects.toMatchObject({ code: "cancelled" });
  expect(upload).not.toHaveBeenCalled();
});

it("uploads the decoded 16-bit samples only after the recording is finished", async () => {
  const upload = vi.fn(async (pcm: SpeechPcm) => {
    expect(pcm).toEqual({ s16le: new Uint8Array([0, 128, 0, 64]) });
    return "hello";
  });
  const ready = Promise.withResolvers<string>();
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: () => ready.promise,
    decode: async () => new Uint8Array([255, 0, 128, 0, 64, 255]).subarray(1, 5),
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const starting = recording.start?.("file:///draft.m4a", options);
  expect(upload).not.toHaveBeenCalled();
  ready.resolve("en");
  await starting;
  expect(recording.locale).toBe("en");
  expect(upload).not.toHaveBeenCalled();
  await expect(recording.transcribe("file:///draft.m4a", options)).resolves.toBe("hello");
});

it("preserves every sample and the gap between narrated views when cutting at a pause", async () => {
  const decoded = new Uint8Array(27_000 * 32 + 1).subarray(1).fill(1);
  decoded.fill(0, 11_450 * 32, 11_550 * 32);
  const windows: number[][] = [];
  const words = ["Move this up.", "", "Remove this."];
  const onSegments = vi.fn();
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: async () => "en",
    decode: async () => decoded,
    upload: async (pcm) => {
      if (!("s16le" in pcm)) throw new Error("Expected PCM16");
      windows.push([pcm.s16le.byteOffset - decoded.byteOffset, pcm.s16le.byteLength]);
      return words.shift() ?? "";
    },
  });
  const signal = new AbortController().signal;
  const recording = await transcriber.prepare({ signal, onSegments });
  await expect(recording.transcribe("file:///walk.m4a", { signal })).resolves.toBe(
    "Move this up. Remove this.",
  );
  expect(windows).toEqual([
    [0, 11_500 * 32],
    [11_500 * 32, 12_000 * 32],
    [23_500 * 32, 3_500 * 32],
  ]);
  expect(onSegments).toHaveBeenCalledWith([
    { startMs: 0, endMs: 11_500, text: "Move this up." },
    { startMs: 23_500, endMs: 27_000, text: "Remove this." },
  ]);
});

it("stops uploading later windows and withholds partial text when the grant is revoked", async () => {
  let allowed = true;
  const onSegments = vi.fn();
  const upload = vi.fn(async () => {
    allowed = false;
    return "partial";
  });
  const transcriber = createEnvironmentTranscriber({
    canSend: () => allowed,
    prepare: async () => "en",
    decode: async () => new Uint8Array(30_000 * 32),
    upload,
  });
  const signal = new AbortController().signal;
  const recording = await transcriber.prepare({ signal, onSegments });
  await expect(recording.transcribe("file:///walk.m4a", { signal })).rejects.toMatchObject({
    code: "cancelled",
  });
  expect(upload).toHaveBeenCalledOnce();
  expect(onSegments).not.toHaveBeenCalled();
});
