import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../processRunner.ts";

const decodeRow = Schema.decodeUnknownOption(
  Schema.Tuple([
    Schema.NumberFromString.check(Schema.isInt32(), Schema.isGreaterThan(0)),
    Schema.NumberFromString.check(Schema.isUint32()),
    Schema.String,
  ]),
);

const commandLines = (result: ProcessRunner.ProcessRunOutput) => {
  const lines = new Map<number, { userId: number; command: string }>();
  // ps can exit 1 when a requested process has exited. Keep valid rows for cleanup.
  let complete =
    (result.code === 0 || result.code === 1) &&
    !result.stdoutTruncated &&
    !result.stdoutInvalidUtf8;
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const row = decodeRow(/^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line)?.slice(1));
    if (Option.isNone(row)) {
      complete = false;
      continue;
    }
    const [pid, userId, command] = row.value;
    lines.set(pid, { userId, command });
  }
  return { lines, complete };
};

/**
 * On macOS, ps -E appends the launch environment to argv. A restricted process can
 * show only argv even on success. An empty suffix means ps showed no environment.
 * An undefined suffix means the two snapshots could not be matched.
 */
export const readMacOsProcessEnvironments = Effect.fnUntraced(function* (input: {
  readonly run: ProcessRunner.ProcessRunner["Service"]["run"];
  readonly pids: ReadonlyArray<number>;
}) {
  const read = (withEnvironment: boolean) =>
    input
      .run({
        command: "ps",
        args: [
          ...(withEnvironment ? ["-E"] : []),
          "-ww",
          "-o",
          "pid=,ruid=,command=",
          "-p",
          input.pids.join(","),
        ],
        timeout: "5 seconds",
        maxOutputBytes: 8 * 1024 * 1024,
      })
      .pipe(Effect.map(commandLines));
  const [extended, plain] = yield* Effect.all([read(true), read(false)], { concurrency: 2 });
  const rows = input.pids.flatMap((pid) => {
    const full = extended.lines.get(pid);
    const args = plain.lines.get(pid);
    // Only a complete scan can establish that an absent process exited.
    const row = full ?? args;
    if (!row) return [];
    const environment =
      full &&
      args &&
      full.userId === args.userId &&
      (full.command === args.command || full.command.startsWith(args.command + " "))
        ? full.command.slice(args.command.length).trimStart()
        : undefined;
    return [{ pid, userId: row.userId, environment }];
  });
  return { rows, complete: extended.complete && plain.complete };
});
