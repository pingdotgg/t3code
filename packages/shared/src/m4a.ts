import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import { SpawnExecutableResolution } from "./shell.ts";

export const findVoiceDecoder = Effect.gen(function* () {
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
