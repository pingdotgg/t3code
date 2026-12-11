// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as VcsProcess from "../../vcs/VcsProcess.ts";

/** A bundle larger than one upload can carry is refused; push the branch first. */
export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024;

/** The work a thread hands off: its branch tip and the working tree on top of it. */
export interface HandoffPackage {
  /** The git bundle: commits not on any remote, plus the snapshot commit. */
  readonly bundlePath: string;
  readonly bundleBytes: number;
  /** The branch the work is on, or null for a detached checkout. */
  readonly branch: string | null;
  /** The branch tip. The thread's committed work ends here. */
  readonly tip: string;
  /** A commit on top of `tip` holding the working tree, untracked files included. */
  readonly snapshot: string;
  /** The remote commit the bundle builds on, for a peer to fetch when it lacks it. */
  readonly baseRemoteUrl: string | null;
  /** Nested repositories left out of the snapshot: repo-root relative, sorted, no trailing slash. */
  readonly leftOut: ReadonlyArray<string>;
}

/** `cwd` has no commit to hand off. */
export class HandoffNotARepositoryError extends Schema.TaggedError<HandoffNotARepositoryError>()(
  "HandoffNotARepositoryError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `${this.cwd} is not a git checkout with a commit.`;
  }
}

/** The unpushed work is more than one upload carries. */
export class HandoffTooLargeError extends Schema.TaggedError<HandoffTooLargeError>()(
  "HandoffTooLargeError",
  { bundleBytes: Schema.Number },
) {
  override get message(): string {
    return `The unpushed work is ${Math.ceil(this.bundleBytes / 1024 / 1024)} MiB, over the ${MAX_HANDOFF_BUNDLE_BYTES / 1024 / 1024} MiB a handoff carries. Push the branch, then hand off again.`;
  }
}

/** The checkout here lacks the commits the bundle builds on, even after fetching. */
export class HandoffMissingBaseError extends Schema.TaggedError<HandoffMissingBaseError>()(
  "HandoffMissingBaseError",
  {},
) {
  override get message(): string {
    return "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again.";
  }
}

/** The branch here has commits the handed-off work lacks. */
export class HandoffBranchDivergedError extends Schema.TaggedError<HandoffBranchDivergedError>()(
  "HandoffBranchDivergedError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} here has commits the handed-off work lacks. Reconcile the branches, then hand off again.`;
  }
}

/** The checkout a thread left is no longer as it was, so a return cannot update it in place. */
export class HandoffCheckoutChangedError extends Schema.TaggedError<HandoffCheckoutChangedError>()(
  "HandoffCheckoutChangedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `The checkout changed since the thread left it: ${this.reason}.`;
  }
}

/**
 * A git step failed, or left something other than what the handoff needs.
 * `step` says which; the git failure, when there is one, is the cause.
 */
export class HandoffGitStepError extends Schema.TaggedError<HandoffGitStepError>()(
  "HandoffGitStepError",
  {
    step: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? `git ${this.step} failed.`;
  }
}

export type HandoffGitError =
  | HandoffNotARepositoryError
  | HandoffTooLargeError
  | HandoffMissingBaseError
  | HandoffBranchDivergedError
  | HandoffGitStepError;

/**
 * Moves a thread's git work as one bundle: commits no remote has, plus a snapshot commit of
 * the working tree. Applying it touches only the checkout it creates, moves an existing
 * branch only forward, and undoes what it did when a step fails. When the branch here is
 * checked out at another commit or has commits of its own, the work lands on a fresh branch.
 */
export class HandoffGit extends Context.Service<
  HandoffGit,
  {
    /** Packages `cwd`'s branch and working tree into a bundle in `outDir`. */
    readonly pack: (input: {
      readonly cwd: string;
      readonly handoffId: string;
      readonly outDir: string;
    }) => Effect.Effect<HandoffPackage, HandoffGitError>;
    /**
     * What `pack` kept in `cwd`'s repository for this handoff: the snapshot of the checkout as
     * the thread left it, and its parent, the branch tip. Null once forgotten or never packed.
     */
    readonly departedAt: (input: {
      readonly cwd: string;
      readonly handoffId: string;
    }) => Effect.Effect<
      { readonly tip: string; readonly snapshot: string } | null,
      HandoffGitError
    >;
    /** Drops what `pack` kept for a handoff that will not return. */
    readonly forgetDeparture: (input: {
      readonly cwd: string;
      readonly handoffId: string;
    }) => Effect.Effect<void>;
    /**
     * Applies a package in `repoRoot`: a new worktree at `worktreePath` on its
     * branch, with the working tree as it was. Nothing is left behind on failure.
     * The result's `branch` is `<branch>-<handoffId prefix>` when the branch here can't take the work.
     */
    readonly apply: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly handoffId: string;
      readonly bundlePath: string;
      readonly branch: string | null;
      readonly tip: string;
      readonly snapshot: string;
    }) => Effect.Effect<
      /** `undo` takes the checkout and the branch change back out, for a caller that fails later. */
      { readonly branch: string | null; readonly undo: Effect.Effect<void> },
      HandoffGitError
    >;
    /**
     * Applies a package that came back to the checkout it left, instead of a new worktree.
     * Only a checkout still exactly as `pack` found it is updated; any other fails untouched.
     * `departureHandoffId` names the departure `pack` kept, which this consumes.
     */
    readonly applyInPlace: (input: {
      readonly worktreePath: string;
      readonly departureHandoffId: string;
      readonly handoffId: string;
      readonly bundlePath: string;
      readonly tip: string;
      readonly snapshot: string;
    }) => Effect.Effect<
      { readonly branch: string | null; readonly undo: Effect.Effect<void> },
      HandoffGitError | HandoffCheckoutChangedError
    >;
  }
>()("t3/peer/handoff/HandoffGit") {}

const CARRIED_DIRECTORIES: ReadonlyArray<string> = [
  ".claude/plans",
  ".claude/brainstorms",
  ".claude/docs",
];
const CARRIED_FILES: ReadonlyArray<string> = [".claude/work/CURRENT.md"];

/**
 * Git-ignored paths that travel with a thread: the dispatch documents its agent works from.
 * Everything else under `.claude/` is machine-local (sessions, locks, grants) and stays.
 * @public
 */
export const CARRIED_DOCUMENT_PATHS: ReadonlyArray<string> = [
  ...CARRIED_DIRECTORIES,
  ...CARRIED_FILES,
];

// Anchored, so a tracked `.claude/skills/` on the other side does not lose its new files.
const excludeLine = (carried: string) =>
  CARRIED_DIRECTORIES.includes(carried) ? `/${carried}/` : `/${carried}`;

const SLASH = "/".charCodeAt(0);

const digest = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex");

const IDENTITY = {
  GIT_AUTHOR_NAME: "RuCode",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "RuCode",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

/**
 * The checkout holds what another machine sent, and a repository can keep its hooks in the
 * working tree (a relative `core.hooksPath`), so no hook may run on it.
 */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
    } = {},
  ) =>
    processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args,
        timeoutMs: 120_000,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
        ...(options.allowNonZeroExit === undefined
          ? {}
          : { allowNonZeroExit: options.allowNonZeroExit }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: (args[0] === "-c" ? args[2] : args[0]) ?? "git",
              cause,
            }),
        ),
        // The caller sees only the step; git's own reason goes to the log.
        Effect.tapError((error) =>
          Effect.logWarning("handoff-git.step-failed", { step: error.step, cause: error.cause }),
        ),
      );

  const out = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

  const ok = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args, { allowNonZeroExit: true }).pipe(Effect.map((result) => result.exitCode === 0));

  const requirePortableTree = Effect.fn("HandoffGit.requirePortableTree")(function* (
    cwd: string,
    tree: string,
  ) {
    let hasSubmodule = false;
    let partial = "";
    yield* git(cwd, ["ls-tree", "-r", "--format=%(objectmode)", tree], {
      onStdoutChunk: (chunk) => {
        if (hasSubmodule) return;
        const modes = (partial + Buffer.from(chunk).toString("ascii")).split("\n");
        partial = modes.pop() ?? "";
        hasSubmodule = modes.includes("160000");
      },
    });
    if (hasSubmodule) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "Thread moves do not support repositories with Git submodules.",
      });
    }
    const lfs = yield* git(
      cwd,
      [
        "grep",
        "--quiet",
        "--all-match",
        "--extended-regexp",
        "-e",
        "^version https://(git-lfs[.]github[.]com|hawser[.]github[.]com)/spec/v1$",
        "-e",
        "^oid sha256:[0-9a-f]{64}$",
        "-e",
        "^size [0-9]+$",
        tree,
        "--",
      ],
      { allowNonZeroExit: true },
    );
    if (lfs.exitCode !== 1) {
      return yield* new HandoffGitStepError({
        step: "grep",
        detail:
          lfs.exitCode === 0
            ? "Thread moves do not support repositories with Git LFS files."
            : "The checkout could not be checked for Git LFS files.",
      });
    }
  });

  /**
   * Untracked files under a pathspec, from the user's real index. Git lists a nested repository,
   * and only one, as a path ending in `/`. Streamed, because a large untracked tree overflows the
   * output cap and would silently drop the repositories at the end of the list.
   */
  const listUntracked = Effect.fn("HandoffGit.listUntracked")(function* (
    cwd: string,
    options: { readonly ignored: boolean; readonly pathspec: string },
  ) {
    const nested: Array<string> = [];
    let listed = false;
    let partial = Buffer.alloc(0);
    yield* git(
      cwd,
      [
        "ls-files",
        "-z",
        "--others",
        ...(options.ignored ? ["--ignored"] : []),
        "--exclude-standard",
        "--full-name",
        "--",
        options.pathspec,
      ],
      {
        onStdoutChunk: (chunk) => {
          if (chunk.length > 0) listed = true;
          const pending = Buffer.concat([partial, chunk]);
          let start = 0;
          for (let end = pending.indexOf(0, start); end !== -1; end = pending.indexOf(0, start)) {
            if (pending[end - 1] === SLASH) nested.push(pending.toString("utf8", start, end - 1));
            start = end + 1;
          }
          partial = pending.subarray(start);
        },
      },
    );
    return { listed, nested };
  });

  /**
   * The working tree as a tree object, built in a private index so the user's staging is
   * untouched. Ignored files stay behind, except the carried documents. Nested repositories
   * are left out and named in `leftOut`.
   */
  const workingTree = Effect.fn("HandoffGit.workingTree")(function* (
    cwd: string,
    handoffId: string,
    options: { readonly requirePortable: boolean },
  ) {
    const gitDir = yield* out(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const indexPath = path.join(gitDir, `t3-handoff-index-${digest(handoffId)}`);
    return yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: indexPath, ...IDENTITY };
      // Decided against the user's index, so a gitlink they staged still reaches the submodule
      // refusal. Adding a nested repository without a commit fails, so it is excluded up front.
      // `:/` is the whole working tree, wherever in it the thread's checkout sits.
      const visible = new Set(
        (yield* listUntracked(cwd, { ignored: false, pathspec: ":/" })).nested,
      );
      const found = new Set(visible);
      const carried: Array<string> = [];
      for (const document of CARRIED_DOCUMENT_PATHS) {
        // Not `check-ignore`: it calls a directory that holds a tracked file not ignored.
        const ignored = yield* listUntracked(cwd, { ignored: true, pathspec: `:/${document}` });
        if (ignored.listed) carried.push(`:/${document}`);
        for (const repository of ignored.nested) found.add(repository);
      }
      const leftOut = [...found].toSorted();
      // `literal`, so a name holding `*`, `?` or `[` excludes only itself.
      const exclude = (repositories: Iterable<string>) =>
        [...repositories].toSorted().map((repository) => `:(top,literal,exclude)${repository}`);
      yield* git(cwd, ["read-tree", "HEAD"], { env });
      // Only the visible ones: `add --all` exits 1 on an exclusion that names an ignored path.
      yield* git(cwd, ["add", "--all", "--", ":/", ...exclude(visible)], { env });
      if (carried.length > 0) {
        yield* git(cwd, ["add", "--force", "--", ...carried, ...exclude(found)], { env });
      }
      const tree = (yield* git(cwd, ["write-tree"], { env })).stdout.trim();
      if (options.requirePortable) yield* requirePortableTree(cwd, tree);
      return { tree, leftOut };
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
  });

  const pack: HandoffGit["Service"]["pack"] = Effect.fn("HandoffGit.pack")(function* (input) {
    if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "HEAD"]))) {
      return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
    }
    const tip = yield* out(input.cwd, ["rev-parse", "HEAD"]);
    yield* requirePortableTree(input.cwd, tip);
    const branchName = yield* git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowNonZeroExit: true,
    });
    const branch = branchName.exitCode === 0 ? branchName.stdout.trim() : null;
    const { tree, leftOut } = yield* workingTree(input.cwd, input.handoffId, {
      requirePortable: true,
    });
    if (leftOut.length > 0)
      yield* Effect.logInfo("handoff-git.left-out", { count: leftOut.length });
    const snapshot = (yield* git(
      input.cwd,
      ["commit-tree", tree, "-p", tip, "-m", `RuCode handoff ${input.handoffId}`],
      { env: IDENTITY },
    )).stdout.trim();
    const snapshotRef = handoffRef(input.handoffId, "snapshot");
    yield* git(input.cwd, ["update-ref", snapshotRef, snapshot]);
    const bundlePath = path.join(input.outDir, `${input.handoffId}.bundle`);
    // Only what `origin` lacks: that is the one remote the peer fetches the rest from.
    yield* git(input.cwd, [
      "bundle",
      "create",
      bundlePath,
      snapshotRef,
      "--not",
      "--remotes=origin",
    ]).pipe(Effect.ensuring(git(input.cwd, ["update-ref", "-d", snapshotRef]).pipe(Effect.ignore)));
    const bundleBytes = Number(
      (yield* fileSystem.stat(bundlePath).pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: "bundle",
              detail: "The bundle was not written.",
              cause,
            }),
        ),
      )).size,
    );
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) {
      yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
      return yield* new HandoffTooLargeError({ bundleBytes });
    }
    // Kept for a return, which compares the checkout against it. Written only once the move
    // is certain to go, and only by its first pack: a retry may find the other side already
    // holding the earlier snapshot, so it must not replace the departure an earlier try left.
    const left = handoffRef(input.handoffId, "left");
    if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "--quiet", left]))) {
      yield* git(input.cwd, ["update-ref", left, snapshot, ""]);
    }
    const remote = yield* git(input.cwd, ["remote", "get-url", "origin"], {
      allowNonZeroExit: true,
    });
    return {
      bundlePath,
      bundleBytes,
      branch,
      tip,
      snapshot,
      baseRemoteUrl: remote.exitCode === 0 ? remote.stdout.trim() : null,
      leftOut,
    };
  });

  /** Fetches the bundle's snapshot into a temporary ref and checks it is what was sent. */
  const fetchSnapshot = Effect.fn("HandoffGit.fetchSnapshot")(function* (
    repoRoot: string,
    input: {
      readonly handoffId: string;
      readonly bundlePath: string;
      readonly tip: string;
      readonly snapshot: string;
    },
    undo: Array<Effect.Effect<void>>,
  ) {
    const fetched = handoffRef(input.handoffId, "snapshot");
    // The bundle builds on commits the remote has; fetch them if missing.
    if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
      yield* git(repoRoot, ["fetch", "--quiet", "origin"], { allowNonZeroExit: true });
      if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
        return yield* new HandoffMissingBaseError();
      }
    }
    yield* git(repoRoot, [
      "fetch",
      "--quiet",
      "--no-tags",
      input.bundlePath,
      `${fetched}:${fetched}`,
    ]);
    undo.push(git(repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore));
    if ((yield* out(repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
      return yield* new HandoffGitStepError({
        step: "fetch",
        detail: "The bundle does not hold the snapshot it was sent with.",
      });
    }
    // The snapshot is the working tree on top of the tip, and of nothing else.
    const lineage = yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
    if (lineage !== `${input.snapshot} ${input.tip}`) {
      return yield* new HandoffGitStepError({
        step: "fetch",
        detail: "The snapshot was not made on the commit it was sent with.",
      });
    }
    yield* requirePortableTree(repoRoot, input.snapshot);
    return fetched;
  });

  const stepError = (step: string, detail: string) => (cause: unknown) =>
    new HandoffGitStepError({ step, detail, cause });

  /**
   * Hides the carried documents the arriving tip does not track, so they stay uncommitted
   * without showing as untracked. An extra exclude line loses nothing, so nothing undoes it.
   */
  const excludeCarried = Effect.fn("HandoffGit.excludeCarried")(function* (
    cwd: string,
    snapshot: string,
    tip: string,
  ) {
    const tracked = (tree: string, carried: string) =>
      out(cwd, ["ls-tree", "--full-tree", "--name-only", tree, "--", carried]).pipe(
        Effect.map((listed) => listed !== ""),
      );
    const wanted: Array<string> = [];
    for (const carried of CARRIED_DOCUMENT_PATHS) {
      if ((yield* tracked(snapshot, carried)) && !(yield* tracked(tip, carried))) {
        wanted.push(excludeLine(carried));
      }
    }
    if (wanted.length === 0) return;
    const commonDir = yield* out(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const file = path.join(commonDir, "info", "exclude");
    const existing = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const present = new Set(existing.split("\n"));
    const missing = wanted.filter((line) => !present.has(line));
    if (missing.length === 0) return;
    yield* fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.mapError(stepError("exclude", "The carried documents could not be hidden.")));
    // Appended, never rewritten: a file that could not be read must not be replaced.
    yield* fileSystem
      .writeFileString(
        file,
        `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`,
        { flag: "a" },
      )
      .pipe(Effect.mapError(stepError("exclude", "The carried documents could not be hidden.")));
  });

  // One apply at a time: two racing for a path would each see it free, and the loser's
  // forced cleanup would take the winner's checkout.
  const applying = yield* Semaphore.make(1);
  const apply: HandoffGit["Service"]["apply"] = Effect.fn("HandoffGit.apply")(function* (input) {
    const undo: Array<Effect.Effect<void>> = [];
    // Read when it runs: the steps are pushed as the apply goes.
    const rollback = Effect.suspend(() =>
      Effect.forEach(undo.toReversed(), (step) => step, { discard: true }),
    );
    return yield* Effect.gen(function* () {
      const fetched = yield* fetchSnapshot(input.repoRoot, input, undo);
      const createBranch = (ref: string) =>
        git(input.repoRoot, ["update-ref", ref, input.tip, ""]).pipe(
          // Only while it is still the tip: a branch someone moved on since keeps their commits.
          Effect.tap(() =>
            Effect.sync(() =>
              undo.push(
                git(input.repoRoot, ["update-ref", "-d", ref, input.tip]).pipe(Effect.ignore),
              ),
            ),
          ),
        );
      // The branch here may only move forward to the tip, and only when no
      // checkout has it, so nobody's work is overwritten.
      let branch = input.branch;
      if (branch !== null) {
        const ref = `refs/heads/${branch}`;
        const existing = yield* git(input.repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
          allowNonZeroExit: true,
        });
        if (existing.exitCode !== 0) {
          yield* createBranch(ref);
        } else {
          const current = existing.stdout.trim();
          const checkedOut = (yield* out(input.repoRoot, ["worktree", "list", "--porcelain"]))
            .split("\n")
            .some((line) => line === `branch ${ref}`);
          if (current === input.tip) {
            // Git allows a branch in one worktree only; the same commit needs no branch of its own.
            if (checkedOut) branch = null;
          } else if (
            !checkedOut &&
            (yield* ok(input.repoRoot, ["merge-base", "--is-ancestor", current, input.tip]))
          ) {
            // Compare-and-swap: fails if the branch moved since it was read.
            yield* git(input.repoRoot, ["update-ref", ref, input.tip, current]);
            undo.push(
              git(input.repoRoot, ["update-ref", ref, current, input.tip]).pipe(Effect.ignore),
            );
          } else {
            // Refusing would strand every move of a thread on a branch this machine has checked
            // out, `main` most of all.
            branch = `${branch}-${input.handoffId.slice(0, 8)}`;
            yield* createBranch(`refs/heads/${branch}`);
          }
        }
      }
      // The removal below is forced, so it must never meet a checkout that was already there.
      if (yield* fileSystem.exists(input.worktreePath).pipe(Effect.orElseSucceed(() => true))) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "A checkout already sits where this one would go.",
        });
      }
      // Registered first: a failing post-checkout hook leaves the worktree behind.
      undo.push(
        git(input.repoRoot, ["worktree", "remove", "--force", input.worktreePath]).pipe(
          Effect.ignore,
        ),
      );
      yield* git(input.repoRoot, [
        ...NO_HOOKS,
        ...(branch === null
          ? ["worktree", "add", "--detach", input.worktreePath, input.tip]
          : ["worktree", "add", input.worktreePath, branch]),
      ]);
      // The working tree as it was, untracked files included, then the
      // index back on the tip so the changes show as uncommitted.
      // The branch may have moved between the check above and the checkout.
      if ((yield* out(input.worktreePath, ["rev-parse", "HEAD"])) !== input.tip) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "The branch moved while the handed-off work was being checked out.",
        });
      }
      // A sparse checkout would otherwise leave out handed-off files outside its patterns.
      yield* git(input.worktreePath, [
        ...NO_HOOKS,
        "checkout",
        "--no-overlay",
        "--ignore-skip-worktree-bits",
        input.snapshot,
        "--",
        ".",
      ]);
      // By path, so the index is reset without writing the branch someone may have moved since.
      yield* git(input.worktreePath, [...NO_HOOKS, "reset", "--quiet", input.tip, "--", "."]);
      yield* excludeCarried(input.worktreePath, input.snapshot, input.tip);
      yield* git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore);
      return { branch, undo: rollback };
      // An interrupted apply is taken back like a failed one.
    }).pipe(
      Effect.onError(() => rollback),
      applying.withPermits(1),
    );
  });

  const departedAt: HandoffGit["Service"]["departedAt"] = Effect.fn("HandoffGit.departedAt")(
    function* (input) {
      const ref = handoffRef(input.handoffId, "left");
      if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "--quiet", ref]))) return null;
      const [snapshot, tip] = (yield* out(input.cwd, [
        "rev-list",
        "--parents",
        "-n",
        "1",
        ref,
      ])).split(" ");
      return snapshot === undefined || tip === undefined ? null : { tip, snapshot };
    },
  );

  const forgetDeparture: HandoffGit["Service"]["forgetDeparture"] = Effect.fn(
    "HandoffGit.forgetDeparture",
  )(function* (input) {
    yield* git(input.cwd, ["update-ref", "-d", handoffRef(input.handoffId, "left")]).pipe(
      Effect.ignore,
    );
  });

  const applyInPlace: HandoffGit["Service"]["applyInPlace"] = Effect.fn("HandoffGit.applyInPlace")(
    function* (input) {
      const checkout = input.worktreePath;
      const undo: Array<Effect.Effect<void>> = [];
      const rollback = Effect.suspend(() =>
        Effect.forEach(undo.toReversed(), (step) => step, { discard: true }),
      );
      return yield* Effect.gen(function* () {
        if (!(yield* fileSystem.exists(checkout).pipe(Effect.orElseSucceed(() => false)))) {
          return yield* new HandoffCheckoutChangedError({ reason: "the checkout is gone" });
        }
        const departure = yield* departedAt({
          cwd: checkout,
          handoffId: input.departureHandoffId,
        });
        if (departure === null) {
          return yield* new HandoffCheckoutChangedError({
            reason: "the snapshot taken when the thread left is gone",
          });
        }
        const leftTree = yield* out(checkout, ["rev-parse", `${departure.snapshot}^{tree}`]);
        const requireUntouched = Effect.gen(function* () {
          if ((yield* out(checkout, ["rev-parse", "HEAD"])) !== departure.tip) {
            return yield* new HandoffCheckoutChangedError({ reason: "HEAD moved" });
          }
          const { tree: nowTree } = yield* workingTree(checkout, input.handoffId, {
            requirePortable: false,
          });
          // `workingTree` builds in a private index, so staging is checked here.
          const staged = !(yield* ok(checkout, ["diff", "--cached", "--quiet", "HEAD", "--"]));
          if (nowTree !== leftTree || staged) {
            return yield* new HandoffCheckoutChangedError({
              reason: "uncommitted changes since the thread left",
            });
          }
        });
        yield* requireUntouched;
        const fetched = yield* fetchSnapshot(checkout, input, undo);
        // Fetching can wait on the network, and `read-tree --reset -u` overwrites without asking.
        yield* requireUntouched;
        const head = yield* git(checkout, ["symbolic-ref", "--quiet", "HEAD"], {
          allowNonZeroExit: true,
        });
        const branchRef = head.exitCode === 0 ? head.stdout.trim() : null;
        const branch = branchRef?.replace(/^refs\/heads\//, "") ?? null;
        if (!(yield* ok(checkout, ["merge-base", "--is-ancestor", departure.tip, input.tip]))) {
          return yield* new HandoffBranchDivergedError({ branch: branch ?? "HEAD" });
        }
        // Registered before the first write; run last on a failure, once the ref is back.
        undo.push(
          git(checkout, [...NO_HOOKS, "read-tree", "--reset", "-u", departure.snapshot]).pipe(
            Effect.andThen(
              git(checkout, [...NO_HOOKS, "reset", "--quiet", departure.tip, "--", ":/"]),
            ),
            Effect.ignore,
          ),
        );
        // The first brings the index to what is on disk, which the trees matching makes a no-op
        // there; the second then carries the departure snapshot to the arriving one.
        yield* git(checkout, [...NO_HOOKS, "read-tree", "--reset", "-u", departure.snapshot]);
        yield* git(checkout, [
          ...NO_HOOKS,
          "read-tree",
          "-u",
          "-m",
          departure.snapshot,
          input.snapshot,
        ]);
        const moveHead = (to: string, from: string) =>
          git(checkout, [
            "update-ref",
            ...(branchRef === null ? ["--no-deref"] : []),
            branchRef ?? "HEAD",
            to,
            from,
          ]);
        if (input.tip !== departure.tip) {
          // Compare-and-swap: fails if the branch moved since it was read.
          yield* moveHead(input.tip, departure.tip);
          undo.push(moveHead(departure.tip, input.tip).pipe(Effect.ignore));
        }
        // Untracked once the index is back on the tip, and so out of reach of the restore above.
        undo.push(
          git(checkout, [...NO_HOOKS, "read-tree", "--reset", input.snapshot]).pipe(Effect.ignore),
        );
        // By path, so the index is reset without writing the branch someone may have moved since.
        yield* git(checkout, [...NO_HOOKS, "reset", "--quiet", input.tip, "--", ":/"]);
        yield* excludeCarried(checkout, input.snapshot, input.tip);
        yield* git(checkout, ["update-ref", "-d", fetched]).pipe(Effect.ignore);
        yield* forgetDeparture({ cwd: checkout, handoffId: input.departureHandoffId });
        undo.push(
          git(checkout, [
            "update-ref",
            handoffRef(input.departureHandoffId, "left"),
            departure.snapshot,
          ]).pipe(Effect.ignore),
        );
        return { branch, undo: rollback };
      }).pipe(
        Effect.onError(() => rollback),
        applying.withPermits(1),
      );
    },
  );

  return HandoffGit.of({ pack, departedAt, forgetDeparture, apply, applyInPlace });
});

export const layer = Layer.effect(HandoffGit, make);
