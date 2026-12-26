import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
  message: Schema.String,
}) {}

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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(program, args, {
      cwd: options.cwd,
      env: options.env ?? {},
      extendEnv: options.extendEnv ?? true,
      stdin: "ignore",
    }),
  );
  yield* Stream.run(child.all, fs.sink(options.log, { flag: "a", mode: 0o600 }));
  const code = yield* child.exitCode;
  if (code !== 0) {
    return yield* new ReleaseError({
      message: `${program} exited with ${code}. See ${options.log}`,
    });
  }
}, Effect.scoped);
