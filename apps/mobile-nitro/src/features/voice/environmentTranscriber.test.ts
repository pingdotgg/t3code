import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { SpeechUpload } from "@t3tools/shared/speech";

import { createEnvironmentTranscriber } from "./environmentTranscriber.ts";
import { createVoiceGrantStorage, type VoiceGrantStore } from "./voiceGrantStorage.ts";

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

  it("rejects empty or odd-length PCM buffers", async () => {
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
});

function createDeferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createGrantStoreFixture() {
  let marker = "";
  let secure: string | undefined;
  let markerWrites = 0;
  let nextRead: (() => Promise<string | undefined>) | undefined;
  let nextWrite: ((contents: string) => Promise<void>) | undefined;
  const events: string[] = [];
  const writeMarker = (contents: string) => {
    events.push(`marker:${contents}`);
    marker = contents;
  };
  const store: VoiceGrantStore = {
    getSecureItem: () => secure,
    setSecureItem: (_key, value) => {
      events.push(`secure:${value}`);
      secure = value;
    },
    readCacheFile: async () => {
      const read = nextRead;
      nextRead = undefined;
      return read ? read() : marker;
    },
    writeCacheFile: async (_path, contents) => {
      markerWrites += 1;
      const write = nextWrite;
      nextWrite = undefined;
      return write ? write(contents) : writeMarker(contents);
    },
  };
  return {
    storage: createVoiceGrantStorage(() => store),
    events,
    writeMarker,
    readMarker: () => marker,
    readSecure: () => secure,
    markerWriteCount: () => markerWrites,
    onNextRead: (fn: () => Promise<string | undefined>) => {
      nextRead = fn;
    },
    onNextWrite: (fn: (contents: string) => Promise<void>) => {
      nextWrite = fn;
    },
  };
}

describe("voiceGrantStorage", () => {
  const grantA = {
    id: "grant-a",
    destination: { kind: "environment" as const, environmentId: EnvironmentId.make("env-a") },
  };
  const grantB = {
    id: "grant-b",
    destination: { kind: "environment" as const, environmentId: EnvironmentId.make("env-b") },
  };

  it("serializes overlapping grant and revoke calls without resurrecting a revoked grant", async () => {
    const fx = createGrantStoreFixture();
    const started = createDeferred();
    const gate = createDeferred();
    fx.onNextWrite(async (contents) => {
      started.resolve();
      await gate.promise;
      fx.writeMarker(contents);
    });
    const enable = fx.storage.writeVoiceGrant(grantA);
    const revoke = fx.storage.writeVoiceGrant(null);
    await started.promise;
    expect(fx.markerWriteCount()).toBe(1);
    gate.resolve();
    await Promise.all([enable, revoke]);
    expect(fx.readMarker()).toBe("");
    expect(fx.readSecure()).toBe("null");
    expect(await fx.storage.readVoiceGrant()).toBeNull();
    expect(fx.events).toEqual([
      "marker:grant-a",
      `secure:${JSON.stringify(grantA)}`,
      "marker:",
      "secure:null",
    ]);
  });

  it("serializes overlapping destination switches without desyncing Keychain and marker", async () => {
    const fx = createGrantStoreFixture();
    const gate = createDeferred();
    fx.onNextWrite(async (contents) => {
      await gate.promise;
      fx.writeMarker(contents);
    });
    const first = fx.storage.writeVoiceGrant(grantA);
    const second = fx.storage.writeVoiceGrant(grantB);
    gate.resolve();
    await Promise.all([first, second]);
    expect(fx.readMarker()).toBe("grant-b");
    expect(fx.readSecure()).toBe(JSON.stringify(grantB));
    expect(await fx.storage.readVoiceGrant()).toEqual(grantB);
  });

  it("recovers from a rejected write and keeps reads queued behind writes", async () => {
    const fx = createGrantStoreFixture();
    const writeGate = createDeferred();
    fx.onNextWrite(() => writeGate.promise);
    const failed = fx.storage.writeVoiceGrant(grantA);
    const next = fx.storage.writeVoiceGrant(grantB);
    writeGate.reject(new Error("disk full"));
    await expect(failed).rejects.toThrow("disk full");
    await next;
    expect(fx.events).toEqual([
      "secure:null",
      "marker:grant-b",
      `secure:${JSON.stringify(grantB)}`,
    ]);

    const readStarted = createDeferred();
    const readGate = createDeferred();
    fx.onNextRead(async () => {
      readStarted.resolve();
      await readGate.promise;
      return fx.readMarker();
    });
    const read = fx.storage.readVoiceGrant();
    const revoke = fx.storage.writeVoiceGrant(null);
    await readStarted.promise;
    expect(fx.readMarker()).toBe("grant-b");
    readGate.resolve();
    expect(await read).toEqual(grantB);
    await revoke;
    expect(await fx.storage.readVoiceGrant()).toBeNull();
  });
});
