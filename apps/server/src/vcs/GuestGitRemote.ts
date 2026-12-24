import {
  GitCommandError,
  type GitRunStackedActionResult,
  type VcsPullResult,
} from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";

import type { GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";
import { guestGit } from "./GuestGitActions.ts";

const relayUrls = {
  fetch: "http://192.0.2.1:8181/repository.git",
  push: "http://192.0.2.1:8182/repository.git",
} as const;

const remote = "origin";
const heads = "refs/heads/";
const tracking = "refs/remotes/origin/";

const remoteGit = (workspace: GuestWorkspace, operation: keyof typeof relayUrls) => {
  const command = operation === "fetch" ? "git fetch" : "git push";
  const failure = (detail: string) =>
    new GitCommandError({ operation, command, cwd: workspace.workspaceRoot, detail });
  const git = (args: ReadonlyArray<string>, allowNonZeroExit = false, stdin?: string) =>
    guestGit(workspace, operation, {
      args: ["-C", "/workspace", ...args],
      allowNonZeroExit,
      ...(stdin === undefined ? {} : { stdin }),
    });
  const url = relayUrls[operation];
  const send = (args: ReadonlyArray<string>, refspec: string) =>
    guestGit(workspace, operation, {
      args: [
        "-C",
        "/workspace",
        "-c",
        "http.followRedirects=false",
        "-c",
        "http.proxy=",
        "-c",
        "http.extraHeader=",
        "-c",
        "credential.helper=",
        "-c",
        `http.${url}.followRedirects=false`,
        "-c",
        `http.${url}.proxy=`,
        "-c",
        `http.${url}.extraHeader=`,
        "-c",
        `credential.${url}.helper=`,
        ...args,
        "--",
        url,
        refspec,
      ],
      relay: operation,
      timeoutMs: 120_000,
    });
  return { failure, git, send };
};

const fetchArgs = [
  "fetch",
  "--no-tags",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--no-auto-maintenance",
];

const ensureOrigin = Effect.fn("GuestGitRemote.ensureOrigin")(function* ({
  git,
}: ReturnType<typeof remoteGit>) {
  const remotes = yield* git(["remote"]);
  if (!remotes.stdout.split("\n").includes(remote))
    yield* git(["remote", "add", "--", remote, relayUrls.fetch]);
});

export const fetchGuestGitRemote = Effect.fn("fetchGuestGitRemote")(function* (
  workspace: GuestWorkspace,
  input: { readonly remoteName: string; readonly refName?: string | undefined },
) {
  const relay = remoteGit(workspace, "fetch");
  const { failure, git, send } = relay;
  if (workspace.gitRelay?.fetch !== true)
    return yield* failure("Git fetch is not enabled for this managed workspace.");
  if (input.remoteName !== remote)
    return yield* failure("The managed Git relay only supports the origin remote.");
  const branch = input.refName;
  if (branch !== undefined) yield* git(["check-ref-format", `${heads}${branch}`]);
  yield* ensureOrigin(relay);
  const pattern = branch ?? "*";
  yield* send(
    [...fetchArgs, ...(branch === undefined ? ["--prune"] : [])],
    `+${heads}${pattern}:${tracking}${pattern}`,
  );
});

const readBranch = Effect.fn("GuestGitRemote.readBranch")(function* ({
  git,
  failure,
}: ReturnType<typeof remoteGit>) {
  const result = yield* git(["symbolic-ref", "--quiet", "HEAD"], true);
  const ref = result.stdout.trim();
  if (result.code !== 0 || !ref.startsWith(heads))
    return yield* failure("Check out a branch before using the managed Git relay.");
  return ref.slice(heads.length);
});

const readTrackingBranch = Effect.fn("GuestGitRemote.readTrackingBranch")(function* (
  { git, failure }: ReturnType<typeof remoteGit>,
  branch: string,
) {
  const [configuredRemote, merge] = yield* Effect.all([
    git(["config", "--local", "--null", "--get-all", `branch.${branch}.remote`], true),
    git(["config", "--local", "--null", "--get-all", `branch.${branch}.merge`], true),
  ]);
  if (configuredRemote.code === 1 && merge.code === 1) return null;
  if (configuredRemote.code !== 0 || configuredRemote.stdout !== `${remote}\0` || merge.code !== 0)
    return yield* failure("The checked-out branch must track a single branch on origin.");
  const [ref, end, ...rest] = merge.stdout.split("\0");
  if (!ref?.startsWith(heads) || end !== "" || rest.length !== 0)
    return yield* failure("The checked-out branch must track a single branch on origin.");
  yield* git(["check-ref-format", ref]);
  return ref.slice(heads.length);
});

export const pullGuestGitBranch = Effect.fn("pullGuestGitBranch")(function* (
  workspace: GuestWorkspace,
) {
  const relay = remoteGit(workspace, "fetch");
  const { failure, git, send } = relay;
  if (workspace.gitRelay?.fetch !== true)
    return yield* failure("Git fetch is not enabled for this managed workspace.");
  const branch = yield* readBranch(relay);
  const target = yield* readTrackingBranch(relay, branch);
  if (target === null)
    return yield* failure("Current branch has no upstream configured. Push with upstream first.");
  yield* ensureOrigin(relay);
  const before = yield* git(["rev-parse", "--verify", "HEAD"]);
  const trackingRef = `${tracking}${target}`;
  yield* send(fetchArgs, `+${heads}${target}:${trackingRef}`);
  const current = yield* git(["rev-parse", "--verify", "HEAD"]);
  if ((yield* readBranch(relay)) !== branch || current.stdout !== before.stdout)
    return yield* failure("The checked-out branch changed during fetch. Review it and retry.");
  yield* git(["-c", "merge.autoStash=false", "merge", "--ff-only", "--no-edit", "--", trackingRef]);
  const after = yield* git(["rev-parse", "--verify", "HEAD"]);
  return {
    status: before.stdout === after.stdout ? "skipped_up_to_date" : "pulled",
    refName: branch,
    upstreamRef: `${remote}/${target}`,
  } satisfies VcsPullResult;
});

export const pushGuestGitBranch = Effect.fn("pushGuestGitBranch")(function* (
  workspace: GuestWorkspace,
  expectedBranch: string,
) {
  const relay = remoteGit(workspace, "push");
  const { failure, git, send } = relay;
  if (workspace.gitRelay?.push !== true)
    return yield* failure("Git push is not enabled for this managed workspace.");
  const branch = yield* readBranch(relay);
  if (branch !== expectedBranch)
    return yield* failure("The checked-out branch changed before the push. Review it and retry.");
  const upstream = yield* readTrackingBranch(relay, branch);
  const target = upstream ?? branch;
  const ref = `${heads}${target}`;
  const source = yield* git(["rev-parse", "--verify", `${heads}${branch}^{commit}`]);
  const commit = source.stdout.trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
    return yield* failure("Git did not return a commit for the checked-out branch.");
  yield* ensureOrigin(relay);
  const trackingRef = `${tracking}${target}`;
  const setUpstream = upstream === null;
  const trackingConfig = setUpstream
    ? ["-c", `branch.${branch}.remote=${remote}`, "-c", `branch.${branch}.merge=${ref}`]
    : [];
  const configured = yield* git([
    ...trackingConfig,
    "for-each-ref",
    "--format=%(upstream)",
    "--",
    `${heads}${branch}`,
  ]);
  if (configured.stdout.trim() !== trackingRef)
    return yield* failure("Origin does not map the branch to the managed Git tracking ref.");
  // Check the write without exposing a tracking ref for a branch that has yet to be pushed.
  yield* git(
    ["update-ref", "--stdin"],
    false,
    `start\nupdate ${trackingRef} ${commit}\nprepare\nabort\n`,
  );
  const output = yield* send(
    ["push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no"],
    `${commit}:${ref}`,
  );
  yield* git(["update-ref", trackingRef, commit]);
  const upstreamBranch = `${remote}/${target}`;
  if (setUpstream) yield* git(["branch", `--set-upstream-to=${trackingRef}`, "--", branch]);
  return {
    status: output.stdout.split("\n").some((line) => line.startsWith("=\t"))
      ? "skipped_up_to_date"
      : "pushed",
    branch,
    upstreamBranch,
    setUpstream,
  } satisfies GitRunStackedActionResult["push"];
});
