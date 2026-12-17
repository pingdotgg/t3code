import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";

const commandLines = (raw: string) => {
  const lines = new Map<number, { userId: number; command: string }>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (match) lines.set(Number(match[1]), { userId: Number(match[2]), command: match[3]! });
  }
  return lines;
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
      .pipe(Effect.map((result) => commandLines(result.stdout)));
  const [extended, plain] = yield* Effect.all([read(true), read(false)], { concurrency: 2 });
  return input.pids.flatMap((pid) => {
    const full = extended.get(pid);
    const args = plain.get(pid);
    // A process absent from both snapshots has exited.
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
});
