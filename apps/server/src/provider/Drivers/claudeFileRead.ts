import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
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

const READ_LANES = 3;
const OPTIONAL_READ_LANES = 2;
const STALLED_AFTER = "5 seconds";

const readRegularFile = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  required: boolean,
) {
  const info = yield* fileSystem.stat(filePath);
  if (info.type !== "File") {
    return yield* new ClaudeFileUnreadableError({ path: filePath, reason: "not-a-file" });
  }
  // macOS keeps the size of a file it evicted to iCloud and frees its blocks. Reading one waits
  // for the download, which can take minutes. A required read starts it, so a retry finds the file.
  if (
    !required &&
    (yield* HostProcess.Platform) === "darwin" &&
    info.size > 0n &&
    Option.getOrUndefined(info.blocks) === 0n
  ) {
    return yield* new ClaudeFileUnreadableError({ path: filePath, reason: "cloud-placeholder" });
  }
  return yield* fileSystem.readFileString(filePath);
});

/**
 * A blocked read keeps its libuv thread until the OS answers, and Node has four for the whole
 * server. Reads take at most three, one per file; optional reads share two, so stuck skills or
 * settings elsewhere never fail a required read, whose failure stops a turn.
 */
export const makeClaudeFileReader = () => {
  const lanes = Semaphore.makeUnsafe(READ_LANES);
  const optionalLanes = Semaphore.makeUnsafe(OPTIONAL_READ_LANES);
  // Keyed by kind as well, so a required read never waits behind an optional one of its file.
  const inFlight = new Map<string, ReadResult>();
  let stalledLanes = 0;
  let stalledOptionalLanes = 0;

  const startRead = Effect.fnUntraced(function* (
    fileSystem: FileSystem.FileSystem,
    filePath: string,
    required: boolean,
    key: string,
  ) {
    const result: ReadResult = Deferred.makeUnsafe();
    inFlight.set(key, result);
    yield* Effect.gen(function* () {
      const read = yield* Effect.forkDetach(readRegularFile(fileSystem, filePath, required));
      const settled = yield* Fiber.await(read).pipe(Effect.timeoutOption(STALLED_AFTER));
      if (Option.isSome(settled)) {
        yield* Deferred.done(result, settled.value);
        return;
      }
      stalledLanes += 1;
      if (!required) stalledOptionalLanes += 1;
      yield* Deferred.fail(
        result,
        new ClaudeFileUnreadableError({ path: filePath, reason: "stalled" }),
      );
      // The lane stays taken for as long as the thread is.
      yield* Fiber.await(read);
      stalledLanes -= 1;
      if (!required) stalledOptionalLanes -= 1;
    }).pipe(
      Effect.ensuring(Effect.sync(() => inFlight.delete(key))),
      lanes.withPermits(1),
      required ? identity : optionalLanes.withPermits(1),
      Effect.forkDetach,
    );
    return result;
  });

  return Effect.fnUntraced(function* (
    fileSystem: FileSystem.FileSystem,
    filePath: string,
    options?: { readonly required: boolean },
  ) {
    const required = options?.required === true;
    const key = `${required ? "required" : "optional"}:${filePath}`;
    const stalled = new ClaudeFileUnreadableError({ path: filePath, reason: "stalled" });
    const pending = inFlight.get(key);
    const noLane =
      stalledLanes >= READ_LANES || (!required && stalledOptionalLanes >= OPTIONAL_READ_LANES);
    if (pending === undefined && noLane) return yield* stalled;
    const result = pending ?? (yield* startRead(fileSystem, filePath, required, key));
    // The wait covers a read queued behind lanes that stall after it was asked for.
    return yield* Deferred.await(result).pipe(
      Effect.timeoutOrElse({ duration: STALLED_AFTER, orElse: () => Effect.fail(stalled) }),
    );
  });
};

/**
 * Reads a file Claude Code owns that can sit on storage which stops answering. Fails with
 * `ClaudeFileUnreadableError`, never `NotFound`, for a non-regular file, a read that does not
 * finish and, unless `required`, an evicted iCloud file. Pass `required` where the caller acts on
 * the content.
 */
export const readClaudeFileString = makeClaudeFileReader();
