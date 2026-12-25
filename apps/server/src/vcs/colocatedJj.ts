import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { unsetInheritedRepositoryEnv } from "./VcsProcess.ts";

const runJj = Effect.fn("ColocatedJj.runJj")(function* (
  args: ReadonlyArray<string>,
  timeoutMs: number | null,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const spawnEnv: NodeJS.ProcessEnv = { ...env, ...unsetInheritedRepositoryEnv(env, platform) };
  const resolved = yield* resolveSpawnCommand("jj", ["--no-pager", "--color=never", ...args], {
    env: spawnEnv,
  });
  const run = Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, [...resolved.args], {
          ...(cwd === undefined ? {} : { cwd }),
          env: spawnEnv,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: 3 },
      );
      return { exitCode: Number(exitCode), stdout, stderr };
    }),
  );
  return timeoutMs === null
    ? yield* run
    : Option.getOrNull(yield* run.pipe(Effect.timeoutOption(Duration.millis(timeoutMs))));
});

const listWorkspaces = Effect.fn("ColocatedJj.listWorkspaces")(function* (mainRepoRoot: string) {
  const res = yield* runJj(
    [
      "-R",
      mainRepoRoot,
      "--ignore-working-copy",
      "workspace",
      "list",
      "-T",
      'name ++ "\\t" ++ if(current_workspace, "1", "0") ++ "\\t" ++ if(root, root, "") ++ "\\n"',
    ],
    10_000,
  ).pipe(Effect.orElseSucceed(() => null));
  if (res === null || res.exitCode !== 0) return [];
  return res.stdout
    .split(/\r?\n/u)
    .map((line) => line.split("\t"))
    .filter(([name, current]) => Boolean(name) && current !== undefined)
    .map(([name, current, root = ""]) => ({ name: name!, isMain: current === "1", root }));
});

export const colocatedJjMainRoot = Effect.fn("ColocatedJj.mainRoot")(
  function* (commonDir: string | null) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (commonDir === null || path.basename(commonDir) !== ".git") return null;
    const mainRoot = path.dirname(commonDir);
    return (yield* fs.stat(path.join(mainRoot, ".jj", "repo"))).type === "Directory"
      ? mainRoot
      : null;
  },
  Effect.orElseSucceed(() => null),
);

export const supportsJjColocate = Effect.fn("ColocatedJj.supportsColocate")(function* (
  cache: Map<string, boolean>,
) {
  const key = (yield* HostProcess.Environment).PATH ?? "";
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const supported = yield* runJj(["workspace", "add", "--help"], 5_000).pipe(
    Effect.map((res) => res !== null && res.exitCode === 0 && res.stdout.includes("--colocate")),
    Effect.orElseSucceed(() => false),
  );
  cache.set(key, supported);
  return supported;
});

export const forgetJjWorkspace = Effect.fn("ColocatedJj.forget")(
  function* (mainRepoRoot: string, workspaceName: string) {
    const res = yield* runJj(
      ["-R", mainRepoRoot, "--ignore-working-copy", "workspace", "forget", "--", workspaceName],
      15_000,
    );
    if (res === null || res.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "ColocatedJj.forget",
        command: "jj workspace forget",
        cwd: mainRepoRoot,
        detail:
          res === null
            ? `jj workspace forget timed out for ${workspaceName}`
            : `jj workspace forget exited ${res.exitCode} for ${workspaceName}`,
        ...(res === null
          ? {}
          : {
              exitCode: res.exitCode,
              stdoutLength: res.stdout.length,
              stderrLength: res.stderr.length,
            }),
      });
    }
  },
  Effect.ignore({ log: "Warn" }),
);

export const secondaryJjWorkspaceName = Effect.fn("ColocatedJj.secondaryName")(
  function* (mainRepoRoot: string, worktreePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if ((yield* fs.stat(path.join(worktreePath, ".jj", "repo"))).type !== "File") return null;
    const target = yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => worktreePath));
    for (const entry of yield* listWorkspaces(mainRepoRoot)) {
      if (!entry.isMain && entry.root !== "" && path.resolve(entry.root) === target)
        return entry.name;
    }
    return null;
  },
  Effect.orElseSucceed(() => null),
);

export const forgetStaleJjWorkspaces = Effect.fn("ColocatedJj.forgetStale")(function* (
  mainRepoRoot: string,
  targetPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(path.join(targetPath, ".jj")).pipe(Effect.orElseSucceed(() => true))) return;
  const target = path.resolve(targetPath);
  for (const entry of yield* listWorkspaces(mainRepoRoot)) {
    if (!entry.isMain && entry.root !== "" && path.resolve(entry.root) === target) {
      yield* forgetJjWorkspace(mainRepoRoot, entry.name);
    }
  }
});

export const addColocatedJjWorkspace = Effect.fn("ColocatedJj.add")(function* (input: {
  readonly cwd: string;
  readonly mainRepoRoot: string;
  readonly worktreePath: string;
  readonly commitSha: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fail = (cause?: unknown, res?: { exitCode: number; stdout: string; stderr: string }) =>
    new GitCommandError({
      operation: "GitVcsDriver.createWorktree",
      command: "jj workspace add",
      cwd: input.cwd,
      detail: "jj workspace add failed",
      ...(cause === undefined ? {} : { cause }),
      ...(res === undefined
        ? {}
        : {
            exitCode: res.exitCode,
            stdoutLength: res.stdout.length,
            stderrLength: res.stderr.length,
          }),
    });
  yield* forgetStaleJjWorkspaces(input.mainRepoRoot, input.worktreePath);
  const taken = new Set((yield* listWorkspaces(input.mainRepoRoot)).map((e) => e.name));
  const base = path.basename(input.worktreePath) || "worktree";
  let workspaceName = base;
  for (let i = 2; taken.has(workspaceName); i++) workspaceName = `${base}-${i}`;
  yield* fs
    .makeDirectory(path.dirname(input.worktreePath), { recursive: true })
    .pipe(Effect.mapError((cause) => fail(cause)));
  const res = yield* runJj(
    [
      "-R",
      input.mainRepoRoot,
      "workspace",
      "add",
      "--colocate",
      "--sparse-patterns=full",
      `--name=${workspaceName}`,
      "-r",
      input.commitSha,
      "--",
      input.worktreePath,
    ],
    null,
    input.mainRepoRoot,
  ).pipe(Effect.mapError((cause) => fail(cause)));
  if (res === null || res.exitCode !== 0) return yield* fail(undefined, res ?? undefined);
});
