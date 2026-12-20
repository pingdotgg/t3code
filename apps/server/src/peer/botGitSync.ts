import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ProcessRunner from "../processRunner.ts";

export interface BotGitPushResult {
  readonly status: "pushed" | "up-to-date" | "not-a-repo" | "no-upstream" | "busy" | "error";
  readonly aheadCount: number;
  readonly error: string | null;
  readonly at: string;
}

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
} as const;

/**
 * Pushes committed changes in the bot folder to its configured upstream without ever force-pushing
 * or touching working-tree files. Intended to run periodically on the current primary host only.
 */
export const pushBotRepoIfAhead = Effect.fn("BotGitSync.pushIfAhead")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runnerOption = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const at = DateTime.formatIso(yield* DateTime.now);

  if (runnerOption._tag === "None") {
    return {
      status: "error",
      aheadCount: 0,
      error: "process runner unavailable",
      at,
    } satisfies BotGitPushResult;
  }

  const gitDir = path.join(root, ".git");
  if (!(yield* fs.exists(gitDir))) {
    return { status: "not-a-repo", aheadCount: 0, error: null, at } satisfies BotGitPushResult;
  }

  for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    if (yield* fs.exists(path.join(gitDir, marker))) {
      return {
        status: "busy",
        aheadCount: 0,
        error: "git operation in progress",
        at,
      } satisfies BotGitPushResult;
    }
  }

  const runGit = (
    args: ReadonlyArray<string>,
    timeout: "10 seconds" | "30 seconds" = "10 seconds",
  ) =>
    runnerOption.value.run({
      command: "git",
      args,
      cwd: root,
      env: GIT_ENV,
      timeout,
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 4096,
      outputMode: "truncate",
    });

  const upstream = yield* runGit([
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    "@{u}",
  ]).pipe(Effect.orElseSucceed(() => null));
  if (!upstream || upstream.timedOut || upstream.code !== 0) {
    return { status: "no-upstream", aheadCount: 0, error: null, at } satisfies BotGitPushResult;
  }

  const count = yield* runGit(["rev-list", "--count", "@{u}..HEAD"]).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (!count || count.timedOut || count.code !== 0) {
    return {
      status: "error",
      aheadCount: 0,
      error: "cannot inspect ahead count",
      at,
    } satisfies BotGitPushResult;
  }

  const aheadCount = Number.parseInt(count.stdout.trim(), 10);
  if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
    return { status: "up-to-date", aheadCount: 0, error: null, at } satisfies BotGitPushResult;
  }

  const push = yield* runGit(["push"], "30 seconds").pipe(Effect.orElseSucceed(() => null));
  if (!push) {
    return {
      status: "error",
      aheadCount,
      error: "git push spawn failed",
      at,
    } satisfies BotGitPushResult;
  }
  if (push.timedOut) {
    return {
      status: "error",
      aheadCount,
      error: "git push timed out",
      at,
    } satisfies BotGitPushResult;
  }
  if (push.code !== 0) {
    const reason = /non-fast-forward|rejected|fetch first/i.test(push.stderr)
      ? "remote diverged (non-fast-forward)"
      : /Authentication|Permission denied|could not read Username/i.test(push.stderr)
        ? "git authentication failed"
        : "git push failed";
    return { status: "error", aheadCount, error: reason, at } satisfies BotGitPushResult;
  }

  return { status: "pushed", aheadCount, error: null, at } satisfies BotGitPushResult;
});
