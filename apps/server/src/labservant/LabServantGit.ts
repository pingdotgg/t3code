import {
  type LabServantBranch,
  type LabServantCommandError,
  type LabServantCommit,
  type LabServantFileChange,
  type LabServantGitSummary,
  LabServantRefusal,
  type LabServantRefusalReason,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { shorten, stripAnsi } from "./lib/redaction.ts";

type GitError = LabServantCommandError | LabServantRefusal;

/** Files under vendor/ that composer rewrites although they are committed. */
const SOURCE_ARTIFACTS: ReadonlyArray<string> = [
  "vendor/composer/autoload_classmap.php",
  "vendor/composer/autoload_files.php",
  "vendor/composer/autoload_static.php",
  "vendor/composer/installed.php",
  "vendor/pest-plugins.json",
];

/** Shared with source updates: work that reads or moves the source checkout waits for them. */
const SOURCE_LOCK = "source-checkout";

/**
 * A refusal that keeps LS Manager's specific wording, which job errors and the CLI
 * show. Over the wire only `reason` survives, so the client shows the fixed message.
 */
export class LabServantDetailedRefusal extends LabServantRefusal {
  declare readonly detail: string;
  static withDetail(
    reason: LabServantRefusalReason,
    detail: string,
    environmentName?: string,
  ): LabServantDetailedRefusal {
    const refusal = new LabServantDetailedRefusal({
      reason,
      ...(environmentName === undefined ? {} : { environmentName }),
    });
    return Object.assign(refusal, { detail });
  }
  override get message(): string {
    return this.detail;
  }
}

/** A command's message plus its redacted output, for errors that quote Git. */
const describeError = (error: GitError): string =>
  error._tag === "LabServantCommandError" && error.output !== ""
    ? `${error.message}: ${shorten(stripAnsi(error.output).trim(), 1200)}`
    : stripAnsi(error.message);

export interface GitSnapshot {
  readonly source: LabServantGitSummary;
  readonly environments: Readonly<Record<string, LabServantGitSummary>>;
  readonly master: string | null;
  readonly checkedAt: string | null;
  readonly remoteError: string | null;
}

/** Git in the source checkout and the environment checkouts. Port of LS Manager's `git.ts`. */
export class LabServantGit extends Context.Service<
  LabServantGit,
  {
    /** Branch, head, changes and ahead/behind; failures land in `error`, never the channel. */
    readonly inspect: (path: string) => Effect.Effect<LabServantGitSummary>;
    /** Every ready environment and the source; `remote` also fetches master first. */
    readonly snapshot: (options?: {
      readonly remote?: boolean;
    }) => Effect.Effect<GitSnapshot, LabServantRefusal>;
    readonly headOf: (path: string) => Effect.Effect<string, GitError>;
    /** The checked-out branch, or null for a detached HEAD. */
    readonly currentBranch: (path: string) => Effect.Effect<string | null, GitError>;
    /** Files changed between two commits. */
    readonly changedBetween: (
      path: string,
      from: string,
      to: string,
    ) => Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Restores composer-generated vendor files that differ from HEAD; returns them. */
    readonly restoreGenerated: (path: string) => Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Tracked files with uncommitted changes, after restoring composer-generated ones. */
    readonly trackedChanges: (path: string) => Effect.Effect<ReadonlyArray<string>, GitError>;
    readonly commits: (
      path: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<LabServantCommit>, GitError>;
    /** Changed and untracked files, at most 300. */
    readonly changes: (
      path: string,
    ) => Effect.Effect<ReadonlyArray<LabServantFileChange>, GitError>;
    /** Remote branches, newest first, at most 50. */
    readonly branches: (options: {
      readonly search?: string;
      readonly refresh?: boolean;
    }) => Effect.Effect<
      { readonly branches: ReadonlyArray<LabServantBranch>; readonly fetchedAt: string | null },
      GitError
    >;
    /** Clones the source checkout into `target` on `branch` for a new environment. */
    readonly clone: (input: {
      readonly source: string;
      readonly target: string;
      readonly branch: string;
      readonly log: (line: string) => Effect.Effect<void>;
    }) => Effect.Effect<void, GitError>;
    readonly fetch: (path: string) => Effect.Effect<string, GitError>;
    /** Fast-forwards the branch to its upstream; refuses a branch without one. */
    readonly pull: (path: string) => Effect.Effect<string, GitError>;
    /** Merges master; a conflict is aborted and refused. */
    readonly mergeMaster: (path: string) => Effect.Effect<string, GitError>;
    readonly switchBranch: (
      path: string,
      branch: string,
      options?: { readonly create?: boolean; readonly from?: string },
    ) => Effect.Effect<void, GitError>;
    /** The full SHA a reference names as a commit, or null. Never reads it as an option. */
    readonly resolveCommit: (path: string, reference: string) => Effect.Effect<string | null>;
    /**
     * The commit to check out for a reference: a local branch first (a worktree of this
     * clone may hold it, with commits not pushed yet), then the branch on GitHub, then
     * the reference as a commit.
     */
    readonly resolveCheckout: (
      path: string,
      reference: string,
    ) => Effect.Effect<{ readonly sha: string; readonly from: string }, LabServantRefusal>;
    /** Checks a commit out without a branch, so a branch held by a worktree stays there. */
    readonly checkoutDetached: (path: string, commit: string) => Effect.Effect<void, GitError>;
    readonly checkoutMaster: (path: string) => Effect.Effect<void, GitError>;
    /** True when the files under database/migrations differ between two commits. */
    readonly migrationsDiffer: (
      path: string,
      from: string,
      to: string,
    ) => Effect.Effect<boolean, GitError>;
  }
>()("t3/labservant/LabServantGit") {}

const REMOTE_EVERY_MS = 120_000;
const BRANCH_CACHE_MS = 60_000;
const BRANCH_LIMIT = 50;
const INSPECT_CONCURRENCY = 4;
const SHA = /^[0-9a-f]{40,64}$/;
const REMOTE_ERROR =
  "Remote refresh failed. Check network/Git access; counts use the last successful fetch.";
const UNREADABLE: LabServantGitSummary = {
  branch: null,
  head: "",
  changedFiles: 0,
  ahead: null,
  behind: null,
  error: "Checkout Git status could not be read.",
};

const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");
/** The path of a `git status --porcelain=v1` line. */
const statusPath = (line: string) => /^\s*\S{1,2}\s+(.+)$/.exec(line)?.[1] ?? line.trim();

const make = Effect.gen(function* () {
  const exec = yield* LabServantExec.LabServantExec;
  const core = yield* LabServantCore.LabServantCore;
  const store = yield* LabServantStore.LabServantStore;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const pathService = yield* Path.Path;
  const snapshotLock = yield* Semaphore.make(1);

  let master: string | null = null;
  let checkedAt: { readonly iso: string; readonly millis: number } | null = null;
  let remoteError: string | null = null;
  let branchCache: { readonly at: number; readonly value: ReadonlyArray<LabServantBranch> } | null =
    null;
  let branchesFetchedAt: string | null = null;

  const git = (args: ReadonlyArray<string>, cwd: string, env: Record<string, string> = {}) =>
    exec
      .run(["git", ...args], {
        cwd,
        env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
        // Clones and fetches of a large repository can take minutes on a busy disk.
        timeout: args[0] === "clone" || args[0] === "fetch" ? "15 minutes" : "2 minutes",
      })
      .pipe(Effect.map((output) => output.trimEnd()));

  const refuse = (reason: LabServantRefusalReason, detail: string) =>
    Effect.fail(LabServantDetailedRefusal.withDetail(reason, detail));

  const sourcePath = core.context.pipe(Effect.map((context) => context.sourcePath));
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const headOf = Effect.fn("LabServantGit.headOf")(function* (path: string) {
    return yield* git(["rev-parse", "HEAD"], path);
  });

  const currentBranch = Effect.fn("LabServantGit.currentBranch")(function* (path: string) {
    const branch = (yield* git(["branch", "--show-current"], path)).trim();
    return branch === "" ? null : branch;
  });

  /** Behind/ahead of `base...head`, using the source's full graph plus this checkout's own commits. */
  const compare = Effect.fn("LabServantGit.compare")(function* (
    path: string,
    base: string,
    head: string,
  ) {
    const source = yield* sourcePath;
    const [objects, sourceObjects] = yield* Effect.all(
      [
        git(["rev-parse", "--git-path", "objects"], path),
        git(["rev-parse", "--git-path", "objects"], source),
      ],
      { concurrency: 2 },
    );
    const counts = yield* git(
      ["rev-list", "--left-right", "--count", `${base}...${head}`],
      source,
      {
        GIT_OBJECT_DIRECTORY: pathService.resolve(path, objects),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: pathService.resolve(source, sourceObjects),
        GIT_NO_REPLACE_OBJECTS: "1",
      },
    );
    const [behind, ahead] = counts.split(/\s+/).map(Number);
    if (!Number.isInteger(behind) || !Number.isInteger(ahead))
      return yield* refuse("invalid-input", "History is incomplete.");
    return { behind: behind!, ahead: ahead! };
  });

  const upstreamCounts = (path: string) =>
    git(["rev-list", "--left-right", "--count", "@{u}...HEAD"], path).pipe(
      Effect.map((counts) => {
        const [behind, ahead] = counts.split(/\s+/).map(Number);
        return Number.isInteger(behind) && Number.isInteger(ahead)
          ? { ahead: ahead!, behind: behind! }
          : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );

  const inspect = Effect.fn("LabServantGit.inspect")(function* (path: string) {
    return yield* Effect.gen(function* () {
      const [branch, head, status] = yield* Effect.all(
        [
          currentBranch(path),
          headOf(path),
          git(["status", "--porcelain", "--untracked-files=normal"], path),
        ],
        { concurrency: "unbounded" },
      );
      const upstream = branch === null ? undefined : yield* upstreamCounts(path);
      const counts =
        master === null
          ? undefined
          : yield* compare(path, master, head).pipe(Effect.orElseSucceed(() => undefined));
      return {
        branch,
        head,
        changedFiles: lines(status).length,
        ahead: counts?.ahead ?? null,
        behind: counts?.behind ?? null,
        ...(upstream === undefined ? {} : { upstream }),
      } satisfies LabServantGitSummary;
    }).pipe(Effect.orElseSucceed(() => UNREADABLE));
  });

  const fetchMaster = Effect.fn("LabServantGit.fetchMaster")(function* () {
    const source = yield* sourcePath;
    yield* jobs.lock(
      SOURCE_LOCK,
      1,
      git(
        ["fetch", "--no-tags", "origin", "+refs/heads/master:refs/remotes/origin/master"],
        source,
      ),
    );
    master = yield* git(["rev-parse", "refs/remotes/origin/master"], source);
    checkedAt = { iso: yield* nowIso, millis: yield* Clock.currentTimeMillis };
    remoteError = null;
  });

  const collect = Effect.fn("LabServantGit.collect")(function* (remote: boolean) {
    const now = yield* Clock.currentTimeMillis;
    if (remote || checkedAt === null || now - checkedAt.millis > REMOTE_EVERY_MS) {
      yield* fetchMaster().pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (remote) branchCache = null;
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            remoteError = REMOTE_ERROR;
          }),
        ),
      );
    }
    const source = yield* inspect(yield* sourcePath);
    const state = yield* store.read;
    const ready = state.environments.filter(
      (env) => env.status !== "creating" && env.status !== "removing" && env.status !== "removed",
    );
    const inspected = yield* Effect.forEach(
      ready,
      (env) => inspect(env.path).pipe(Effect.map((summary) => [env.id, summary] as const)),
      { concurrency: INSPECT_CONCURRENCY },
    );
    return {
      source,
      environments: Object.fromEntries(inspected),
      master,
      checkedAt: checkedAt?.iso ?? null,
      remoteError,
    } satisfies GitSnapshot;
  });

  const snapshot = Effect.fn("LabServantGit.snapshot")(function* (
    options: { readonly remote?: boolean } = {},
  ) {
    return yield* snapshotLock.withPermits(1)(collect(options.remote === true));
  });

  const restoreGenerated = Effect.fn("LabServantGit.restoreGenerated")(function* (path: string) {
    const status = yield* git(
      ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--", ...SOURCE_ARTIFACTS],
      path,
    );
    const changed = status
      .split("\0")
      .map((entry) => /^ ?M (.+)$/.exec(entry)?.[1])
      .filter((file): file is string => file !== undefined && SOURCE_ARTIFACTS.includes(file));
    if (changed.length > 0)
      yield* git(["restore", "--source=HEAD", "--worktree", "--", ...changed], path);
    return changed;
  });

  const trackedChanges = Effect.fn("LabServantGit.trackedChanges")(function* (path: string) {
    yield* restoreGenerated(path);
    return lines(yield* git(["status", "--porcelain=v1", "--untracked-files=no"], path)).map(
      statusPath,
    );
  });

  const commits = Effect.fn("LabServantGit.commits")(function* (path: string, limit: number) {
    const output = yield* git(["log", `-${limit}`, "--format=%H%x09%cI%x09%an%x09%s"], path);
    return lines(output).map((line) => {
      const [hash, date, author, ...subject] = line.split("\t");
      return { hash: hash!, date: date!, author: author!, subject: subject.join("\t") };
    });
  });

  const changes = Effect.fn("LabServantGit.changes")(function* (path: string) {
    const output = yield* git(["status", "--porcelain=v1", "--untracked-files=normal"], path);
    return lines(output)
      .slice(0, 300)
      .map((line) => ({ status: line.slice(0, 2).trim() || "?", path: line.slice(3) }));
  });

  const listBranches = Effect.fn("LabServantGit.listBranches")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (branchCache !== null && now - branchCache.at < BRANCH_CACHE_MS) return branchCache.value;
    const output = yield* git(
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--count=400",
        "--format=%(refname:short)%09%(committerdate:iso8601-strict)%09%(authorname)%09%(subject)",
        "refs/remotes/origin",
      ],
      yield* sourcePath,
    );
    const value = lines(output)
      .map((line) => {
        const [ref, date, author, ...subject] = line.split("\t");
        return {
          name: ref!.replace(/^origin\//, ""),
          date: date!,
          author: author ?? "",
          subject: subject.join("\t"),
        };
      })
      .filter((branch) => branch.name !== "HEAD" && branch.name !== "origin");
    branchCache = { at: now, value };
    return value;
  });

  const branches = Effect.fn("LabServantGit.branches")(function* (options: {
    readonly search?: string;
    readonly refresh?: boolean;
  }) {
    if (options.refresh === true) {
      const source = yield* sourcePath;
      yield* jobs.lock(SOURCE_LOCK, 1, git(["fetch", "--no-tags", "--prune", "origin"], source));
      branchCache = null;
      branchesFetchedAt = yield* nowIso;
    }
    const search = options.search?.trim().toLowerCase() ?? "";
    const all = yield* listBranches();
    return {
      branches: (search === ""
        ? all
        : all.filter((branch) => branch.name.toLowerCase().includes(search))
      ).slice(0, BRANCH_LIMIT),
      fetchedAt: branchesFetchedAt,
    };
  });

  /** Switches to a remote branch with tracking, or creates a new branch from the current HEAD. */
  const checkoutBranch = Effect.fn("LabServantGit.checkoutBranch")(function* (
    path: string,
    branch: string,
  ) {
    const local = yield* git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], path);
    if (local.trim() !== "") {
      yield* git(["switch", branch], path);
      return;
    }
    const remote = yield* git(
      ["for-each-ref", "--format=%(refname)", `refs/remotes/origin/${branch}`],
      path,
    );
    if (remote.split("\n").includes(`refs/remotes/origin/${branch}`))
      yield* git(["switch", "--track", "-c", branch, `origin/${branch}`], path);
    else yield* git(["switch", "--no-track", "-c", branch], path);
  });

  /** The steps that read the source checkout; returns its origin URL. */
  const cloneFromSource = Effect.fn("LabServantGit.cloneFromSource")(function* (
    source: string,
    target: string,
    branch: string,
    log: (line: string) => Effect.Effect<void>,
  ) {
    yield* git(["check-ref-format", "--branch", branch], source).pipe(
      Effect.catchTags({
        LabServantCommandError: () =>
          Effect.fail(new LabServantRefusal({ reason: "invalid-branch" })),
      }),
    );
    if ((yield* currentBranch(source)) !== "master")
      return yield* refuse("dirty-checkout", "The source must stay on master before cloning.");
    if ((yield* git(["status", "--porcelain", "--untracked-files=normal"], source)).trim() !== "")
      return yield* refuse(
        "dirty-checkout",
        "The source has local changes. Keep or commit them before cloning.",
      );
    if ((yield* git(["rev-parse", "--is-shallow-repository"], source)).trim() === "true")
      return yield* refuse(
        "source-not-ready",
        "The source history is incomplete. Unshallow the source before cloning.",
      );
    const remote = (yield* git(["remote", "get-url", "origin"], source)).trim();
    yield* log("Cloning the local source repository…\n");
    yield* git(
      [
        "clone",
        "--local",
        "--no-hardlinks",
        "--reject-shallow",
        "--single-branch",
        "--branch",
        "master",
        "--",
        source,
        target,
      ],
      source,
    );
    yield* log("Copying branch references from the source…\n");
    yield* git(
      ["fetch", "--no-tags", source, "+refs/remotes/origin/*:refs/remotes/origin/*"],
      target,
    ).pipe(Effect.ignore);
    return remote;
  });

  /**
   * A standalone checkout whose full history also works in IDEs. Branch refs come from
   * the local source first, so only master and the chosen branch are fetched from GitHub.
   */
  const clone = Effect.fn("LabServantGit.clone")(function* (input: {
    readonly source: string;
    readonly target: string;
    readonly branch: string;
    readonly log: (line: string) => Effect.Effect<void>;
  }) {
    const { source, target, branch, log } = input;
    const remote = yield* jobs.lock(SOURCE_LOCK, 1, cloneFromSource(source, target, branch, log));
    yield* git(["remote", "set-url", "origin", remote], target);
    yield* git(
      ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      target,
    );
    yield* log("Fetching master from GitHub…\n");
    yield* git(
      ["fetch", "--no-tags", "origin", "+refs/heads/master:refs/remotes/origin/master"],
      target,
    );
    if (branch !== "master") {
      yield* log(`Fetching ${branch} from GitHub…\n`);
      // A branch that does not exist on GitHub yet is created locally below.
      yield* git(
        ["fetch", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
        target,
      ).pipe(Effect.ignore);
    }
    // Refuse unpublished source commits, even if a merge could fast-forward.
    const ahead = Number(
      (yield* git(["rev-list", "--count", "origin/master..HEAD"], target)).trim(),
    );
    if (!Number.isInteger(ahead) || ahead !== 0)
      return yield* refuse(
        "dirty-checkout",
        "Source master has unpublished commits. Resolve them before cloning; no reset or push was performed.",
      );
    yield* git(["merge", "--ff-only", "--no-edit", "origin/master"], target);
    if (branch !== "master") yield* checkoutBranch(target, branch);
  });

  const fetch = Effect.fn("LabServantGit.fetch")(function* (path: string) {
    return yield* git(["fetch", "--prune", "origin"], path);
  });

  const pull = Effect.fn("LabServantGit.pull")(function* (path: string) {
    const branch = yield* currentBranch(path);
    if (branch === null) return yield* refuse("invalid-branch", "The checkout is not on a branch.");
    yield* git(["fetch", "origin"], path);
    yield* git(["rev-parse", "--abbrev-ref", "@{u}"], path).pipe(
      Effect.catchTags({
        LabServantCommandError: () =>
          refuse(
            "invalid-branch",
            `${branch} has no upstream branch on GitHub yet; nothing to pull.`,
          ),
      }),
    );
    return yield* git(["merge", "--ff-only", "@{u}"], path);
  });

  const assertNoTrackedChanges = (path: string, detail: string) =>
    restoreGenerated(path).pipe(
      Effect.andThen(git(["status", "--porcelain", "--untracked-files=no"], path)),
      Effect.flatMap((status) =>
        status.trim() === "" ? Effect.void : refuse("dirty-checkout", detail),
      ),
    );

  const mergeMaster = Effect.fn("LabServantGit.mergeMaster")(function* (path: string) {
    yield* assertNoTrackedChanges(path, "Commit or stash your changes before merging master.");
    yield* git(["fetch", "origin", "master"], path);
    return yield* git(["merge", "--no-edit", "origin/master"], path).pipe(
      Effect.catchTags({
        LabServantCommandError: (error) =>
          git(["merge", "--abort"], path).pipe(
            Effect.ignore,
            Effect.andThen(
              refuse(
                "dirty-checkout",
                `Merging master stopped on conflicts and was aborted; your branch is unchanged. ${describeError(error)}`,
              ),
            ),
          ),
      }),
    );
  });

  const switchBranch = Effect.fn("LabServantGit.switchBranch")(function* (
    path: string,
    branch: string,
    options: { readonly create?: boolean; readonly from?: string } = {},
  ) {
    yield* assertNoTrackedChanges(
      path,
      "This checkout has uncommitted changes. Commit or stash them before switching branches.",
    );
    yield* git(["fetch", "--prune", "origin"], path);
    if (options.create === true) {
      const exists = yield* git(
        [
          "for-each-ref",
          "--format=%(refname)",
          `refs/heads/${branch}`,
          `refs/remotes/origin/${branch}`,
        ],
        path,
      );
      if (exists.trim() !== "")
        return yield* refuse(
          "invalid-branch",
          `Branch ${branch} already exists. Switch to it instead.`,
        );
      yield* git(["switch", "--no-track", "-c", branch, options.from ?? "origin/master"], path);
    } else yield* checkoutBranch(path, branch);
  });

  const resolveCommit = Effect.fn("LabServantGit.resolveCommit")(function* (
    path: string,
    reference: string,
  ) {
    const sha = yield* git(
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${reference}^{commit}`],
      path,
    ).pipe(Effect.orElseSucceed(() => ""));
    return SHA.test(sha.trim()) ? sha.trim() : null;
  });

  const resolveCheckout = Effect.fn("LabServantGit.resolveCheckout")(function* (
    path: string,
    reference: string,
  ) {
    const candidates: ReadonlyArray<readonly [string, string]> = [
      [`refs/heads/${reference}`, `local branch ${reference}`],
      [`refs/remotes/origin/${reference}`, `origin/${reference}`],
      [reference, `commit ${reference}`],
    ];
    for (const [name, from] of candidates) {
      const sha = yield* resolveCommit(path, name);
      if (sha !== null) return { sha, from };
    }
    return yield* refuse(
      "not-found",
      `${reference} is not a branch or commit in this checkout. Fetch first, or check the name.`,
    );
  });

  const checkoutDetached = Effect.fn("LabServantGit.checkoutDetached")(function* (
    path: string,
    commit: string,
  ) {
    yield* git(["switch", "--detach", commit], path);
  });

  const checkoutMaster = Effect.fn("LabServantGit.checkoutMaster")(function* (path: string) {
    yield* git(["switch", "master"], path);
  });

  const migrationsDiffer = Effect.fn("LabServantGit.migrationsDiffer")(function* (
    path: string,
    from: string,
    to: string,
  ) {
    if (from === to) return false;
    const output = yield* git(["diff", "--name-only", from, to, "--", "database/migrations"], path);
    return output.trim() !== "";
  });

  const changedBetween = Effect.fn("LabServantGit.changedBetween")(function* (
    path: string,
    from: string,
    to: string,
  ) {
    if (from === to) return [];
    return lines(yield* git(["diff", "--name-only", from, to], path));
  });

  return LabServantGit.of({
    inspect,
    snapshot,
    headOf,
    currentBranch,
    changedBetween,
    restoreGenerated,
    trackedChanges,
    commits,
    changes,
    branches,
    clone,
    fetch,
    pull,
    mergeMaster,
    switchBranch,
    resolveCommit,
    resolveCheckout,
    checkoutDetached,
    checkoutMaster,
    migrationsDiffer,
  });
});

export const layer = Layer.effect(LabServantGit, make);
