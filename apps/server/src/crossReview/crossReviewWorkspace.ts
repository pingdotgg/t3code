// The thread's checkout as a review sees it: snapshots of the change, its diff, and review files.
import {
  CheckpointRef,
  CrossReviewError,
  type CrossReviewLoop,
  type CrossReviewReview,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { parseTurnDiffFilesFromNumstat } from "../checkpointing/Diffs.ts";
import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import type { ReviewScope } from "./crossReviewPrompts.ts";

// Past this the diff is left out of the prompt and reviewers read it with the command instead.
const MAX_PROMPT_DIFF_CHARS = 60_000;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
const MAX_LISTED_FILES = 300;

const failed = (problem: string) => (cause: unknown) =>
  new CrossReviewError({
    problem: `${problem}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

export interface ThreadCheckout {
  readonly cwd: string;
  /** The thread's state before its first turn, or null when it was never captured. */
  readonly baseline: CheckpointRef | null;
}

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "review";

export const reviewFileName = (input: {
  readonly loop: Pick<CrossReviewLoop, "createdAt" | "id">;
  readonly threadTitle: string;
  readonly round: number;
  readonly review: Pick<CrossReviewReview, "label">;
}) =>
  `${input.loop.createdAt.slice(0, 10)}-${slug(input.threadTitle)}-${input.loop.id.slice(0, 6)}/round-${input.round}-${slug(input.review.label)}.md`;

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const checkpoints = yield* CheckpointStore.CheckpointStore;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workspaceFiles = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const loopRefPrefix = (loopId: string) => `${CHECKPOINT_REFS_PREFIX}/k2-cross-review/${loopId}`;
  const loopRef = (loopId: string, name: string) =>
    CheckpointRef.make(`${loopRefPrefix(loopId)}/${name}`);

  const checkout = Effect.fn("CrossReviewWorkspace.checkout")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) {
    const context = yield* threads
      .getCheckpointContext(input.threadId)
      .pipe(Effect.mapError(failed("Could not read the thread's checkpoints")));
    const root = context.checkpointScopes.find((scope) => scope.kind === "root_run");
    const cwd =
      root?.cwd ??
      input.worktreePath ??
      (yield* projects
        .getById(input.projectId)
        .pipe(
          Effect.map(
            Option.match({ onNone: () => null, onSome: (project) => project.workspaceRoot }),
          ),
          Effect.mapError(failed("Could not read the project")),
        ));
    if (cwd === null) {
      return yield* new CrossReviewError({ problem: "The thread's folder could not be found." });
    }
    if (!(yield* checkpoints.isGitRepository(cwd).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new CrossReviewError({
        problem: "Cross-review needs the thread to work in a Git repository.",
      });
    }
    const baseline =
      root === undefined
        ? null
        : yield* checkpointRefForScopeOrdinal({ scopeId: root.id, ordinalWithinScope: 0 }).pipe(
            Effect.provideService(Digest.Digest, digest),
          );
    const hasBaseline =
      baseline !== null &&
      (yield* checkpoints
        .hasCheckpointRef({ cwd, checkpointRef: baseline })
        .pipe(Effect.orElseSucceed(() => false)));
    return { cwd, baseline: hasBaseline ? baseline : null } satisfies ThreadCheckout;
  });

  /** Snapshots the checkout, untracked files included, under a ref the loop owns. */
  const snapshot = Effect.fn("CrossReviewWorkspace.snapshot")(function* (input: {
    readonly cwd: string;
    readonly loopId: string;
    readonly name: string;
    readonly folder: string | null;
  }) {
    const ref = loopRef(input.loopId, input.name);
    yield* checkpoints
      .captureCheckpoint({
        cwd: input.cwd,
        checkpointRef: ref,
        ...(input.folder === null ? {} : { excludePaths: [input.folder] }),
      })
      .pipe(Effect.mapError(failed("Could not snapshot the thread's files")));
    return ref;
  });

  // A thread whose first snapshot was never taken is reviewed from its last commit instead.
  const startOf = (checkout: ThreadCheckout) => checkout.baseline ?? CheckpointRef.make("HEAD");

  const diff = (input: {
    readonly cwd: string;
    readonly from: CheckpointRef;
    readonly to: CheckpointRef;
    readonly folder: string | null;
    readonly format: "patch" | "numstat";
  }) =>
    checkpoints
      .diffCheckpoints({
        cwd: input.cwd,
        fromCheckpointRef: input.from,
        toCheckpointRef: input.to,
        fallbackFromToHead: false,
        ignoreWhitespace: false,
        format: input.format,
        maxOutputBytes: MAX_DIFF_BYTES,
        ...(input.folder === null ? {} : { excludePaths: [input.folder] }),
      })
      .pipe(Effect.mapError(failed("Could not read the change")));

  const changedPaths = Effect.fn("CrossReviewWorkspace.changedPaths")(function* (input: {
    readonly cwd: string;
    readonly from: CheckpointRef;
    readonly to: CheckpointRef;
    readonly folder: string | null;
  }) {
    const numstat = yield* diff({ ...input, format: "numstat" });
    return parseTurnDiffFilesFromNumstat(numstat).map((file) => file.path);
  });

  const scope = Effect.fn("CrossReviewWorkspace.scope")(function* (input: {
    readonly checkout: ThreadCheckout;
    readonly current: CheckpointRef;
    readonly previous: CheckpointRef | null;
    readonly folder: string | null;
    readonly base?: { readonly ref: CheckpointRef; readonly label: string };
  }) {
    const { cwd } = input.checkout;
    const from = input.base?.ref ?? startOf(input.checkout);
    const files = parseTurnDiffFilesFromNumstat(
      yield* diff({ cwd, from, to: input.current, folder: input.folder, format: "numstat" }),
    );
    const patch = yield* diff({
      cwd,
      from,
      to: input.current,
      folder: input.folder,
      format: "patch",
    });
    const changedSinceLastReview =
      input.previous === null
        ? undefined
        : yield* changedPaths({
            cwd,
            from: input.previous,
            to: input.current,
            folder: input.folder,
          });
    const exclude = input.folder === null ? "" : ` -- . ':(exclude)${input.folder}'`;
    return {
      baseLabel:
        input.base?.label ??
        (input.checkout.baseline === null ? "the last commit (HEAD)" : "the start of this thread"),
      diffCommand: `git diff ${from} ${input.current}${exclude}`,
      files: files.slice(0, MAX_LISTED_FILES).map(({ path: filePath, additions, deletions }) => ({
        path: filePath,
        additions,
        deletions,
      })),
      omittedFiles: Math.max(0, files.length - MAX_LISTED_FILES),
      diff: patch.length <= MAX_PROMPT_DIFF_CHARS ? patch : null,
      ...(changedSinceLastReview === undefined ? {} : { changedSinceLastReview }),
    } satisfies ReviewScope;
  });

  /** Removes every snapshot the loop took, whatever it named them. */
  const deleteLoopRefs = (input: { readonly cwd: string; readonly loopId: string }) =>
    git
      .execute({
        operation: "CrossReview.listLoopRefs",
        cwd: input.cwd,
        args: ["for-each-ref", "--format=%(refname)", `${loopRefPrefix(input.loopId)}/`],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.flatMap((listed) => {
          const refs = listed.stdout
            .split("\n")
            .map((ref) => ref.trim())
            .filter((ref) => ref !== "")
            .map((ref) => CheckpointRef.make(ref));
          return refs.length === 0
            ? Effect.void
            : checkpoints.deleteCheckpointRefs({ cwd: input.cwd, checkpointRefs: refs });
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove a cross-review loop's snapshots", {
            loopId: input.loopId,
            cause: String(cause),
          }),
        ),
      );

  /** Keeps the review folder out of Git through the repository's own exclude file. */
  const excludeFromGit = Effect.fn("CrossReviewWorkspace.excludeFromGit")(function* (input: {
    readonly cwd: string;
    readonly folder: string;
  }) {
    const located = yield* git
      .execute({
        operation: "CrossReview.locateExcludeFile",
        cwd: input.cwd,
        args: [
          "rev-parse",
          "--show-prefix",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(failed("Could not find the repository's exclude file")));
    if (located.exitCode !== 0) return;
    // The exclude file is the repository's, and the project may be a folder inside it.
    const [prefix = "", excludeFile = ""] = located.stdout.split(/\r?\n/);
    if (excludeFile === "") return;
    const pattern = `/${prefix}${input.folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")}/`;
    const existing = (yield* fs.exists(excludeFile).pipe(Effect.orElseSucceed(() => false)))
      ? yield* fs.readFileString(excludeFile).pipe(Effect.orElseSucceed(() => ""))
      : "";
    if (existing.split(/\r?\n/).some((line) => line.trim() === pattern)) return;
    yield* fs
      .makeDirectory(path.dirname(excludeFile), { recursive: true })
      .pipe(Effect.mapError(failed("Could not prepare the repository's exclude file")));
    const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
    yield* fs
      .writeFileString(
        excludeFile,
        `${existing}${separator}# K2 Code cross-review files\n${pattern}\n`,
      )
      .pipe(Effect.mapError(failed("Could not update the repository's exclude file")));
  });

  const writeReviewFile = Effect.fn("CrossReviewWorkspace.writeReviewFile")(function* (input: {
    readonly cwd: string;
    readonly folder: string;
    readonly relativePath: string;
    readonly contents: string;
  }) {
    const written = yield* workspaceFiles
      .writeFile({
        cwd: input.cwd,
        relativePath: `${input.folder.replace(/\/+$/g, "")}/${input.relativePath}`,
        contents: input.contents,
      })
      .pipe(Effect.mapError(failed("Could not save the review file")));
    return written.relativePath;
  });

  return {
    checkout,
    snapshot,
    scope,
    startOf,
    changedPaths,
    deleteLoopRefs,
    excludeFromGit,
    writeReviewFile,
    loopRef,
  };
});

export type CrossReviewWorkspace = Effect.Success<typeof make>;
