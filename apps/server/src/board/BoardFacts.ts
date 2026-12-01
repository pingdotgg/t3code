import type {
  BoardSummaryFacts,
  BoardSummaryOutput,
  BoardSummaryOutputInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** `git diff --shortstat` as numbers: "3 files changed, 10 insertions(+), 2 deletions(-)". */
export function parseShortStat(text: string): BoardSummaryFacts["diffStat"] {
  const number = (pattern: RegExp) => Number(text.match(pattern)?.[1] ?? 0);
  const files = number(/(\d+) files? changed/);
  if (files === 0) return null;
  return {
    files,
    added: number(/(\d+) insertions?\(\+\)/),
    removed: number(/(\d+) deletions?\(-\)/),
  };
}

/**
 * What git saw of a finished card's work: the commits made in its checkout since the work began,
 * and how much they changed. Nothing when there is no checkout, no start, or no repository.
 */
export const collectGitFacts = Effect.fn("BoardFacts.collectGitFacts")(function* (input: {
  readonly cwd: string | undefined;
  readonly startedAt: string | null;
}) {
  const empty: Pick<BoardSummaryFacts, "commits" | "diffStat"> = { commits: [], diffStat: null };
  if (input.cwd === undefined || input.startedAt === null) return empty;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const log = yield* git
    .execute({
      operation: "board.facts.log",
      cwd: input.cwd,
      args: ["log", `--since=${input.startedAt}`, "--format=%h", "-n", "50", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (log === null || log.exitCode !== 0) return empty;
  const commits = log.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const oldest = commits.at(-1);
  if (oldest === undefined) return empty;
  const cwd = input.cwd;
  const shortStat = (from: string) =>
    git
      .execute({
        operation: "board.facts.diff",
        cwd,
        args: ["diff", "--shortstat", from, "HEAD"],
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(Effect.orElseSucceed(() => null));
  let diff = yield* shortStat(`${oldest}^`);
  // The repository's first commit has no parent; measure it from the empty tree.
  if (diff !== null && diff.exitCode !== 0) diff = yield* shortStat(EMPTY_TREE);
  return {
    commits,
    diffStat: diff === null || diff.exitCode !== 0 ? null : parseShortStat(diff.stdout),
  };
});

/** Git's id for a tree with nothing in it. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Files with changes not committed in a checkout, at most 20; none when git cannot tell. */
export const uncommittedFiles = Effect.fn("BoardFacts.uncommittedFiles")(function* (
  cwd: string | undefined,
) {
  if (cwd === undefined) return [];
  const git = yield* GitVcsDriver.GitVcsDriver;
  const status = yield* git
    .execute({
      operation: "board.facts.status",
      cwd,
      args: ["status", "--porcelain"],
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (status === null || status.exitCode !== 0) return [];
  return status.stdout
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim())
    .filter((line) => line.length > 0)
    .slice(0, 20);
});

/** The outputs an agent reported, each resolved against its checkout and checked on disk. */
export const checkOutputs = Effect.fn("BoardFacts.checkOutputs")(function* (
  outputs: ReadonlyArray<BoardSummaryOutputInput>,
  cwd: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(outputs, (output): Effect.Effect<BoardSummaryOutput> => {
    const resolved =
      path.isAbsolute(output.path) || cwd === undefined
        ? output.path
        : path.resolve(cwd, output.path);
    return fs.exists(resolved).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((exists) => ({
        path: resolved,
        title: output.title?.trim() || path.basename(resolved),
        doc: output.doc === true,
        exists,
      })),
    );
  });
});
