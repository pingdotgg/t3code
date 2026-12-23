import { describe, expect, it } from "@effect/vitest";
import type { SpeechUpload } from "@t3tools/shared/speech";

import { createEnvironmentTranscriber } from "./environmentTranscriber.ts";

describe("createEnvironmentTranscriber", () => {
  it("uploads the decoded 16-bit signed PCM as recorded", async () => {
    const s16le = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    let uploaded: SpeechUpload | null = null;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "en",
      decode: async () => s16le,
      upload: async (pcm) => {
        uploaded = pcm;
        return "hello world";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    const text = await prepared.transcribe("/tmp/test.m4a", { signal });
    expect(text).toBe("hello world");
    expect(prepared.locale).toBe("en");
    expect(uploaded).toEqual({ s16le });
  });

  it("cancels cleanly if transcription choice changes before upload", async () => {
    let allowed = true;
    let uploadCalls = 0;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => allowed,
      prepare: async () => "auto",
      decode: async () => {
        allowed = false;
        return new Uint8Array(new Int16Array([100, 200]).buffer);
      },
      upload: async () => {
        uploadCalls += 1;
        return "should not run";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(uploadCalls).toBe(0);
  });

  it.each([
    ["odd-length", async () => new Uint8Array([1, 2, 3])],
    ["rejected", () => Promise.reject(new Error("Recording is empty"))],
  ])("does not keep an unreadable recording for retry: %s", async (_case, decode) => {
    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "auto",
      decode,
      upload: async () => "unused",
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toMatchObject({
      code: "preparation-failed",
      message: expect.stringContaining("This recording couldn’t be read"),
    });
  });
});
