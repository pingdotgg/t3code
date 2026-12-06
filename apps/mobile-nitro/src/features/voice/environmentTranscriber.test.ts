import { describe, expect, it } from "@effect/vitest";

import { createEnvironmentTranscriber } from "./environmentTranscriber.ts";

describe("createEnvironmentTranscriber", () => {
  it("converts 16-bit signed PCM into normalized Float32 PCM and uploads", async () => {
    const samples = new Int16Array([0, 16384, -32768]);
    let uploaded: Float32Array | null = null;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "en",
      decode: async () => new Uint8Array(samples.buffer),
      upload: async (pcm) => {
        uploaded = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
        return "hello world";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    const text = await prepared.transcribe("/tmp/test.m4a", { signal });
    expect(text).toBe("hello world");
    expect(prepared.locale).toBe("en");
    expect(uploaded).not.toBeNull();
    expect(Array.from(uploaded!)).toEqual([0, 0.5, -1]);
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

  it("rejects odd-length PCM buffers", async () => {
    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "auto",
      decode: async () => new Uint8Array([1, 2, 3]),
      upload: async () => "unused",
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "This recording couldn’t be read",
    );
  });

  it.each([new Uint8Array(), new Uint8Array(3_200)])(
    "skips uploading an empty or silent recording (%#)",
    async (pcm) => {
      let uploadCalls = 0;
      const transcriber = createEnvironmentTranscriber({
        canSend: () => true,
        prepare: async () => "auto",
        decode: async () => pcm,
        upload: async () => {
          uploadCalls++;
          return "unused";
        },
      });

      const signal = new AbortController().signal;
      const prepared = await transcriber.prepare({ signal });
      await expect(prepared.transcribe("/tmp/test.m4a", { signal })).resolves.toBe("");
      expect(uploadCalls).toBe(0);
    },
  );
});
