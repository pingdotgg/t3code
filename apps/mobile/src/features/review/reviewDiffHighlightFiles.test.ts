import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ReviewDiffFileContentsResult } from "@t3tools/contracts/review";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import { buildNativeReviewDiffData } from "./nativeReviewDiffAdapter";
import { createReviewDiffHighlightFiles } from "./reviewDiffHighlightFiles";
import { buildReviewParsedDiff } from "./reviewModel";

const source = {
  environmentId: EnvironmentId.make("environment"),
  cwd: "/repo",
  sourceKind: "revision-range" as const,
  baseRef: "turn-start",
  headRef: "refs/t3/turn/2",
  diffKey: "turn:2",
};
const docstring = (line: string) =>
  ["def load():", '    """', "    Reads settings.", "", "    Notes:", line, '    """', ""].join(
    "\n",
  );
const oldContents = docstring("    the result is not a dict of dicts");
const newContents = docstring("    the result is and is not a dict");
const patch = [
  "diff --git a/settings.py b/settings.py",
  "--- a/settings.py",
  "+++ b/settings.py",
  "@@ -5,3 +5,3 @@ def load():",
  "     Notes:",
  "-    the result is not a dict of dicts",
  "+    the result is and is not a dict",
  '     """',
  "diff --git a/top.py b/top.py",
  "--- a/top.py",
  "+++ b/top.py",
  "@@ -1,2 +1,2 @@",
  "-x = 1",
  "+x = 2",
  " y = 3",
  "",
].join("\n");

function setup() {
  const parsed = buildReviewParsedDiff(patch, "scope");
  const data = buildNativeReviewDiffData(parsed);
  return { parsed, data };
}

it("reads whole files only for hunks with lines hidden above them", async () => {
  const { parsed, data } = setup();
  const fetch = vi.fn(async () => AsyncResult.success({ oldContents, newContents }));
  const files = createReviewDiffHighlightFiles(source, parsed, data.files, fetch);

  expect(files[1]!.loadContents).toBeUndefined();
  expect(await files[0]!.loadContents!()).toEqual({ oldContents, newContents });
  expect(fetch).toHaveBeenCalledExactlyOnceWith({
    environmentId: source.environmentId,
    input: {
      cwd: "/repo",
      sourceKind: "revision-range",
      changeType: "change",
      baseRef: "turn-start",
      headRef: "refs/t3/turn/2",
      oldPath: "settings.py",
      newPath: "settings.py",
    },
  });
});

it("stops asking for a file the server cannot read", async () => {
  const { parsed, data } = setup();
  const error = new GitCommandError({
    operation: "read",
    command: "git",
    cwd: "/repo",
    detail: "Git output exceeded the size limit.",
  });
  const fetch = vi.fn(async () =>
    AsyncResult.failure<ReviewDiffFileContentsResult, GitCommandError>(Cause.fail(error)),
  );
  const files = createReviewDiffHighlightFiles(source, parsed, data.files, fetch);

  expect(await files[0]!.loadContents!()).toBeNull();
  expect(await files[0]!.loadContents!()).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});
