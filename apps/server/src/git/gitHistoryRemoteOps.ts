import {
  GitHistoryError,
  type GitConsoleEntry,
  type GitHistoryMutationAction,
  type GitHistoryMutationResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { redactGitConsoleArgs, redactGitConsoleText } from "./gitHistoryParsing.ts";
import { readConfiguredRemotes } from "./gitHistoryReads.ts";

const isPushHooksUnapproved = Schema.is(GitVcsDriver.PushHooksUnapprovedError);

export function summarizeFailure(entry: GitConsoleEntry, fallback: string): string {
  const text = (entry.stderr || entry.stdout).trim();
  if (!text) return fallback;
  const firstMeaningful =
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? fallback;
  return firstMeaningful.slice(0, 400);
}

export const runLoggedGit = Effect.fn("GitHistory.runLoggedGit")(function* (
  cwd: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const startedAt = yield* Clock.currentTimeMillis;
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  const result = yield* git
    .execute({
      operation: "GitHistory.mutate",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: options?.timeoutMs ?? 60_000,
      maxOutputBytes: 64 * 1024,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
    })
    .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
  const finishedAt = yield* Clock.currentTimeMillis;
  const entry: GitConsoleEntry = {
    timestamp,
    command: ["git", ...redactGitConsoleArgs(args)],
    cwd,
    durationMs: Math.max(0, finishedAt - startedAt),
    exitCode: Number(result.exitCode),
    stdout: redactGitConsoleText(result.stdout),
    stderr: redactGitConsoleText(result.stderr),
  };
  return { ok: result.exitCode === 0, entry, stdout: result.stdout };
});

const assertConfiguredRemote = Effect.fn("GitHistory.assertConfiguredRemote")(function* (
  root: string,
  remote: string,
) {
  const configured = yield* readConfiguredRemotes(root);
  if (!configured.has(remote)) {
    return yield* new GitHistoryError({ reason: "invalidRemote" });
  }
});

function formatUnapprovedHooksResult(
  hooks: {
    readonly files: readonly string[];
    readonly commands: readonly { readonly name: string; readonly command: string }[];
    readonly digest: string;
  },
  entries: readonly GitConsoleEntry[],
): GitHistoryMutationResult {
  return {
    status: "push_hooks_unapproved",
    message: "Repository push hooks require confirmation before pushing.",
    unapprovedPushHooks: {
      files: [...hooks.files],
      commands: hooks.commands.map((item) => ({ name: item.name, command: item.command })),
      digest: hooks.digest,
    },
    consoleEntries: [...entries],
  };
}

const runPushCommand = Effect.fn("GitHistory.runPushCommand")(function* (
  root: string,
  args: readonly string[],
  approvedDigest: string | null | undefined,
  entries: GitConsoleEntry[],
  messages: { readonly ok: string; readonly fail: string },
): Effect.fn.Return<GitHistoryMutationResult, GitHistoryError, GitVcsDriver.GitVcsDriver> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  if (approvedDigest === undefined) {
    const precheck = yield* git
      .pushHooks(root)
      .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
    if (precheck !== null) return formatUnapprovedHooksResult(precheck, entries);
  }
  const hooksPolicy: GitVcsDriver.RepositoryHooksPolicy =
    approvedDigest === null
      ? { _tag: "none" }
      : { _tag: "approved-push", digest: approvedDigest ?? null };
  const startedAt = yield* Clock.currentTimeMillis;
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  const outcome = yield* git
    .execute({
      operation: "GitHistory.push",
      cwd: root,
      args,
      allowNonZeroExit: true,
      timeoutMs: 120_000,
      maxOutputBytes: 64 * 1024,
      pushes: true,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
    })
    .pipe(
      Effect.provideService(GitVcsDriver.RepositoryHooks, hooksPolicy),
      Effect.map((res) => ({ kind: "executed" as const, res })),
      Effect.catchTags({
        GitCommandError: (err) =>
          isPushHooksUnapproved(err.cause)
            ? Effect.succeed({ kind: "unapproved" as const, hooks: err.cause })
            : Effect.fail(GitHistoryError.fromCause("git", err)),
      }),
    );

  if (outcome.kind === "unapproved") {
    return formatUnapprovedHooksResult(outcome.hooks, entries);
  }
  const finishedAt = yield* Clock.currentTimeMillis;
  const entry: GitConsoleEntry = {
    timestamp,
    command: ["git", ...redactGitConsoleArgs(args)],
    cwd: root,
    durationMs: Math.max(0, finishedAt - startedAt),
    exitCode: Number(outcome.res.exitCode),
    stdout: redactGitConsoleText(outcome.res.stdout),
    stderr: redactGitConsoleText(outcome.res.stderr),
  };
  entries.push(entry);
  const ok = outcome.res.exitCode === 0;
  return {
    status: ok ? "ok" : "failed",
    message: ok ? messages.ok : summarizeFailure(entry, messages.fail),
    consoleEntries: entries,
  };
});

export const runPushStep = Effect.fn("GitHistory.runPushStep")(function* (
  root: string,
  input: Extract<GitHistoryMutationAction, { kind: "push" }>,
  entries: GitConsoleEntry[],
) {
  const headRes = yield* runLoggedGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const targetBranch = input.branch ?? (headRes.ok ? headRes.stdout.trim() : "");
  const upstreamRes = targetBranch
    ? yield* runLoggedGit(root, [
        "rev-parse",
        "--abbrev-ref",
        "--symbolic-full-name",
        `${targetBranch}@{upstream}`,
      ])
    : { ok: false, stdout: "" };
  const upstreamText = upstreamRes.ok ? upstreamRes.stdout.trim() : "";
  const slash = upstreamText.indexOf("/");
  const upstreamRemote = slash > 0 ? upstreamText.slice(0, slash) : null;
  const upstreamBranch = slash > 0 ? upstreamText.slice(slash + 1) : null;
  const remote = input.remote ?? upstreamRemote ?? "origin";
  yield* assertConfiguredRemote(root, remote);

  const args = ["push"];
  if (input.forceWithLease) args.push("--force-with-lease");
  if (input.setUpstream || (!upstreamRes.ok && targetBranch)) {
    args.push("-u", "--", remote, targetBranch);
  } else if (input.branch) {
    args.push("--", remote, `${input.branch}:${upstreamBranch ?? input.branch}`);
  } else if (input.remote) {
    args.push("--", input.remote, ...(targetBranch ? [targetBranch] : []));
  }
  return yield* runPushCommand(root, args, input.approvedPushHooksDigest, entries, {
    ok: "Push completed.",
    fail: "Push failed.",
  });
});

export const runPullStep = Effect.fn("GitHistory.runPullStep")(function* (
  root: string,
  action: Extract<GitHistoryMutationAction, { kind: "pull" }>,
  entries: GitConsoleEntry[],
) {
  if (action.remote) {
    yield* assertConfiguredRemote(root, action.remote);
  }
  const headBranch = yield* runLoggedGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const current = headBranch.ok ? headBranch.stdout.trim() : null;
  const args =
    action.branch && action.remote && current !== action.branch
      ? ["fetch", "--", action.remote, `${action.branch}:${action.branch}`]
      : [
          "pull",
          ...(action.remote
            ? ["--", action.remote, ...(action.branch ? [action.branch] : [])]
            : []),
        ];
  const res = yield* runLoggedGit(root, args);
  entries.push(res.entry);
  return {
    status: res.ok ? ("ok" as const) : ("failed" as const),
    message: res.ok ? "Pull completed." : summarizeFailure(res.entry, "Pull failed."),
    consoleEntries: entries,
  };
});

export const runDeleteRemoteRef = Effect.fn("GitHistory.runDeleteRemoteRef")(function* (
  root: string,
  action: Extract<GitHistoryMutationAction, { kind: "deleteRef" }>,
  entries: GitConsoleEntry[],
) {
  const slash = action.name.indexOf("/");
  const remote = action.remote ?? (slash > 0 ? action.name.slice(0, slash) : "origin");
  const remoteBranch = action.remote
    ? action.name
    : slash > 0
      ? action.name.slice(slash + 1)
      : action.name;
  if (!remoteBranch || remoteBranch.startsWith("-")) {
    return yield* new GitHistoryError({ reason: "invalidRemote" });
  }
  yield* assertConfiguredRemote(root, remote);
  return yield* runPushCommand(
    root,
    ["push", "--delete", "--", remote, remoteBranch],
    action.approvedPushHooksDigest,
    entries,
    {
      ok: `Deleted remote branch ${remote}/${remoteBranch}.`,
      fail: "Could not delete remote branch.",
    },
  );
});
