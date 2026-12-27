import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ActiveBuildLane } from "./progress.ts";

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
  message: Schema.String,
}) {}

function summarizeCommand(
  program: string,
  args: readonly string[],
  basename: (p: string) => string,
) {
  const bin = basename(program);
  const hint = args.find((arg) => !arg.startsWith("-") && arg.length > 0 && arg.length <= 48);
  return hint ? `${bin} ${hint}`.slice(0, 96) : bin;
}

export const run = Effect.fn("release.run")(function* (
  program: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly log: string;
    readonly env?: Record<string, string>;
    readonly extendEnv?: boolean;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lane = yield* ActiveBuildLane;
  const child = yield* spawner.spawn(
    ChildProcess.make(program, args, {
      cwd: options.cwd,
      env: options.env ?? {},
      extendEnv: options.extendEnv ?? true,
      stdin: "ignore",
    }),
  );
  const childPid = Number(child.pid);
  if (lane) {
    lane.update({
      state: "normal",
      pid: Number.isSafeInteger(childPid) && childPid > 0 ? childPid : null,
      detail: summarizeCommand(program, args, (p) => path.basename(p)),
      immediate: true,
    });
  }
  const decoder = lane ? new TextDecoder("utf-8") : null;
  const stream = lane
    ? child.all.pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            const text = decoder!.decode(chunk, { stream: true });
            if (text) {
              lane.ingestLogChunk(
                text,
                Number.isSafeInteger(childPid) && childPid > 0 ? childPid : null,
              );
            }
          }),
        ),
      )
    : child.all;
  yield* Stream.run(stream, fs.sink(options.log, { flag: "a", mode: 0o600 }));
  const code = yield* child.exitCode;
  if (code !== 0) {
    return yield* new ReleaseError({
      message: `${program} exited with ${code}. See ${options.log}`,
    });
  }
}, Effect.scoped);
