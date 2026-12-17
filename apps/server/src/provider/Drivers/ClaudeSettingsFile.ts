// oxlint-disable effecttsgo/node-builtin-import -- settings reads open with O_NONBLOCK, which Effect's FileSystem cannot pass
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

// A settings file iCloud has evicted, or a FIFO, can hold a libuv pool thread in open(2) or read(2)
// until the OS answers; no interruption frees it. Reads of one path share a single detached read, and
// two lanes cap what stuck files can take from the four-thread pool. Callers stop waiting after the
// timeout while the read finishes on its own.
const READ_LANES = 2;
const READ_TIMEOUT = "2 seconds";

export class ClaudeSettingsFileError extends Schema.TaggedError<ClaudeSettingsFileError>()(
  "ClaudeSettingsFileError",
  {
    path: Schema.String,
    reason: Schema.Literals(["timeout", "unreadable"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "timeout"
      ? `Claude settings file did not answer in time: ${this.path}`
      : `Claude settings file could not be read: ${this.path}`;
  }
}

type ReadResult =
  | { readonly _tag: "Read"; readonly contents: string | undefined }
  | { readonly _tag: "Unreadable"; readonly cause: unknown };

const readLanes = Semaphore.makeUnsafe(READ_LANES);
const inFlight = new Map<string, Deferred.Deferred<ReadResult>>();

const readRegularFile = (filePath: string) =>
  Effect.promise(async (): Promise<ReadResult> => {
    try {
      const handle = await NodeFSP.open(
        filePath,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        if (!(await handle.stat()).isFile()) {
          return { _tag: "Unreadable", cause: new Error("not a regular file") };
        }
        return { _tag: "Read", contents: await handle.readFile("utf8") };
      } finally {
        await handle.close();
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR"
        ? { _tag: "Read", contents: undefined }
        : { _tag: "Unreadable", cause };
    }
  });

/**
 * A Claude settings file's text, or undefined when it does not exist. Fails when the path is not a
 * regular file, cannot be read, or does not answer in time.
 */
export const readClaudeSettingsFile = (filePath: string) =>
  Effect.suspend(() => {
    let read = inFlight.get(filePath);
    if (read === undefined) {
      const deferred = Deferred.makeUnsafe<ReadResult>();
      inFlight.set(filePath, deferred);
      read = deferred;
      Effect.runFork(
        readLanes.withPermit(readRegularFile(filePath)).pipe(
          Effect.flatMap((contents) => Deferred.succeed(deferred, contents)),
          Effect.ensuring(Effect.sync(() => inFlight.delete(filePath))),
        ),
      );
    }
    return Deferred.await(read);
  }).pipe(
    Effect.timeoutOrElse({
      duration: READ_TIMEOUT,
      orElse: () => Effect.fail(new ClaudeSettingsFileError({ path: filePath, reason: "timeout" })),
    }),
    Effect.flatMap((result) =>
      result._tag === "Read"
        ? Effect.succeed(result.contents)
        : Effect.fail(
            new ClaudeSettingsFileError({
              path: filePath,
              reason: "unreadable",
              cause: result.cause,
            }),
          ),
    ),
  );
