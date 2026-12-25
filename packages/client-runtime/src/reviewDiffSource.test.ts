import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ReviewDiffFileContentsResult } from "@t3tools/contracts/review";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import {
  createDiffHighlightCache,
  createDiffSourceLoader,
  createReviewDiffHighlightFiles,
  type DiffSourceFile,
  reviewDiffContentsSource,
  reviewTurnDiffSource,
} from "./reviewDiffSource.ts";

it("evicts source text by aggregate size and returns an over-budget response uncached", async () => {
  const source = { oldContents: "", newContents: "x".repeat(4_500_000) };
  const huge = { oldContents: "", newContents: "x".repeat(9_000_000) };
  const fetch = vi.fn(async (id: string) => (id === "huge" ? huge : source));
  const load = createDiffSourceLoader(fetch);
  expect(await load("first")).toBe(source);
  expect(await load("second")).toBe(source);
  expect(await load("first")).toBe(source);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await load("huge")).toBe(huge);
  expect(await load("huge")).toBe(huge);
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(await load("first")).toBe(source);
  expect(fetch).toHaveBeenCalledTimes(5);
});

const turnSource = { cwd: "/repo", baseRef: "turn-start", headRef: "refs/t3/turn/2" };
const environmentId = EnvironmentId.make("environment");
const contents = { oldContents: "old", newContents: "new" };

function diffFile(path: string, firstLine: number): DiffSourceFile {
  return {
    id: path,
    path,
    previousPath: null,
    changeType: "change",
    rows: [
      { kind: "hunk" },
      { kind: "line", oldLineNumber: firstLine, newLineNumber: firstLine },
      { kind: "line", oldLineNumber: firstLine + 1, newLineNumber: null },
    ],
  };
}

function reviewFiles(
  fetchContents: Parameters<typeof createReviewDiffHighlightFiles<{ id: string }, unknown>>[3],
) {
  const files = [diffFile("settings.py", 5), diffFile("top.py", 1)];
  return createReviewDiffHighlightFiles<
    { id: string; loadContents?: () => Promise<ReviewDiffFileContentsResult | null> },
    unknown
  >(
    reviewDiffContentsSource({
      environmentId,
      sectionId: "turn:2",
      cwd: "/repo",
      turnSource,
      gitSource: null,
    })!,
    { kind: "files", files, notice: null },
    files.map(({ id }) => ({ id })),
    fetchContents,
    createDiffHighlightCache(),
  );
}

it("reads whole files only for hunks with lines hidden above them", async () => {
  const fetch = vi.fn(async () => AsyncResult.success(contents));
  const files = reviewFiles(fetch);

  expect(files[1]!.loadContents).toBeUndefined();
  expect(await files[0]!.loadContents!()).toEqual(contents);
  expect(fetch).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      ...turnSource,
      sourceKind: "revision-range",
      changeType: "change",
      oldPath: "settings.py",
      newPath: "settings.py",
    },
  });
});

it("stops asking for a file the server cannot read", async () => {
  const error = new GitCommandError({
    operation: "read",
    command: "git",
    cwd: "/repo",
    detail: "Git output exceeded the size limit.",
  });
  const fetch = vi.fn(async () =>
    AsyncResult.failure<ReviewDiffFileContentsResult, unknown>(Cause.fail(error)),
  );
  const files = reviewFiles(fetch);

  expect(await files[0]!.loadContents!()).toBeNull();
  expect(await files[0]!.loadContents!()).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("names no source for a turn that also changed a tracked repository", () => {
  const diff = "diff --git a/a.py b/a.py\n";
  const repository = { name: "api", repositoryPath: "/repo/api", relativePath: "api", diff };

  expect(reviewTurnDiffSource({ diff, source: turnSource })).toBe(turnSource);
  expect(
    reviewTurnDiffSource({ diff, repositories: [repository], source: turnSource }),
  ).toBeUndefined();
});
