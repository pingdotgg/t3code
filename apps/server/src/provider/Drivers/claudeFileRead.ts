import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export class ClaudeFileUnreadableError extends Schema.TaggedError<ClaudeFileUnreadableError>()(
  "ClaudeFileUnreadableError",
  {
    path: Schema.String,
    reason: Schema.Literals(["not-a-file", "cloud-placeholder", "stalled"]),
  },
) {
  override get message() {
    return `Claude file ${this.path} cannot be read right now (${this.reason}).`;
  }
}

type ReadResult = Deferred.Deferred<string, PlatformError | ClaudeFileUnreadableError>;

const READ_LANES = 2;
const STALLED_AFTER = "5 seconds";

const readRegularFile = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
) {
  const info = yield* fileSystem.stat(filePath);
  if (info.type !== "File") {
    return yield* new ClaudeFileUnreadableError({ path: filePath, reason: "not-a-file" });
  }
  // macOS keeps the size of a file it evicted to iCloud and frees its blocks. Reading one waits
  // for the download, which can take minutes.
  if (
    (yield* HostProcess.Platform) === "darwin" &&
    info.size > 0n &&
    Option.getOrUndefined(info.blocks) === 0n
  ) {
    return yield* new ClaudeFileUnreadableError({ path: filePath, reason: "cloud-placeholder" });
  }
  return yield* fileSystem.readFileString(filePath);
});

/**
 * A blocked read keeps its libuv thread until the OS answers; no timeout frees it. Node has four
 * such threads for the whole server, so a reader lets its reads take at most two of them, and at
 * most one per file. Unrelated files keep reading while one of them is stuck.
 */
export const makeClaudeFileReader = () => {
  const lanes = Semaphore.makeUnsafe(READ_LANES);
  const inFlight = new Map<string, ReadResult>();
  let stalledLanes = 0;

  const startRead = Effect.fnUntraced(function* (
    fileSystem: FileSystem.FileSystem,
    filePath: string,
  ) {
    const result: ReadResult = Deferred.makeUnsafe();
    inFlight.set(filePath, result);
    yield* Effect.gen(function* () {
      const read = yield* Effect.forkDetach(readRegularFile(fileSystem, filePath));
      const settled = yield* Fiber.await(read).pipe(Effect.timeoutOption(STALLED_AFTER));
      if (Option.isSome(settled)) {
        yield* Deferred.done(result, settled.value);
        return;
      }
      stalledLanes += 1;
      yield* Deferred.fail(
        result,
        new ClaudeFileUnreadableError({ path: filePath, reason: "stalled" }),
      );
      // The lane stays taken for as long as the thread is.
      yield* Fiber.await(read);
      stalledLanes -= 1;
    }).pipe(
      Effect.ensuring(Effect.sync(() => inFlight.delete(filePath))),
      lanes.withPermits(1),
      Effect.forkDetach,
    );
    return result;
  });

  return Effect.fnUntraced(function* (fileSystem: FileSystem.FileSystem, filePath: string) {
    const stalled = new ClaudeFileUnreadableError({ path: filePath, reason: "stalled" });
    const pending = inFlight.get(filePath);
    if (pending === undefined && stalledLanes >= READ_LANES) return yield* stalled;
    const result = pending ?? (yield* startRead(fileSystem, filePath));
    // The wait covers a read queued behind lanes that stall after it was asked for.
    return yield* Deferred.await(result).pipe(
      Effect.timeoutOrElse({ duration: STALLED_AFTER, orElse: () => Effect.fail(stalled) }),
    );
  });
};

/**
 * Reads a file Claude Code owns (settings, skills, plugin manifests, git pointers) that can sit on
 * storage which stops answering. Fails with `ClaudeFileUnreadableError` for anything but a regular
 * file, for an evicted iCloud file, and for a read that does not finish; a failed read of a file
 * that exists is never reported as `NotFound`. One reader for the process, as the thread pool is.
 */
export const readClaudeFileString = makeClaudeFileReader();
