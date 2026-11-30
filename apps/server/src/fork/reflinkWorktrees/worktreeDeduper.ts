import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPaths, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Command name for optional Linux worktree deduplication; provided by ReflinkCloner.layer. */
export const WorktreeDeduperCommand = Context.Reference<string | null>(
  "t3/fork/WorktreeDeduperCommand",
  { defaultValue: () => null },
);

const MAX_STDERR_CHARS = 4096;
const DEDUPE_TIMEOUT = Duration.minutes(2);

/** Resolves the configured Linux deduplication binary from the live PATH without caching. */
export const resolveExternalWorktreeDeduper = Effect.fn(
  "WorktreeDeduper.resolveExternalWorktreeDeduper",
)(function* (command: string | null) {
  if (command === null) return null;
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return null;
  const env = yield* HostProcess.Environment;
  const matches = yield* resolveCommandPaths(command, { env, until: () => true });
  return matches[0] ?? null;
});

/**
 * Schedules background deduplication of a newly created Linux worktree with
 * `git-worktree-add --dedupe-only` when the binary is on PATH. Runs after the worktree is
 * claimed with a bounded timeout so deduplication never blocks or breaks worktree creation.
 */
export const makeWorktreeDeduper = Effect.fn("WorktreeDeduper.make")(function* () {
  const platform = yield* HostProcess.Platform;
  const command = yield* WorktreeDeduperCommand;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const permits = yield* Semaphore.make(1);

  const withDeps = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const run = Effect.fn("WorktreeDeduper.run")(function* (worktreePath: string) {
    if (platform !== "linux" || command === null) return false;
    const env = yield* HostProcess.Environment;
    const commandPath = yield* withDeps(
      resolveExternalWorktreeDeduper(command).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, env),
      ),
    );
    if (commandPath === null) return false;
    const resolved = yield* resolveSpawnCommand(commandPath, ["--dedupe-only", worktreePath], {
      env,
    });

    const outcome = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, [...resolved.args], {
          env,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "1 second",
        }),
      );
      const [stderr, exitCode] = yield* Effect.all(
        [
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (text, chunk) =>
                text.length >= MAX_STDERR_CHARS ? text : (text + chunk).slice(0, MAX_STDERR_CHARS),
            ),
          ),
          child.exitCode,
        ],
        { concurrency: 2 },
      );
      if (exitCode !== 0) {
        yield* Effect.logWarning("git-worktree-add deduplication exited non-zero", {
          worktreePath,
          exitCode,
          stderr: stderr.trim(),
        });
        return false;
      }
      return true;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(DEDUPE_TIMEOUT),
      Effect.catch((cause) =>
        Effect.logWarning("git-worktree-add deduplication failed", {
          worktreePath,
          cause,
        }).pipe(Effect.as(Option.some(false))),
      ),
    );

    if (Option.isNone(outcome)) {
      yield* Effect.logWarning("git-worktree-add deduplication timed out", { worktreePath });
      return false;
    }
    return outcome.value;
  });

  const schedule = Effect.fn("WorktreeDeduper.schedule")(function* (worktreePath: string) {
    if (platform !== "linux" || command === null) return;
    yield* run(worktreePath).pipe(
      permits.withPermits(1),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  return { schedule };
});
