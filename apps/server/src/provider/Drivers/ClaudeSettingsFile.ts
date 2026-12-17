// oxlint-disable effecttsgo/node-builtin-import -- reads need O_NONBLOCK and a killable child, which Effect's FileSystem cannot give
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// On macOS, open(2) of a file iCloud has evicted waits for its download and holds whichever thread
// made it; no interruption frees a libuv pool thread stuck there. So on macOS a child process does
// the read and is killed at the deadline. stat does not open the file, so it rules out FIFOs and
// other special files everywhere without blocking.
const READ_DEADLINE_MS = 2_000;
const MAX_READ_BYTES = 1024 * 1024;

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

const isMissing = (cause: unknown) => {
  const code = (cause as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
};

const readInProcess = (filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(
        filePath,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        return await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new ClaudeSettingsFileError({ path: filePath, reason: "unreadable", cause }),
  });

const readInChild = (filePath: string) =>
  Effect.callback<string, ClaudeSettingsFileError>((resume) => {
    const child = NodeChildProcess.execFile(
      "/bin/cat",
      ["--", filePath],
      {
        encoding: "utf8",
        timeout: READ_DEADLINE_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_READ_BYTES,
      },
      (error, stdout) => {
        if (error === null) return resume(Effect.succeed(stdout));
        const timedOut = error.killed && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resume(
          Effect.fail(
            new ClaudeSettingsFileError({
              path: filePath,
              reason: timedOut ? "timeout" : "unreadable",
              cause: error,
            }),
          ),
        );
      },
    );
    return Effect.sync(() => child.kill("SIGKILL"));
  });

/**
 * A Claude settings file's text, or undefined when it does not exist. Fails when the path is not a
 * regular file, cannot be read, or does not answer in time.
 */
export const readClaudeSettingsFile = Effect.fn("readClaudeSettingsFile")(function* (
  filePath: string,
) {
  const stat = yield* Effect.promise(() =>
    NodeFSP.stat(filePath).catch((cause: unknown) => (isMissing(cause) ? undefined : { cause })),
  );
  if (stat === undefined) return undefined;
  if ("cause" in stat || !stat.isFile()) {
    return yield* new ClaudeSettingsFileError({
      path: filePath,
      reason: "unreadable",
      cause: "cause" in stat ? stat.cause : undefined,
    });
  }
  return (yield* HostProcess.Platform) === "darwin"
    ? yield* readInChild(filePath)
    : yield* readInProcess(filePath);
});
