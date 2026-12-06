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

/** The branch is checked out in another worktree here, at another commit. */
export class HandoffBranchCheckedOutError extends Schema.TaggedError<HandoffBranchCheckedOutError>()(
  "HandoffBranchCheckedOutError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.`;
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
  | HandoffBranchCheckedOutError
  | HandoffBranchDivergedError
  | HandoffGitStepError;

/**
 * Moves a thread's git work as one bundle: commits no remote has, plus a snapshot commit of
 * the working tree. Applying it touches only the checkout it creates, moves an existing
 * branch only forward, and undoes what it did when a step fails.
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
     * Applies a package in `repoRoot`: a new worktree at `worktreePath` on its
     * branch, with the working tree as it was. Nothing is left behind on failure.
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
  }
>()("t3/peer/handoff/HandoffGit") {}

const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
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
        args: ["-c", "submodule.recurse=false", ...args],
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

  const readPortableGitlinks = Effect.fn("HandoffGit.readPortableGitlinks")(function* (
    cwd: string,
    tree: string,
  ) {
    const links = new Map<string, string>();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let hasRootGitmodules = false;
    let invalidGitlinkPath = false;
    let partial = Buffer.alloc(0);
    yield* git(cwd, ["ls-tree", "-rz", tree], {
      onStdoutChunk: (chunk) => {
        const bytes = Buffer.concat([partial, chunk]);
        let start = 0;
        let end = bytes.indexOf(0, start);
        while (end !== -1) {
          const entry = bytes.subarray(start, end);
          const separator = entry.indexOf(9);
          const name = entry.subarray(separator + 1);
          if (entry.toString("ascii", 0, 7) === "160000 ") {
            try {
              links.set(decoder.decode(name), entry.toString("ascii", 0, separator));
            } catch {
              invalidGitlinkPath = true;
            }
          }
          if (name.length === 11 && name.toString().toLowerCase() === ".gitmodules") {
            hasRootGitmodules = true;
          }
          start = end + 1;
          end = bytes.indexOf(0, start);
        }
        partial = bytes.subarray(start);
      },
    });
    if (invalidGitlinkPath) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "A Git submodule path could not be decoded before moving the thread.",
      });
    }
    // Vendored trees can contain gitlinks without registering any submodule in this repo.
    if (hasRootGitmodules && links.size > 0) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "Thread moves do not support repositories with configured Git submodules.",
      });
    }
    return links;
  });

  const requireUnchangedGitlinks = Effect.fn("HandoffGit.requireUnchangedGitlinks")(function* (
    cwd: string,
    tree: string,
    tipLinks: ReadonlyMap<string, string>,
  ) {
    const links = yield* readPortableGitlinks(cwd, tree);
    if (
      links.size !== tipLinks.size ||
      [...links].some(([name, entry]) => entry !== tipLinks.get(name))
    ) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "Thread moves do not support uncommitted changes to Git submodule links.",
      });
    }
  });

  const requireEmptyGitlinkDirectories = Effect.fn("HandoffGit.requireEmptyGitlinkDirectories")(
    function* (cwd: string, links: ReadonlyMap<string, string>) {
      if (links.size === 0) return;
      const root = yield* out(cwd, ["rev-parse", "--show-toplevel"]);
      for (const name of links.keys()) {
        const entries = yield* fileSystem.readDirectory(path.join(root, name)).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
          Effect.mapError(
            (cause) =>
              new HandoffGitStepError({
                step: "ls-tree",
                detail: "A Git submodule directory could not be checked before moving the thread.",
                cause,
              }),
          ),
        );
        if (entries.length > 0) {
          return yield* new HandoffGitStepError({
            step: "ls-tree",
            detail: "Thread moves do not support populated Git submodule directories.",
          });
        }
      }
    },
  );

  const requireNoLfs = Effect.fn("HandoffGit.requireNoLfs")(function* (cwd: string, tree: string) {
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

  const pack: HandoffGit["Service"]["pack"] = Effect.fn("HandoffGit.pack")(function* (input) {
    if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "HEAD"]))) {
      return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
    }
    const tip = yield* out(input.cwd, ["rev-parse", "HEAD"]);
    const tipLinks = yield* readPortableGitlinks(input.cwd, tip);
    yield* requireNoLfs(input.cwd, tip);
    const branchName = yield* git(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowNonZeroExit: true,
    });
    const branch = branchName.exitCode === 0 ? branchName.stdout.trim() : null;
    const gitDir = yield* out(input.cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const indexPath = path.join(gitDir, `t3-handoff-index-${input.handoffId}`);
    // The working tree as a commit on top of the tip, in a private index so
    // the user's staging is untouched. Ignored files stay behind.
    const snapshot = yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: indexPath, ...IDENTITY };
      yield* git(input.cwd, ["read-tree", "HEAD"], { env });
      // `:/` is the whole working tree, wherever in it the thread's checkout sits.
      yield* git(input.cwd, ["add", "--all", "--", ":/"], { env });
      const tree = (yield* git(input.cwd, ["write-tree"], { env })).stdout.trim();
      yield* requireUnchangedGitlinks(input.cwd, tree, tipLinks);
      yield* requireEmptyGitlinkDirectories(input.cwd, tipLinks);
      yield* requireNoLfs(input.cwd, tree);
      return (yield* git(
        input.cwd,
        ["commit-tree", tree, "-p", tip, "-m", `T3 Code handoff ${input.handoffId}`],
        { env },
      )).stdout.trim();
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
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
    };
  });

  // One apply at a time: two racing for a path would each see it free, and the loser's
  // forced cleanup would take the winner's checkout.
  const applying = yield* Semaphore.make(1);
  const apply: HandoffGit["Service"]["apply"] = Effect.fn("HandoffGit.apply")(function* (input) {
    const fetched = handoffRef(input.handoffId, "snapshot");
    const undo: Array<Effect.Effect<void>> = [];
    // Read when it runs: the steps are pushed as the apply goes.
    const rollback = Effect.suspend(() =>
      Effect.forEach(undo.toReversed(), (step) => step, { discard: true }),
    );
    return yield* Effect.gen(function* () {
      // The bundle builds on commits the remote has; fetch them if missing.
      if (!(yield* ok(input.repoRoot, ["bundle", "verify", input.bundlePath]))) {
        yield* git(input.repoRoot, ["fetch", "--quiet", "origin"], { allowNonZeroExit: true });
        if (!(yield* ok(input.repoRoot, ["bundle", "verify", input.bundlePath]))) {
          return yield* new HandoffMissingBaseError();
        }
      }
      yield* git(input.repoRoot, [
        "fetch",
        "--quiet",
        "--no-tags",
        input.bundlePath,
        `${handoffRef(input.handoffId, "snapshot")}:${fetched}`,
      ]);
      undo.push(git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore));
      if ((yield* out(input.repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The bundle does not hold the snapshot it was sent with.",
        });
      }
      // The snapshot is the working tree on top of the tip, and of nothing else.
      const lineage = yield* out(input.repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
      if (lineage !== `${input.snapshot} ${input.tip}`) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The snapshot was not made on the commit it was sent with.",
        });
      }
      const tipLinks = yield* readPortableGitlinks(input.repoRoot, input.tip);
      yield* requireUnchangedGitlinks(input.repoRoot, input.snapshot, tipLinks);
      yield* requireNoLfs(input.repoRoot, input.snapshot);
      // The branch here may only move forward to the tip, and only when no
      // checkout has it, so nobody's work is overwritten.
      let branch = input.branch;
      if (branch !== null) {
        const ref = `refs/heads/${branch}`;
        const existing = yield* git(input.repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
          allowNonZeroExit: true,
        });
        if (existing.exitCode === 0) {
          const current = existing.stdout.trim();
          const checkedOut = (yield* out(input.repoRoot, ["worktree", "list", "--porcelain"]))
            .split("\n")
            .some((line) => line === `branch ${ref}`);
          if (checkedOut && current !== input.tip) {
            return yield* new HandoffBranchCheckedOutError({ branch });
          }
          if (current !== input.tip) {
            if (!(yield* ok(input.repoRoot, ["merge-base", "--is-ancestor", current, input.tip]))) {
              return yield* new HandoffBranchDivergedError({ branch });
            }
            // Compare-and-swap: fails if the branch moved since it was read.
            yield* git(input.repoRoot, ["update-ref", ref, input.tip, current]);
            undo.push(
              git(input.repoRoot, ["update-ref", ref, current, input.tip]).pipe(Effect.ignore),
            );
          }
          if (checkedOut) branch = null;
        } else {
          yield* git(input.repoRoot, ["update-ref", ref, input.tip, ""]);
          // Only while it is still the tip: a branch someone moved on since keeps their commits.
          undo.push(git(input.repoRoot, ["update-ref", "-d", ref, input.tip]).pipe(Effect.ignore));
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
      yield* git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore);
      return { branch, undo: rollback };
      // An interrupted apply is taken back like a failed one.
    }).pipe(
      Effect.onError(() => rollback),
      applying.withPermits(1),
    );
  });

  return HandoffGit.of({ pack, apply });
});

export const layer = Layer.effect(HandoffGit, make);
