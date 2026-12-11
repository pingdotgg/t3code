import { describe, expect, it } from "@effect/vitest";

import { createEnvironmentTranscriber } from "./environmentTranscriber.ts";

describe("createEnvironmentTranscriber", () => {
  it("converts 16-bit signed PCM into normalized Float32 PCM and uploads", async () => {
    const samples = new Int16Array([0, 16384, -32768]);
    let uploaded: Float32Array | null = null;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => ({ locale: "en", supportsPcm16: false }),
      decode: async () => new Uint8Array(samples.buffer),
      upload: async (pcm, encoding) => {
        expect(encoding).toBe("float32");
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

  it("uploads PCM16 without expanding it when the environment accepts it", async () => {
    const samples = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    const uploads: Array<[Uint8Array, string]> = [];
    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => ({ locale: "en", supportsPcm16: true }),
      decode: async () => samples,
      upload: async (pcm, encoding) => {
        uploads.push([pcm, encoding]);
        return "hello world";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).resolves.toBe("hello world");
    expect(uploads).toEqual([[samples, "pcm16"]]);
  });

  it("cancels cleanly if transcription choice changes before upload", async () => {
    let allowed = true;
    let uploadCalls = 0;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => allowed,
      prepare: async () => ({ locale: "auto", supportsPcm16: false }),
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

  it("rejects empty or odd-length PCM buffers", async () => {
    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => ({ locale: "auto", supportsPcm16: false }),
      decode: async () => new Uint8Array([1, 2, 3]),
      upload: async () => "unused",
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "This recording couldn’t be read",
    );
  });
});
