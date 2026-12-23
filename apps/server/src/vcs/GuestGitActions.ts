import { type ThreadId, trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  type VcsCreateRefInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsSwitchRefInput,
} from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";

import { parseRemoteNames, parseRemoteNamesInGitOrder } from "../git/remoteRefs.ts";
import type * as ManagedGuestWorkspace from "../workspace/ManagedGuestWorkspace.ts";
import {
  classifyGitFailure,
  gitFailureDetail,
  pageGitRefs,
  parseGitRefsSnapshotRows,
  refuseOptionLikeRefName,
} from "./GitVcsDriverCore.ts";

export function resolveGuestGitWorkspace(
  guests: ManagedGuestWorkspace.ManagedGuestWorkspace["Service"] | undefined,
  operation: string,
  { cwd, threadId }: { readonly cwd: string; readonly threadId?: ThreadId | undefined },
) {
  return guests === undefined || threadId === undefined
    ? Effect.succeed(null)
    : guests
        .resolve({ cwd, threadId })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({ operation, command: "git", cwd, detail: cause.message, cause }),
          ),
        );
}

export const guestGit = Effect.fn("guestGit")(function (
  workspace: ManagedGuestWorkspace.GuestWorkspace,
  operation: string,
  input: ManagedGuestWorkspace.GuestGitRequest & {
    readonly allowNonZeroExit?: boolean;
    readonly script?: string;
  },
) {
  const { allowNonZeroExit, script, ...request } = input;
  const context = {
    operation,
    command: "git",
    cwd: workspace.workspaceRoot,
    argumentCount: request.args.length,
  };
  const output = { maxOutputBytes: 1024 * 1024, ...request };
  if (script !== undefined && workspace.gitScript === undefined) {
    return Effect.fail(
      new GitCommandError({ ...context, detail: "Git workspace scripts are unavailable." }),
    );
  }
  const run =
    script === undefined ? workspace.git(output) : workspace.gitScript!({ ...output, script });
  return run.pipe(
    Effect.mapError((cause) => new GitCommandError({ ...context, detail: cause.message, cause })),
    Effect.flatMap((result) => {
      if (result.stdoutInvalidUtf8) {
        return Effect.fail(
          new GitCommandError({ ...context, detail: "Git returned invalid UTF-8." }),
        );
      }
      if (result.code === 0 || allowNonZeroExit === true) return Effect.succeed(result);
      const reason = classifyGitFailure(result.stderr);
      return Effect.fail(
        new GitCommandError({
          ...context,
          ...(reason === null ? {} : { reason }),
          detail: gitFailureDetail(reason),
          exitCode: result.code,
          stdoutLength: result.stdout.length,
          stderrLength: result.stderr.length,
        }),
      );
    }),
  );
});

export const listGuestGitRefs = Effect.fn("listGuestGitRefs")(function* (
  workspace: ManagedGuestWorkspace.GuestWorkspace,
  input: VcsListRefsInput,
) {
  const run = (args: ReadonlyArray<string>) => guestGit(workspace, "listGuestGitRefs", { args });
  const [refs, current, remote] = yield* Effect.all(
    [
      run([
        "for-each-ref",
        "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)",
        "refs/heads",
        "refs/remotes",
      ]),
      run(["branch", "--show-current"]),
      run(["remote"]),
    ],
    { concurrency: 2 },
  );
  const remoteNames = parseRemoteNamesInGitOrder(remote.stdout);
  const defaultRemoteName = remoteNames.includes("origin")
    ? "origin"
    : (remoteNames[0] ?? "origin");
  const defaultPrefix = `refs/remotes/${defaultRemoteName}/`;
  const defaultTarget = refs.stdout
    .split("\n")
    .find((row) => row.startsWith(`${defaultPrefix}HEAD\t`))
    ?.split("\t")[2];
  const defaultBranch = defaultTarget?.startsWith(defaultPrefix)
    ? defaultTarget.slice(defaultPrefix.length)
    : null;
  const snapshot = parseGitRefsSnapshotRows({
    stdout: refs.stdout,
    defaultBranch,
    defaultRemoteName,
    remoteNames: parseRemoteNames(remote.stdout),
  });
  const currentName = trimAsciiWhitespace(current.stdout);
  const local = snapshot.localBranches.map((ref) =>
    ref.name === currentName
      ? { ...ref, current: true, worktreePath: workspace.workspaceRoot }
      : ref,
  );
  return {
    ...pageGitRefs(input, local, snapshot.remoteBranches),
    isRepo: true,
    isAtRepositoryRoot: input.cwd === workspace.workspaceRoot,
    hasPrimaryRemote: remoteNames.length > 0,
  } satisfies VcsListRefsResult;
});

export const switchGuestGitRef = Effect.fn("switchGuestGitRef")(function* (
  workspace: ManagedGuestWorkspace.GuestWorkspace,
  input: VcsSwitchRefInput,
) {
  const operation = "switchGuestGitRef";
  const run = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    guestGit(workspace, operation, { args, allowNonZeroExit });
  yield* refuseOptionLikeRefName(operation, input.cwd, input.refName);
  const [local, remote] = yield* Effect.all(
    [
      run(["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`], true),
      run(["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`], true),
    ],
    { concurrency: 2 },
  );
  let args = ["checkout", input.refName, "--"];
  if (local.code !== 0 && remote.code === 0) {
    const remoteRef = `refs/remotes/${input.refName}`;
    const tracking = yield* run([
      "for-each-ref",
      "--format=%(refname:lstrip=2)%09%(upstream)",
      "refs/heads",
    ]);
    const trackedBranch = tracking.stdout
      .split("\n")
      .map((row) => row.split("\t"))
      .find(([, upstream]) => upstream === remoteRef)?.[0];
    args =
      trackedBranch === undefined
        ? ["checkout", "--track", remoteRef, "--"]
        : ["checkout", trackedBranch, "--"];
  }
  yield* guestGit(workspace, operation, { args, timeoutMs: 120_000 });
  return { refName: yield* readGuestGitCurrentBranch(workspace) };
});

export const readGuestGitCurrentBranch = Effect.fn("readGuestGitCurrentBranch")(function* (
  workspace: ManagedGuestWorkspace.GuestWorkspace,
) {
  const branch = yield* guestGit(workspace, "readGuestGitCurrentBranch", {
    args: ["branch", "--show-current"],
  });
  return trimAsciiWhitespace(branch.stdout) || null;
});

export const listGuestGitLocalBranchNames = Effect.fn("listGuestGitLocalBranchNames")(function* (
  workspace: ManagedGuestWorkspace.GuestWorkspace,
) {
  const branches = yield* guestGit(workspace, "listGuestGitLocalBranchNames", {
    args: ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
  });
  return branches.stdout.split("\n").filter(Boolean);
});

export const createGuestGitRef = Effect.fn("createGuestGitRef")(function* (
  workspace: ManagedGuestWorkspace.GuestWorkspace,
  input: VcsCreateRefInput,
  startCommit?: string,
) {
  yield* refuseOptionLikeRefName("createGuestGitRef", input.cwd, input.refName);
  const args = ["branch", "--", input.refName, ...(startCommit === undefined ? [] : [startCommit])];
  yield* guestGit(workspace, "createGuestGitRef", { args });
  if (input.switchRef) yield* switchGuestGitRef(workspace, input);
  return { refName: input.refName };
});
