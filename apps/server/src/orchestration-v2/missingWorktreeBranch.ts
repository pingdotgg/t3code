import * as Effect from "effect/Effect";

import type * as GitManager from "../git/GitManager.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/**
 * Where a chat's branch stands once its worktree folder is gone. `tip` is the commit that holds the
 * branch's work when one was found, so unlanded or unknown work can still be parked.
 */
export type MissingWorktreeBranch =
  | { readonly status: "landed" }
  | { readonly status: "unlanded"; readonly tip: string }
  | { readonly status: "unknown"; readonly tip: string | null; readonly detail: string };

export interface MissingWorktreeBranchInput {
  readonly repositoryPath: string;
  readonly branch: string;
}

interface Dependencies {
  readonly driver: GitVcsDriver.GitVcsDriver["Service"];
  readonly branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"];
}

const unknown = (tip: string | null, detail: string): MissingWorktreeBranch => ({
  status: "unknown",
  tip,
  detail,
});

// git check-ref-format's rules for a branch, so a recorded name cannot act as revision syntax, a
// ref pattern or an option, any of which could resolve to a commit that did land.
export const isBranchName = (name: string) =>
  name.length > 0 &&
  name !== "@" &&
  !name.startsWith("-") &&
  !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock$|\.lock\/|^\.|\/\./.test(name);

/**
 * Checks the branch in the project's repository: a branch outlives its worktree folder. The local
 * branch comes first, then the primary remote's. A failed git or remote call is `unknown`, never
 * `landed`, since landed lets the chat settle as finished.
 */
export const checkMissingWorktreeBranch = Effect.fn("checkMissingWorktreeBranch")(function* (
  input: MissingWorktreeBranchInput,
  { driver, branchPullRequest }: Dependencies,
) {
  const cwd = input.repositoryPath;
  if (!isBranchName(input.branch)) return unknown(null, "the recorded branch name is not valid");
  const branchRef = `refs/heads/${input.branch}`;
  const revParse = (revision: string) =>
    driver
      .execute({
        operation: "checkMissingWorktreeBranch.revParse",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`],
        allowNonZeroExit: true,
      })
      .pipe(Effect.result);

  const local = yield* revParse(branchRef);
  if (local._tag === "Failure" || (local.success.exitCode !== 0 && local.success.exitCode !== 1)) {
    return unknown(null, "reading the local branch failed");
  }
  let tip = local.success.exitCode === 0 ? local.success.stdout.trim() : null;

  const remote = yield* driver.resolvePrimaryRemoteName(cwd).pipe(Effect.result);
  if (remote._tag === "Failure") return unknown(tip, "the repository has no primary remote");
  const remoteName = remote.success;

  if (tip === null) {
    const listed = yield* driver
      .executeRemote({
        operation: "checkMissingWorktreeBranch.lsRemote",
        cwd,
        args: ["ls-remote", "--heads", "--", remoteName, branchRef],
        fallbackErrorDetail: "Listing the remote branch failed.",
      })
      .pipe(Effect.result);
    if (listed._tag === "Failure" || listed.success.stdoutTruncated) {
      return unknown(null, "listing the remote branch failed");
    }
    const remoteTip = listed.success.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find(([, ref]) => ref === branchRef)?.[0];
    // No ref anywhere holds the branch's commits any more, so nothing is left to keep in view.
    if (remoteTip === undefined) return { status: "landed" } as const;
    const fetched = yield* driver
      .fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: input.branch })
      .pipe(Effect.result);
    if (fetched._tag === "Failure") return unknown(null, "fetching the remote branch failed");
    // The branch may have moved since it was listed; the fetched ref is the commit now present.
    const tracked = yield* revParse(`refs/remotes/${remoteName}/${input.branch}`);
    if (tracked._tag === "Failure" || tracked.success.exitCode !== 0) {
      return unknown(null, "reading the fetched remote branch failed");
    }
    tip = tracked.success.stdout.trim();
  }

  const named = yield* driver.resolveDefaultBranchName(cwd, remoteName).pipe(Effect.result);
  if (named._tag === "Failure") return unknown(tip, "reading the default branch failed");
  let defaultBranch = named.success;
  // Repositories that were not cloned have no remote HEAD to name the default.
  for (const refName of ["main", "master"]) {
    if (defaultBranch !== null) break;
    const exists = yield* driver
      .remoteBranchExists({ cwd, remoteName, refName })
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) defaultBranch = refName;
  }
  if (defaultBranch === null) return unknown(tip, "no default branch to compare with");
  // A stale default ref only under-reports what landed, so a failed fetch still compares.
  yield* driver
    .fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: defaultBranch })
    .pipe(Effect.ignore);

  const ancestor = yield* driver
    .execute({
      operation: "checkMissingWorktreeBranch.isAncestor",
      cwd,
      args: ["merge-base", "--is-ancestor", tip, `refs/remotes/${remoteName}/${defaultBranch}`],
      allowNonZeroExit: true,
    })
    .pipe(Effect.result);
  if (
    ancestor._tag === "Failure" ||
    (ancestor.success.exitCode !== 0 && ancestor.success.exitCode !== 1)
  ) {
    return unknown(tip, "comparing with the default branch failed");
  }
  if (ancestor.success.exitCode === 0) return { status: "landed" } as const;

  // A squash merge leaves the tip off the default branch; its merged pull request names the tip.
  const pullRequest = yield* branchPullRequest(
    { cwd, branch: input.branch },
    { freshGitState: true },
  ).pipe(Effect.result);
  if (pullRequest._tag === "Failure") return unknown(tip, "reading the pull request failed");
  if (pullRequest.success?.state === "merged" && pullRequest.success.headSha === tip) {
    return { status: "landed" } as const;
  }
  return { status: "unlanded", tip } as const;
});
