import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/** Selects the repository and work tree for Git commands, overriding `.git` and `core.worktree`. */
export interface GitWorkTreeEnv {
  readonly GIT_DIR: string;
  readonly GIT_WORK_TREE: string;
}

type RevParse<E> = (input: {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly allowNonZeroExit: true;
}) => Effect.Effect<
  { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
  E
>;

/**
 * A checkout's `.git` can be rewritten to name a gitdir whose `core.worktree` points elsewhere,
 * which would make commands run from the checkout read and delete files outside it.
 */
export const make = <E>(
  execute: RevParse<E>,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  platform: NodeJS.Platform,
) => {
  const fold =
    platform === "win32" || platform === "darwin"
      ? (value: string) => value.toLowerCase()
      : (value: string) => value;

  /** Binds `cwd` to Git's top level and gitdir only if that top level is the nearest directory at or above `cwd` holding `.git`. */
  const verify = Effect.fn("GitWorkTreeBinding.verify")(function* (
    operation: string,
    cwd: string,
    topLevel: string,
    gitDir: string,
  ) {
    const refuse = (detail: string, cause?: unknown) =>
      new GitCommandError({
        operation,
        command: "git rev-parse",
        cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const holdsGit = (directory: string) =>
      fileSystem.lstat(path.join(directory, ".git")).pipe(
        Effect.as(true),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
        Effect.mapError((cause) => refuse("Could not inspect the checkout's .git.", cause)),
      );
    const [realTopLevel, realCwd] = yield* Effect.all([
      fileSystem.realPath(topLevel),
      fileSystem.realPath(cwd),
    ]).pipe(
      Effect.mapError((cause) => refuse("Could not resolve the checkout's Git work tree.", cause)),
    );
    let checkout = realCwd;
    while (!(yield* holdsGit(checkout))) {
      const parent = path.dirname(checkout);
      if (parent === checkout) return yield* refuse("The checkout has no .git.");
      checkout = parent;
    }
    // realPath keeps the caller's case on macOS, so names are folded there; the identity check
    // still tells apart directories that differ only in case on a case-sensitive volume.
    const [topLevelInfo, checkoutInfo] = yield* Effect.all([
      fileSystem.stat(realTopLevel),
      fileSystem.stat(checkout),
    ]).pipe(
      Effect.mapError((cause) => refuse("Could not resolve the checkout's Git work tree.", cause)),
    );
    if (
      fold(realTopLevel) !== fold(checkout) ||
      topLevelInfo.dev !== checkoutInfo.dev ||
      !Equal.equals(topLevelInfo.ino, checkoutInfo.ino)
    ) {
      return yield* refuse("The checkout's Git work tree is outside it.");
    }
    return { GIT_DIR: gitDir, GIT_WORK_TREE: topLevel } satisfies GitWorkTreeEnv;
  });

  const bind = Effect.fn("GitWorkTreeBinding.bind")(function* (operation: string, cwd: string) {
    const revParse = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
      const result = yield* execute({
        operation,
        cwd,
        args: ["rev-parse", ...args],
        allowNonZeroExit: true,
      });
      if (result.exitCode === 0) return result.stdout;
      return yield* new GitCommandError({
        operation,
        command: "git rev-parse",
        cwd,
        exitCode: result.exitCode,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "git rev-parse failed",
      });
    });
    const both = (yield* revParse(["--show-toplevel", "--absolute-git-dir"])).split("\n");
    if (both.length === 3 && both[2] === "") {
      return yield* verify(operation, cwd, both[0]!, both[1]!);
    }
    // A path containing a newline spans lines; one path per command reads it exactly.
    const topLevel = (yield* revParse(["--show-toplevel"])).replace(/\n$/, "");
    const gitDir = (yield* revParse(["--absolute-git-dir"])).replace(/\n$/, "");
    return yield* verify(operation, cwd, topLevel, gitDir);
  });

  return { bind, verify };
};
