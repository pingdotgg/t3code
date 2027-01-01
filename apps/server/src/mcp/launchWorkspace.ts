import { GitRefName, trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
export const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      env: { LANGUAGE: "C" },
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? trimAsciiWhitespace(head.stdout) : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

export const defaultLaunchBase = Effect.fn("mcp.defaultLaunchBase")(function* (
  workspaceRoot: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const remoteDefault = yield* git.resolvePrimaryRemoteName(workspaceRoot).pipe(
    Effect.flatMap((remoteName) =>
      git
        .resolveDefaultBranchName(workspaceRoot, remoteName)
        .pipe(
          Effect.map((branch) =>
            branch === null ? null : GitRefName.make(`${remoteName}/${branch}`),
          ),
        ),
    ),
    Effect.orElseSucceed(() => null),
  );
  let baseRef: typeof GitRefName.Type;
  if (remoteDefault !== null) {
    baseRef = remoteDefault;
  } else {
    const fallback = yield* defaultWorktreeStrategy(workspaceRoot);
    baseRef = fallback?.type === "worktree" ? fallback.baseRef : GitRefName.make("HEAD");
  }
  return baseRef;
});
