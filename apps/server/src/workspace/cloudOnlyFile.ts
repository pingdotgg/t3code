import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DOWNLOAD_TIMEOUT = "10 seconds";

// macOS leaves a file that iCloud Drive or another File Provider evicted as a dataless placeholder:
// its size is real, no blocks are on disk, and the first read waits until the provider downloads it.
// That read holds one of libuv's four pool threads until the provider answers, which is never while
// sync is stalled, and no timeout or interruption frees the thread. Stat does not download the file.
export const isCloudPlaceholder = (
  platform: NodeJS.Platform,
  size: bigint,
  blocks: bigint | undefined,
) => platform === "darwin" && size > 0n && blocks === 0n;

/**
 * Downloads a cloud placeholder by reading its first byte in a child process, which holds no pool
 * thread here and is killed when the provider stalls. False when the bytes are still not on disk.
 */
export const makeEnsureLocalFile = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return Effect.fnUntraced(function* (filePath: string) {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" || filePath.includes("\0")) return true;
    const info = yield* fileSystem.stat(filePath).pipe(Effect.option);
    if (
      Option.isNone(info) ||
      info.value.type !== "File" ||
      !isCloudPlaceholder(platform, info.value.size, Option.getOrUndefined(info.value.blocks))
    ) {
      return true;
    }
    return yield* spawner
      .exitCode(
        ChildProcess.make("/usr/bin/head", ["-c", "1", filePath], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      .pipe(
        Effect.timeout(DOWNLOAD_TIMEOUT),
        Effect.map((exitCode) => exitCode === 0),
        Effect.orElseSucceed(() => false),
      );
  });
});
