import { highlightCode } from "../../lib/highlights";

import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { highlightNativeReviewDiffVisibleRows } from "../diffs/nativeReviewDiffHighlighter";
import type { NativeReviewDiffFile } from "../diffs/nativeReviewDiffTypes";
import type { ReviewParsedDiff, ReviewRenderableFile } from "../review/reviewModel";
import { combinePullRequestDiffPages } from "./pullRequestDiffPages";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  createPullRequestDiffHighlightCache,
  createPullRequestDiffHighlightFiles,
} from "./pullRequestDiffHighlightFiles";

vi.mock("react-native-nitro-modules", async () => {
  const { createWasmHighlightsModule } = await import("../../lib/highlights.testing");
  const highlights = createWasmHighlightsModule();
  return { NitroModules: { hasHybridObject: () => true, createHybridObject: () => highlights } };
});

const target = {
  environmentId: EnvironmentId.make("remote-environment"),
  input: {
    projectId: ProjectId.make("project"),
    repository: "org/repo",
    number: 23,
    host: "forge.example.com",
  },
};

function file(id: string, path: string, previousPath: string | null): ReviewRenderableFile {
  return {
    id,
    path,
    previousPath,
    cacheKey: id,
    changeType: previousPath ? "rename-changed" : "change",
    additions: 1,
    deletions: 1,
    languageHint: "typescript",
    additionLines: [],
    deletionLines: [],
    rows: [],
  };
}

function setup() {
  const parsed = {
    kind: "files",
    fileCount: 2,
    additions: 2,
    deletions: 2,
    notice: null,
    files: [file("selected", "renderer.ts", "old-renderer.ts"), file("unseen", "unseen.ts", null)],
  } satisfies ReviewParsedDiff;
  const files: NativeReviewDiffFile[] = parsed.files.map((file) => ({
    id: file.id,
    path: file.path,
    language: "typescript",
    additions: 1,
    deletions: 1,
  }));
  return { parsed, files };
}

it("loads only the selected PR file using its remote target, commit, and rename paths", async () => {
  const { parsed, files } = setup();
  const contents = {
    oldContents: "/* Previous renderer\nconst removed = 1;\n*/",
    newContents: "const heading = `Current renderer\nWelcome to the workspace.\n`;",
  };
  const fetch = vi.fn(async () => AsyncResult.success(contents));
  const loaded = createPullRequestDiffHighlightFiles(
    { target, commit: "abc123" },
    parsed,
    files,
    fetch,
  );
  expect(fetch).not.toHaveBeenCalled();
  const rows = [
    {
      kind: "line" as const,
      id: "removed",
      fileId: "selected",
      change: "delete" as const,
      oldLineNumber: 2,
      newLineNumber: null,
      content: "const removed = 1;",
    },
    {
      kind: "line" as const,
      id: "added",
      fileId: "selected",
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber: 2,
      content: "Welcome to the workspace.",
    },
    {
      kind: "line" as const,
      id: "unseen",
      fileId: "unseen",
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber: 1,
      content: "export const unseen = true;",
    },
  ];
  const result = await highlightNativeReviewDiffVisibleRows({
    rows,
    files: loaded,
    scheme: "dark",
    firstRowIndex: 0,
    lastRowIndex: 1,
    overscanRows: 0,
  });
  expect(fetch.mock.calls).toEqual([
    [
      {
        ...target,
        input: {
          ...target.input,
          commit: "abc123",
          changeType: "rename-changed",
          oldPath: "old-renderer.ts",
          newPath: "renderer.ts",
        },
      },
    ],
  ]);
  expect(result.tokensByRowId.removed).toEqual(
    highlightCode(contents.oldContents, "typescript", "dark")[1],
  );
  expect(result.tokensByRowId.added).toEqual(
    highlightCode(contents.newContents, "typescript", "dark")[1],
  );
  expect(result.tokensByRowId.unseen).toBeUndefined();
  expect(await loaded[0]!.loadContents!()).toBe(contents);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([["characters", 2, 4_500_000]])(
  "shares the source cache's aggregate %s budget across appended pages",
  async (_name, count, size) => {
    const { parsed, files } = setup();
    const cache = createPullRequestDiffHighlightCache();
    const contents = { oldContents: "", newContents: "x".repeat(size) };
    const fetch = vi.fn(async () => AsyncResult.success(contents));
    const first = createPullRequestDiffHighlightFiles({ target }, parsed, files, fetch, cache);
    expect(await first[0]!.loadContents!()).toBe(contents);
    let next = first;
    for (let i = 1; i < count; i++) {
      const appended = file(`page-${i}`, `page-${i}.ts`, null);
      parsed.files.push(appended);
      files.push({ ...files[0]!, id: appended.id, path: appended.path });
      next = createPullRequestDiffHighlightFiles(
        { target },
        { ...parsed },
        [...files],
        fetch,
        cache,
      );
      expect(await next.at(-1)!.loadContents!()).toBe(contents);
    }
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(await next[0]!.loadContents!()).toBe(contents);
    expect(fetch).toHaveBeenCalledTimes(count + 1);
  },
);

function addedPatch(body: string, header = "@@ -0,0 +1,2 @@") {
  return `diff --git a/file.c b/file.c\nnew file mode 100644\n--- /dev/null\n+++ b/file.c\n${header}\n${body}`;
}

function loadPatch(patch: string, truncated = false) {
  const parsed = combinePullRequestDiffPages(
    [{ cursor: null, result: { patch, truncated, nextCursor: null } }],
    new WeakMap(),
    "complete-source",
    sourceControlClients.get("github").changeRequest,
  );
  if (parsed.kind !== "files") throw new Error("Expected parsed files");
  const files = parsed.files.map((file) => ({
    id: file.id,
    path: file.path,
    language: "c" as const,
    additions: file.additions,
    deletions: file.deletions,
  }));
  const authoritative = { oldContents: "provider old", newContents: "provider new" };
  const fetch = vi.fn(async () => AsyncResult.success(authoritative));
  const loaded = createPullRequestDiffHighlightFiles({ target }, parsed, files, fetch);
  return { loaded, fetch, authoritative };
}

it.each([["LF", "+first\n+last\n", "first\nlast\n"]])(
  "preserves %s for complete additions and deletions",
  async (_name, body, source) => {
    for (const emptyStart of [0, 1]) {
      const added = addedPatch(body, `@@ -${emptyStart},0 +1,2 @@`);
      const deleted = added
        .replace("new file mode", "deleted file mode")
        .replace("--- /dev/null\n+++ b/file.c", "--- a/file.c\n+++ /dev/null")
        .replace(`@@ -${emptyStart},0 +1,2 @@`, `@@ -1,2 +${emptyStart},0 @@`);
      const deletionPatch = deleted.replace(body, body.replace(/\+/g, "-"));
      for (const [patch, expected] of [
        [added, { oldContents: "", newContents: source }],
        [deletionPatch, { oldContents: source, newContents: "" }],
      ] as const) {
        const { loaded, fetch } = loadPatch(patch);
        expect(await loaded[0]!.loadContents!()).toEqual(expected);
        expect(fetch).not.toHaveBeenCalled();
      }
    }
  },
);

it.each([
  ["too few lines", addedPatch("+first\n", "@@ -0,0 +1,2 @@")],
  ["context", addedPatch(" first\n+last\n", "@@ -1 +1,2 @@")],
])("uses authoritative RPC source when completeness is unproven: %s", async (_name, patch) => {
  const { loaded, fetch, authoritative } = loadPatch(patch);
  expect(await loaded[0]!.loadContents!()).toBe(authoritative);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([
  [
    "added",
    "--- /dev/null\n+++ b/new project/part1.ts\t\n@@ -0,0 +1,2 @@\n+first\n+last\n",
    { oldContents: "", newContents: "first\nlast\n" },
  ],
  [
    "deleted",
    "--- a/new project/part1.ts\t\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-last\n",
    { oldContents: "first\nlast\n", newContents: "" },
  ],
])(
  "highlights a complete %s file from the patch when git tabs a header path with a space",
  async (kind, body, expected) => {
    const patch = `diff --git a/new project/part1.ts b/new project/part1.ts\n${kind === "added" ? "new" : "deleted"} file mode 100644\nindex 0000000..8bad369\n${body}`;
    const { loaded, fetch } = loadPatch(patch);
    expect(await loaded[0]!.loadContents!()).toEqual(expected);
    expect(fetch).not.toHaveBeenCalled();
  },
);
