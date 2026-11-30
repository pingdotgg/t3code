import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { branchNameFromHeadRef } from "../../vcs/gitRefs.ts";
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
  /** The other checkouts asked for, in order: what the bundle holds of each. */
  readonly extras: ReadonlyArray<HandoffExtra>;
}

/**
 * Another checkout's work in the same bundle. `commit` is its branch tip, or a commit on top
 * holding its uncommitted work; null when it has nothing the remote or the thread lacks, or
 * `left` says why it stays behind.
 */
export interface HandoffExtra {
  readonly cwd: string;
  readonly commit: string | null;
  readonly uncommitted: boolean;
  readonly left?: string;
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
      /** Other checkouts of the same repository whose work rides along, as commits. */
      readonly extras?: ReadonlyArray<string>;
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
      /** Commits the bundle also holds, each to become a new branch here. */
      readonly extras?: ReadonlyArray<{ readonly branch: string; readonly commit: string }>;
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

/** Branches a move makes here for work that came from a subagent's own checkout. */
export const MOVED_BRANCH_PREFIX = "t3code/moved/";

const LFS_OID_LINE = "^oid sha256:[0-9a-f]{64}$";
const LFS_PATHS_PER_GREP = 200;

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
    yield* git(cwd, ["ls-tree", "-r", "--full-tree", "--format=%(objectmode)", tree], {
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
  });

  /** Whether any of `paths` in `tree` is a Git LFS pointer; every path when there are none. */
  const holdsLfsPointer = Effect.fn("HandoffGit.holdsLfsPointer")(function* (
    cwd: string,
    tree: string,
    paths: ReadonlyArray<string>,
  ) {
    const found = yield* git(
      cwd,
      [
        "--literal-pathspecs",
        "grep",
        "--quiet",
        "--all-match",
        "--extended-regexp",
        "-e",
        "^version https://(git-lfs[.]github[.]com|hawser[.]github[.]com)/spec/v1$",
        "-e",
        LFS_OID_LINE,
        "-e",
        "^size [0-9]+$",
        tree,
        "--",
        ...paths,
      ],
      { allowNonZeroExit: true },
    );
    if (found.exitCode > 1) {
      return yield* new HandoffGitStepError({
        step: "grep",
        detail: "The checkout could not be checked for Git LFS files.",
      });
    }
    return found.exitCode === 0;
  });

  /** Drops from `wanted` every blob that `tree` holds, at any path. */
  const dropBlobsIn = (cwd: string, tree: string, wanted: Map<string, Array<string>>) => {
    let partial = "";
    const drop = (blobs: ReadonlyArray<string>) => {
      for (const blob of blobs) wanted.delete(blob);
    };
    return git(cwd, ["ls-tree", "-r", "--full-tree", "--format=%(objectname)", tree], {
      onStdoutChunk: (chunk) => {
        const blobs = (partial + Buffer.from(chunk).toString("ascii")).split("\n");
        partial = blobs.pop() ?? "";
        drop(blobs);
      },
    }).pipe(Effect.tap(() => Effect.sync(() => drop([partial]))));
  };

  /**
   * A bundle carries LFS pointers but not the files they stand for, and the other machine
   * downloads those from the remote. A pointer is the same blob wherever it sits, so one that
   * a commit `origin` has holds at any path is already there; any other names a file that only
   * this machine holds.
   */
  const requireLfsOnRemote = Effect.fn("HandoffGit.requireLfsOnRemote")(function* (
    cwd: string,
    commit: string,
  ) {
    // Git names paths from the top of the working tree, and the thread may sit below it.
    const top = (yield* git(cwd, ["rev-parse", "--show-toplevel"])).stdout.replace(/\r?\n$/, "");
    const unchecked = new HandoffGitStepError({
      step: "lfs",
      detail: "The checkout could not be checked for Git LFS files.",
    });
    const unpushed = yield* git(top, [
      "rev-list",
      "--boundary",
      commit,
      "--not",
      "--remotes=origin",
    ]);
    if (unpushed.stdoutTruncated) return yield* unchecked;
    // Nothing unpushed: the remote has the commit, and with it every file it names.
    if (unpushed.stdout.trim() === "") return;
    const onRemote = unpushed.stdout
      .split("\n")
      .filter((line) => line.startsWith("-"))
      .map((line) => line.slice(1));
    const refused = new HandoffGitStepError({
      step: "lfs",
      detail:
        "This thread changed Git LFS files that the remote does not have yet. Commit and push them, then move it.",
    });
    const [first] = onRemote;
    if (first === undefined) {
      if (yield* holdsLfsPointer(top, commit, [])) return yield* refused;
      return;
    }
    // Not trimmed: the names are NUL-separated and may begin or end with a space.
    const diff = yield* git(top, [
      "diff",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-renames",
      "--diff-filter=AMT",
      "--text",
      "--no-textconv",
      "--no-ext-diff",
      "-G",
      LFS_OID_LINE,
      first,
      commit,
    ]);
    if (diff.stdoutTruncated) return yield* unchecked;
    const fields = diff.stdout.split("\0");
    const changed = new Map<string, Array<string>>();
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const blob = fields[at]!.split(" ")[3]!;
      changed.set(blob, [...(changed.get(blob) ?? []), fields[at + 1]!]);
    }
    for (const base of onRemote) {
      if (changed.size === 0) return;
      yield* dropBlobsIn(top, base, changed);
    }
    const paths = [...changed.values()].flat();
    for (let at = 0; at < paths.length; at += LFS_PATHS_PER_GREP) {
      if (yield* holdsLfsPointer(top, commit, paths.slice(at, at + LFS_PATHS_PER_GREP))) {
        return yield* refused;
      }
    }
  });

  /** `cwd`'s working tree as a commit on top of its tip, untracked files included. */
  const snapshotOf = Effect.fn("HandoffGit.snapshotOf")(function* (
    cwd: string,
    indexName: string,
    message: string,
  ) {
    const tip = yield* out(cwd, ["rev-parse", "HEAD"]);
    yield* requirePortableTree(cwd, tip);
    const gitDir = yield* out(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const indexPath = path.join(gitDir, `t3-handoff-index-${indexName}`);
    // In a private index so the user's staging is untouched. Ignored files stay behind.
    return yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: indexPath, ...IDENTITY };
      // Derived from the checkout's own index, so files git knows are unchanged, LFS ones
      // above all, are not read again. Git writes it, so a too-recent edit is still read.
      // That index keeps the marks (assume-unchanged, skip-worktree) that hide an edit from
      // `git add`, so a checkout with any starts from the commit instead.
      let marked = false;
      let partial = "";
      yield* git(cwd, ["ls-files", "-v", "--", ":/"], {
        onStdoutChunk: (chunk) => {
          const lines = (partial + Buffer.from(chunk).toString("latin1")).split("\n");
          partial = lines.pop() ?? "";
          marked ||= lines.some((line) => /^[a-zS] /.test(line));
        },
      });
      const derived =
        !marked &&
        (yield* ok(cwd, ["read-tree", "--reset", `--index-output=${indexPath}`, "HEAD"]));
      if (!derived) yield* git(cwd, ["read-tree", "HEAD"], { env });
      // `:/` is the whole working tree, wherever in it the thread's checkout sits.
      yield* git(cwd, ["add", "--all", "--", ":/"], { env });
      const tree = (yield* git(cwd, ["write-tree"], { env })).stdout.trim();
      yield* requirePortableTree(cwd, tree);
      const snapshot = (yield* git(cwd, ["commit-tree", tree, "-p", tip, "-m", message], {
        env,
      })).stdout.trim();
      const uncommitted = tree !== (yield* out(cwd, ["rev-parse", `${tip}^{tree}`]));
      return { tip, snapshot, uncommitted };
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
  });

  const commonDir = (cwd: string) =>
    out(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

  /** What another checkout adds to the bundle: nothing when the remote or the thread has it. */
  const packExtra = Effect.fn("HandoffGit.packExtra")(function* (
    main: { readonly cwd: string; readonly repository: string; readonly snapshot: string },
    cwd: string,
    indexName: string,
  ) {
    const nothing: HandoffExtra = { cwd, commit: null, uncommitted: false };
    if (!(yield* ok(cwd, ["rev-parse", "--verify", "HEAD"]))) return nothing;
    if ((yield* commonDir(cwd)) !== main.repository) {
      return { ...nothing, left: "It is a checkout of another repository." };
    }
    const taken = yield* snapshotOf(cwd, indexName, "Uncommitted work when its thread moved");
    const commit = taken.uncommitted ? taken.snapshot : taken.tip;
    const lacking = yield* out(main.cwd, [
      "rev-list",
      "-n",
      "1",
      commit,
      "--not",
      main.snapshot,
      "--remotes=origin",
    ]);
    if (lacking === "") return nothing;
    yield* requireLfsOnRemote(main.cwd, commit);
    return { cwd, commit, uncommitted: taken.uncommitted };
  });

  const pack: HandoffGit["Service"]["pack"] = Effect.fn("HandoffGit.pack")(function* (input) {
    if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "HEAD"]))) {
      return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
    }
    const branchName = yield* git(input.cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      allowNonZeroExit: true,
    });
    const branch = branchName.exitCode === 0 ? branchNameFromHeadRef(branchName.stdout) : null;
    const { tip, snapshot, uncommitted } = yield* snapshotOf(
      input.cwd,
      input.handoffId,
      `T3 Code handoff ${input.handoffId}`,
    );
    // The checkout there is made at the tip before the working tree is laid over it.
    if (uncommitted) yield* requireLfsOnRemote(input.cwd, tip);
    yield* requireLfsOnRemote(input.cwd, snapshot);
    const repository = yield* commonDir(input.cwd);
    // One that cannot travel stays behind with its reason; the thread still moves.
    const asked = yield* Effect.forEach(input.extras ?? [], (cwd, index) =>
      packExtra({ cwd: input.cwd, repository, snapshot }, cwd, `${input.handoffId}-${index}`).pipe(
        Effect.catch((error) =>
          Effect.succeed<HandoffExtra>({
            cwd,
            commit: null,
            uncommitted: false,
            left: error.message,
          }),
        ),
      ),
    );
    const bundlePath = path.join(input.outDir, `${input.handoffId}.bundle`);
    const bundle = Effect.fn("HandoffGit.bundle")(function* (extras: ReadonlyArray<HandoffExtra>) {
      const refs = [
        { ref: handoffRef(input.handoffId, "snapshot"), commit: snapshot },
        ...extras.flatMap((extra, index) =>
          extra.commit === null
            ? []
            : [{ ref: handoffRef(input.handoffId, `extra/${index}`), commit: extra.commit }],
        ),
      ];
      // Only what `origin` lacks: that is the one remote the peer fetches the rest from.
      yield* Effect.forEach(
        refs,
        ({ ref, commit }) => git(input.cwd, ["update-ref", ref, commit]),
        { discard: true },
      ).pipe(
        Effect.andThen(
          git(input.cwd, [
            "bundle",
            "create",
            bundlePath,
            ...refs.map(({ ref }) => ref),
            "--not",
            "--remotes=origin",
          ]),
        ),
        Effect.ensuring(
          Effect.forEach(
            refs,
            ({ ref }) => git(input.cwd, ["update-ref", "-d", ref]).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );
      return Number(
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
    });
    let extras = asked;
    let bundleBytes = yield* bundle(extras);
    // The thread's own work moves even when the subagents' work does not fit beside it.
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES && extras.some((extra) => extra.commit !== null)) {
      extras = extras.map((extra) =>
        extra.commit === null
          ? extra
          : {
              cwd: extra.cwd,
              commit: null,
              uncommitted: false,
              left: "It did not fit in the move beside the thread's own work.",
            },
      );
      bundleBytes = yield* bundle(extras);
    }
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
      extras,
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
      yield* requirePortableTree(input.repoRoot, input.snapshot);
      // Work from other checkouts lands as new branches: nothing here is moved or checked out.
      const extras = input.extras ?? [];
      const held = `${handoffRef(input.handoffId, "extra")}/`;
      const dropHeld = out(input.repoRoot, ["for-each-ref", "--format=%(refname)", held]).pipe(
        Effect.flatMap((names) =>
          Effect.forEach(
            names.split("\n").filter((name) => name !== ""),
            (name) => git(input.repoRoot, ["update-ref", "-d", name]),
            { discard: true },
          ),
        ),
        Effect.ignore,
      );
      if (extras.length > 0) {
        undo.push(dropHeld);
        yield* git(input.repoRoot, [
          "fetch",
          "--quiet",
          "--no-tags",
          input.bundlePath,
          `${held}*:${held}*`,
        ]);
        const sent = new Set(
          (yield* out(input.repoRoot, ["for-each-ref", "--format=%(objectname)", held])).split(
            "\n",
          ),
        );
        for (const extra of extras) {
          const ref = `refs/heads/${extra.branch}`;
          if (
            !sent.has(extra.commit) ||
            !extra.branch.startsWith(MOVED_BRANCH_PREFIX) ||
            !(yield* ok(input.repoRoot, ["check-ref-format", ref]))
          ) {
            return yield* new HandoffGitStepError({
              step: "fetch",
              detail: "The bundle does not hold the subagent work it was sent with.",
            });
          }
          yield* requirePortableTree(input.repoRoot, extra.commit);
          // A retry finds the branch it made; anything else under that name is left alone.
          if (
            (yield* out(input.repoRoot, ["rev-parse", "--verify", "--quiet", ref]).pipe(
              Effect.orElseSucceed(() => ""),
            )) === extra.commit
          )
            continue;
          yield* git(input.repoRoot, ["update-ref", ref, extra.commit, ""]);
          undo.push(
            git(input.repoRoot, ["update-ref", "-d", ref, extra.commit]).pipe(Effect.ignore),
          );
        }
      }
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
      if (extras.length > 0) yield* dropHeld;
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
