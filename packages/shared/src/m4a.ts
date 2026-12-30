import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import { SpawnExecutableResolution } from "./shell.ts";

const findVoiceDecoder = Effect.gen(function* () {
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  return yield* Effect.promise(async () => {
    try {
      return await resolve("ffmpeg", platform, env);
    } catch {
      return undefined;
    }
  });
});

export function hasM4aHeader(bytes: Uint8Array) {
  return (
    bytes.length >= 12 &&
    Buffer.from(bytes.buffer, bytes.byteOffset + 4, 4).toString("latin1") === "ftyp"
  );
}

export const makeVoiceDecoder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const permits = yield* Semaphore.make(2);
  return Effect.fn("VoiceDecoder.decode")(function* (audio: Uint8Array, maxBytes: number) {
    if (!hasM4aHeader(audio) || maxBytes < 2) return Option.none<Uint8Array>();
    const executable = yield* findVoiceDecoder;
    if (!executable) return Option.none<Uint8Array>();
    return yield* Effect.gen(function* () {
      // iOS may finalize the movie index after the samples. A seekable input is required.
      const path = yield* fs.makeTempFileScoped({ suffix: ".m4a" });
      yield* fs.writeFile(path, audio);
      const child = yield* spawner.spawn(
        ChildProcess.make(
          executable,
          [
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-protocol_whitelist",
            "file",
            "-f",
            "mov",
            "-enable_drefs",
            "0",
            "-codec_whitelist",
            "aac",
            "-threads",
            "1",
            "-i",
            path,
            "-map",
            "0:a:0",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "s16le",
            "pipe:1",
          ],
          { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
        ),
      );
      const chunks: Uint8Array[] = [];
      let size = 0;
      yield* child.stdout.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.length;
          if (size > maxBytes) return Effect.fail("audio too large");
          chunks.push(chunk);
          return Effect.void;
        }),
      );
      if ((yield* child.exitCode) !== 0 || !size || size % 2)
        return yield* Effect.fail("invalid audio");
      return Buffer.concat(chunks, size);
    }).pipe(Effect.scoped, Effect.timeout("30 seconds"), permits.withPermits(1), Effect.option);
  });
});

/** Encodes the recorder's 16 kHz mono samples as PCM16 WAV. */
const WAV_TAG_RIFF = 0x52494646;
const WAV_TAG_WAVE = 0x57415645;
const WAV_TAG_FMT = 0x666d7420;
const WAV_TAG_DATA = 0x64617461;

/** Wraps 16 kHz mono 16-bit PCM in a WAV file. */
export function encodeWav(pcm: Uint8Array) {
  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(buffer);
  view.setUint32(0, WAV_TAG_RIFF, false);
  view.setUint32(4, buffer.byteLength - 8, true);
  view.setUint32(8, WAV_TAG_WAVE, false);
  view.setUint32(12, WAV_TAG_FMT, false);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, WAV_TAG_DATA, false);
  view.setUint32(40, buffer.byteLength - 44, true);
  new Uint8Array(buffer, 44).set(pcm);
  return new Uint8Array(buffer);
}
