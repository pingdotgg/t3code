import { describe, expect, it, vi } from "vite-plus/test";
import { diffWordsWithSpace } from "diff";
import { AsyncResult } from "effect/reactivity";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  COMPOSER_CONTEXT_LABEL_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  EnvironmentId,
  ProjectId,
  ReviewCommentContextRecord,
  type PullRequestDiffResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";

import { combinePullRequestDiffPages } from "../pull-requests/pullRequestDiffPages";
import { createPullRequestDiffHighlightFiles } from "../pull-requests/pullRequestDiffHighlightFiles";
import {
  buildNativeReviewDiffData,
  buildNativeReviewSnippetRows,
  buildReviewCommentPatch,
  getCachedNativeReviewDiffData,
  reviewCommentDiffText,
} from "./nativeReviewDiffAdapter";
import {
  formatReviewCommentContext,
  parseReviewInlineComments,
  relocateDraftReviewComments,
  type ReviewInlineComment,
} from "./reviewCommentSelection";
import { buildReviewParsedDiff, type ReviewParsedDiff } from "./reviewModel";

vi.mock("diff", { spy: true });

function makeComment(text: string): ReviewInlineComment {
  return {
    id: "comment-1",
    sectionId: "git:working-tree",
    sectionTitle: "Dirty worktree",
    filePath: "example.ts",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "-1",
    text,
    diff: "@@ -1,1 +1,0 @@\n-const before = 1;",
  };
}

function filesPatch(paths: ReadonlyArray<string>) {
  return paths
    .map((path) =>
      [
        `diff --git a/${path} b/${path}`,
        `--- a/${path}`,
        `+++ b/${path}`,
        "@@ -1,2 +1,2 @@",
        '-const first = renderPanel({ label: "before", enabled: true });',
        '-const second = renderPanel({ label: "before", enabled: true });',
        '+const first = renderPanel({ label: "after", enabled: true });',
        '+const second = renderPanel({ label: "after", enabled: true });',
      ].join("\n"),
    )
    .join("\n");
}

describe("buildReviewCommentPatch", () => {
  it("keeps a selection's trailing blank line and whitespace", () => {
    const rows = (diff: string) =>
      buildNativeReviewDiffData(
        buildReviewParsedDiff(
          buildReviewCommentPatch({ ...makeComment("Insert here."), diff }),
          "review-comment-trailing-blank",
        ),
      ).rows.filter((row) => row.kind === "line");

    expect(rows("@@ -3,1 +2,2 @@\n+two\t\n ")).toMatchObject([
      { content: "two\t", change: "add" },
      { content: "", change: "context" },
    ]);
    expect(rows("@@ -4,1 +4,1 @@\n ")).toMatchObject([{ content: "", change: "context" }]);
    expect(reviewCommentDiffText("\n@@ -3,1 +2,2 @@\n+two\t\n \n")).toBe(
      "@@ -3,1 +2,2 @@\n+two\t\n ",
    );
  });
});

describe("buildNativeReviewSnippetRows", () => {
  const snippet = (diff: string) =>
    buildNativeReviewSnippetRows({ id: "selection", diff }).map((row) => [row.change, row.content]);

  it("keeps changed -- and ++ lines but leaves file headers to the raw renderer", () => {
    expect(snippet(" select 1;\n--- note\n+-- new note")).toEqual([
      ["context", "select 1;"],
      ["delete", "-- note"],
      ["add", "-- new note"],
    ]);
    expect(snippet("+++ counter\n-x")).toEqual([
      ["add", "++ counter"],
      ["delete", "x"],
    ]);
    expect(snippet("--- /dev/null avoids disk writes\n--- 1\t2026-01-01\tAlice")).toEqual([
      ["delete", "-- /dev/null avoids disk writes"],
      ["delete", "-- 1\t2026-01-01\tAlice"],
    ]);
    for (const header of [
      "--- old.sql\n+++ new.sql\n-old\n+new",
      "--- /dev/null\n+++ b/foo.ts\n+new",
      "+++ b/foo.ts",
      "--- /dev/null",
      '+++ "b/caf\\303\\251.ts"',
      "--- old.sql\t2026-01-01 00:00:00.000000000 +0000",
    ]) {
      expect(snippet(header)).toEqual([]);
    }
  });
});

describe("buildNativeReviewDiffData languages", () => {
  it.each([
    ["js", "javascript"],
    ["cjs", "javascript"],
    ["mjs", "javascript"],
    ["jsx", "jsx"],
    ["ts", "typescript"],
    ["mts", "typescript"],
    ["cts", "typescript"],
    ["tsx", "tsx"],
  ])("assigns %s files their syntax language when deleted", (extension, language) => {
    const path = `scripts/dev-runner.${extension}`;
    const data = buildNativeReviewDiffData(
      buildReviewParsedDiff(
        [
          `diff --git a/${path} b/${path}`,
          "deleted file mode 100644",
          `--- a/${path}`,
          "+++ /dev/null",
          "@@ -1,2 +0,0 @@",
          '-import process from "node:process";',
          "-const port = process.env.PORT;",
          "",
        ].join("\n"),
        "deleted-script-language",
      ),
    );

    expect(data.files).toMatchObject([{ path, language }]);
    expect(data.rows.filter((row) => row.kind === "line")).toMatchObject([
      { content: 'import process from "node:process";', change: "delete" },
      { content: "const port = process.env.PORT;", change: "delete" },
    ]);
  });
});

describe("getCachedNativeReviewDiffData", () => {
  it("keeps compact identities aligned through page append, filtering, comments, and source lookup", async () => {
    const scope = JSON.stringify({ remote: 'long-target\\"'.repeat(100) });
    const cache = new WeakMap<PullRequestDiffResult, ReviewParsedDiff>();
    const firstPage = {
      cursor: null,
      result: {
        patch: filesPatch(["example.ts", "hidden.test.ts"]),
        truncated: false,
        nextCursor: "next",
      },
    };
    const terminology = sourceControlClients.get("github").changeRequest;
    const first = combinePullRequestDiffPages([firstPage], cache, scope, terminology);
    if (first.kind !== "files") throw new Error("Expected parsed first page");
    const before = getCachedNativeReviewDiffData({ parsedDiff: first });
    const selectedRowId = before.rows.find((row) => row.kind === "line")!.id;
    const combined = combinePullRequestDiffPages(
      [
        firstPage,
        {
          cursor: "next",
          result: { patch: filesPatch(["last.ts"]), truncated: false, nextCursor: null },
        },
      ],
      cache,
      scope,
      terminology,
    );
    if (combined.kind !== "files") throw new Error("Expected parsed appended pages");
    expect(combined.files[0]).toBe(first.files[0]);
    const filtered = {
      ...combined,
      files: combined.files.filter((file) => !file.path.includes(".test.")),
    };
    const input = { parsedDiff: filtered, comments: [makeComment("Feedback")] };
    const data = getCachedNativeReviewDiffData(input);
    expect(getCachedNativeReviewDiffData(input)).toBe(data);
    expect(new Set(data.rows.map((row) => row.id)).size).toBe(data.rows.length);
    expect(data.rows.find((row) => row.id === selectedRowId)).toBe(
      before.rows.find((row) => row.id === selectedRowId),
    );
    // IDs used by native initialFileId/collapse and parsed source lookup share one namespace.
    expect(data.files.map((file) => file.id)).toEqual(filtered.files.map((file) => file.id));
    for (const file of filtered.files) {
      const header = data.rows.find((row) => row.kind === "file" && row.fileId === file.id)!;
      expect(header.filePath).toBe(file.path);
      const lines = file.rows.filter((row) => row.kind === "line");
      for (const [lineIndex, line] of lines.entries()) {
        const nativeId = data.rowIdByCommentLineId.get(line.id)!;
        const row = data.rows.find((row) => row.id === nativeId)!;
        expect(row.fileId).toBe(file.id);
        expect(row.content).toBe(line.content);
        expect(nativeId.length).toBeLessThan(64);
        const target = data.commentTargetsByRowId.get(nativeId)!;
        expect(target.filePath).toBe(file.path);
        expect(target.lines[lineIndex]).toBe(line);
        expect(target.lineIndex).toBe(lineIndex);
        expect(row.wordDiffRanges?.length).toBeGreaterThan(0);
        expect(
          row.wordDiffRanges?.map((range) => row.content!.slice(range.start, range.end)),
        ).toEqual([line.change === "delete" ? "before" : "after"]);
      }
    }
    const commentIndex = data.rows.findIndex((row) => row.id === "comment-1");
    expect(data.rows[commentIndex - 1]!.id).toBe(selectedRowId);
    expect(data.rows[commentIndex]!.fileId).toBe(first.files[0]!.id);

    const target = {
      environmentId: EnvironmentId.make("remote"),
      input: {
        projectId: ProjectId.make("project"),
        repository: "org/repo",
        number: 23,
      },
    };
    const contents = { oldContents: "old source", newContents: "new source" };
    const fetch = vi.fn(async () => AsyncResult.success(contents));
    const highlightFiles = createPullRequestDiffHighlightFiles(
      { target },
      filtered,
      data.files,
      fetch,
    );
    expect(await highlightFiles[1]!.loadContents!()).toBe(contents);
    expect(fetch).toHaveBeenCalledExactlyOnceWith({
      ...target,
      input: { ...target.input, changeType: "change", oldPath: "last.ts", newPath: "last.ts" },
    });
    expect(JSON.stringify(data.rows).length).toBeLessThan(5000);
  });

  it("keeps Pierre's matching lines in the GitHub credential pinning excerpt", () => {
    const parsed = buildReviewParsedDiff(
      [
        "diff --git a/packages/source-control-github/src/server/GitHubPullRequestApi.ts b/packages/source-control-github/src/server/GitHubPullRequestApi.ts",
        "--- a/packages/source-control-github/src/server/GitHubPullRequestApi.ts",
        "+++ b/packages/source-control-github/src/server/GitHubPullRequestApi.ts",
        "@@ -1221,11 +1240,4 @@",
        "-        operation: input.operation,",
        "-        path: input.path,",
        "-        ...(Option.isSome(previous) ? { ifNoneMatch: previous.value.etag } : {}),",
        "-      })",
        "-      .pipe(",
        "-        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {",
        "-          host,",
        "-          token,",
        "-          credentialFingerprint: fingerprint,",
        "-        }),",
        "-      );",
        "+        token,",
        "+        credentialFingerprint: fingerprint,",
        "+      }),",
        "+    );",
        "",
      ].join("\n"),
      "credential-pinning",
    );
    expect(parsed.kind).toBe("files");
    if (parsed.kind !== "files") return;
    expect(
      parsed.files[0]?.rows.find((row) => row.kind === "line" && row.newLineNumber === 1242),
    ).toMatchObject({
      comparison: { change: "delete", tokenIndex: 9 },
    });
    const data = buildNativeReviewDiffData(parsed);
    expect(
      data.rows.find((row) => row.kind === "line" && row.newLineNumber === 1242)?.wordDiffRanges,
    ).toBeUndefined();
  });

  it.each([
    [true, false, "Old file has no newline at end of file."],
    [false, true, "New file has no newline at end of file."],
    [true, true, "Old and new files have no newline at end of file."],
    [false, false, null],
  ])("shows missing-newline notices for old=%s new=%s", (oldMissing, newMissing, notice) => {
    const data = buildNativeReviewDiffData(
      buildReviewParsedDiff(
        [
          "diff --git a/example.ts b/example.ts",
          "--- a/example.ts",
          "+++ b/example.ts",
          "@@ -1 +1 @@",
          "-value",
          ...(oldMissing ? ["\\ No newline at end of file"] : []),
          "+value",
          ...(newMissing ? ["\\ No newline at end of file"] : []),
          "",
        ].join("\n"),
        "native-eof",
      ),
    );
    expect(data.rows.filter((row) => row.kind === "notice").map((row) => row.text)).toEqual(
      notice ? [notice] : [],
    );
    expect(data.rows.filter((row) => row.kind === "line")).toHaveLength(2);
    expect(data.commentTargetsByRowId.size).toBe(2);
  });

  it("keeps cached IDs and targets local to each parsed section and file layout", () => {
    const original = filesPatch(["example.ts", "second.ts"]);
    const variants = [
      buildReviewParsedDiff(original, "first-section"),
      buildReviewParsedDiff(original, "second-section"),
      buildReviewParsedDiff(
        filesPatch(["inserted.ts", "example.ts", "second.ts"]),
        "first-section",
      ),
      buildReviewParsedDiff(filesPatch(["second.ts", "example.ts"]), "first-section"),
      buildReviewParsedDiff(filesPatch(["example.ts"]), "first-section"),
      buildReviewParsedDiff(
        original.replaceAll("@@ -1,2 +1,2 @@", "@@ -7,2 +12,2 @@"),
        "first-section",
      ),
    ];
    for (const diff of [...variants, variants[0]!]) {
      const input = { parsedDiff: diff, comments: [makeComment("Coordinates")] };
      expect(getCachedNativeReviewDiffData(input)).toEqual(buildNativeReviewDiffData(input));
    }
  });

  it("keeps a queued comment on the line it quotes when the diff refreshes", () => {
    const addedLinesPatch = (lines: ReadonlyArray<string>) =>
      [
        "diff --git a/a b/a",
        "--- /dev/null",
        "+++ b/a",
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
      ].join("\n");
    const comment: ReviewInlineComment = {
      ...makeComment("On THREE"),
      filePath: "a",
      startIndex: 2,
      endIndex: 2,
      rangeLabel: "+3",
      diff: "@@ -0,0 +3,1 @@\n+THREE",
    };
    const rowsAfter = (lines: ReadonlyArray<string>) =>
      getCachedNativeReviewDiffData({
        parsedDiff: buildReviewParsedDiff(addedLinesPatch(lines), "git:working-tree"),
        comments: [comment],
      })
        .rows.filter((row) => row.kind === "line" || row.kind === "comment")
        .map((row) =>
          row.kind === "line"
            ? `line ${row.newLineNumber}: ${row.content}`
            : `comment: ${row.commentText}`,
        );

    expect(rowsAfter(["one", "two", "THREE"])).toEqual([
      "line 1: one",
      "line 2: two",
      "line 3: THREE",
      "comment: On THREE",
    ]);
    expect(rowsAfter(["new", "one", "two", "THREE"])).toEqual([
      "line 1: new",
      "line 2: one",
      "line 3: two",
      "line 4: THREE",
      "comment: On THREE",
    ]);
    expect(rowsAfter(["one"])).toEqual(["line 1: one"]);

    // The queued record itself follows, so its chip and the sent message name the new line.
    const filesFor = (lines: ReadonlyArray<string>) => {
      const parsed = buildReviewParsedDiff(addedLinesPatch(lines), "git:working-tree");
      return parsed.kind === "files" ? parsed.files : [];
    };
    const before = filesFor(["one", "two", "THREE"])[0]!;
    const draft = upgradeLegacyContextMessage(
      formatReviewCommentContext(
        {
          sectionId: "git:working-tree",
          sectionTitle: "Dirty worktree",
          filePath: "a",
          lines: before.rows.filter((row) => row.kind === "line"),
          startIndex: 2,
          endIndex: 2,
        },
        "On THREE",
      ),
    );
    const moved = relocateDraftReviewComments(
      draft.text,
      { version: 1, records: draft.records },
      "git:working-tree",
      filesFor(["new", "one", "two", "THREE"]),
    );
    expect(moved?.text).toContain("[a +4]");
    expect(parseReviewInlineComments(moved!.text, moved!.context)).toMatchObject([
      { startIndex: 3, endIndex: 3, rangeLabel: "+4", diff: "@@ -0,0 +4,1 @@\n+THREE" },
    ]);
  });
});

describe("relocateDraftReviewComments limits", () => {
  const isReviewCommentRecord = Schema.is(ReviewCommentContextRecord);
  const fileAt = (path: string, lineNumber: number, content: string) => {
    const parsed = buildReviewParsedDiff(
      [
        `diff --git a/${path} b/${path}`,
        `--- a/${path}`,
        `+++ b/${path}`,
        `@@ -${lineNumber - 1},0 +${lineNumber},1 @@`,
        `+${content}`,
      ].join("\n"),
      `relocate-${lineNumber}`,
    );
    if (parsed.kind !== "files") throw new Error("Expected a parsed file");
    return parsed.files[0]!;
  };
  const relocate = (path: string, content: string) => {
    const draft = upgradeLegacyContextMessage(
      formatReviewCommentContext(
        {
          sectionId: "git:working-tree",
          sectionTitle: "Dirty worktree",
          filePath: path,
          lines: fileAt(path, 1, content).rows.filter((row) => row.kind === "line"),
          startIndex: 0,
          endIndex: 0,
        },
        "note",
      ),
    );
    expect(isReviewCommentRecord(draft.records[0])).toBe(true);
    return relocateDraftReviewComments(
      draft.text,
      { version: 1, records: draft.records },
      "git:working-tree",
      [fileAt(path, 1000, content)],
    )?.context.records[0];
  };

  it("keeps a moved comment's label within its limit when line numbers grow", () => {
    const moved = relocate(`${"a".repeat(COMPOSER_CONTEXT_LABEL_MAX_CHARS - 6)}.ts`, "x");

    expect(moved).toMatchObject({ rangeLabel: "+1000" });
    expect(isReviewCommentRecord(moved)).toBe(true);
  });

  it("leaves a comment in place when its moved quote would no longer fit", () => {
    const content = "x".repeat(
      COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS - "@@ -0,0 +1,1 @@\n+".length,
    );

    expect(relocate("a.ts", content)).toBeUndefined();
  });
});

describe("buildNativeReviewDiffData row bound", () => {
  function singleFilePatch(path: string, lineCount: number) {
    return [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -0,0 +1,${lineCount} @@`,
      ...Array.from({ length: lineCount }, (_, index) => `+const value${index} = ${index};`),
    ].join("\n");
  }

  it("caps each huge file excerpt while preserving full counts and ordinary files", () => {
    const data = buildNativeReviewDiffData(
      buildReviewParsedDiff(
        [singleFilePatch("huge.ts", 200_000), singleFilePatch("ordinary.ts", 1_000)].join("\n"),
        "native-review-row-bound",
      ),
    );
    const hugeHeader = data.rows.find((row) => row.kind === "file" && row.filePath === "huge.ts");
    const ordinaryHeader = data.rows.find(
      (row) => row.kind === "file" && row.filePath === "ordinary.ts",
    );
    expect(hugeHeader).toMatchObject({ additions: 200_000, deletions: 0 });
    expect(ordinaryHeader).toMatchObject({ additions: 1_000, deletions: 0 });
    expect(data).toMatchObject({ additions: 201_000, deletions: 0 });
    const hugeRows = data.rows.filter((row) => row.fileId === hugeHeader?.fileId);
    expect(hugeRows.filter((row) => row.kind === "line" || row.kind === "hunk")).toHaveLength(
      100_000,
    );
    expect(hugeRows.at(-2)).toMatchObject({ kind: "line", newLineNumber: 99_999 });
    expect(hugeRows.at(-1)).toMatchObject({
      kind: "notice",
      text: "This diff is too large to show in full.",
    });
    const ordinaryRows = data.rows.filter((row) => row.fileId === ordinaryHeader?.fileId);
    expect(ordinaryRows.filter((row) => row.kind === "line")).toHaveLength(1_000);
    expect(ordinaryRows.at(-1)).toMatchObject({
      kind: "line",
      newLineNumber: 1_000,
      content: "const value999 = 999;",
    });
    expect(ordinaryRows.some((row) => row.kind === "notice")).toBe(false);
  });
});

describe("buildReviewCommentPatch", () => {
  it("keeps a decoded tab in the filename of a chat diff excerpt", () => {
    const filePath = "review\tnotes.ts";
    const patch = buildReviewCommentPatch({
      id: "comment-tab",
      sectionId: "turn:1",
      sectionTitle: "Turn 1",
      filePath,
      startIndex: 0,
      endIndex: 1,
      rangeLabel: "L1",
      text: "Review this change",
      diff: "@@ -1 +1 @@\n-before\n+after",
    });

    const parsed = buildReviewParsedDiff(patch, "comment-tab");
    expect(parsed.kind === "files" ? parsed.files[0]?.path : null).toBe(filePath);
  });
});

describe("buildNativeReviewDiffData word comparison bound", () => {
  function modifiedFilePatch(pairCount: number, contextCount = 0) {
    const lineCount = pairCount + contextCount;
    return [
      "diff --git a/example.ts b/example.ts",
      "--- a/example.ts",
      "+++ b/example.ts",
      `@@ -1,${lineCount} +1,${lineCount} @@`,
      ...Array.from({ length: contextCount }, (_, index) => ` const context${index} = true;`),
      ...Array.from(
        { length: pairCount },
        (_, index) => `-const value${index} = renderPanel({ label: "before", enabled: true });`,
      ),
      ...Array.from(
        { length: pairCount },
        (_, index) => `+const value${index} = renderPanel({ label: "after", enabled: true });`,
      ),
    ].join("\n");
  }

  it("bounds eager word comparisons without truncating a large modified file", () => {
    const parsedDiff = buildReviewParsedDiff(modifiedFilePatch(20_000), "native-word-bound");
    const comparisons = vi.mocked(diffWordsWithSpace).mockClear();
    const data = buildNativeReviewDiffData(parsedDiff);

    expect(comparisons).toHaveBeenCalledTimes(1_000);
    expect(data).toMatchObject({ additions: 20_000, deletions: 20_000 });
    const lines = data.rows.filter((row) => row.kind === "line");
    expect(lines).toHaveLength(40_000);
    expect(data.rows.some((row) => row.kind === "notice")).toBe(false);
    for (const offset of [0, 20_000]) {
      expect(lines[offset]?.wordDiffRanges?.length).toBeGreaterThan(0);
      expect(lines[offset + 999]?.wordDiffRanges?.length).toBeGreaterThan(0);
      expect(lines[offset + 1_000]?.wordDiffRanges).toBeUndefined();
    }
    expect(lines.at(-1)).toMatchObject({
      content: 'const value19999 = renderPanel({ label: "after", enabled: true });',
      newLineNumber: 20_000,
    });
    expect(data.commentTargetsByRowId.size).toBe(40_000);
    expect(data.commentTargetsByRowId.get(lines.at(-1)!.id)?.lineIndex).toBe(39_999);
  });

  it.each([0, 20_000])("preserves small word differences with %s context rows", (contextCount) => {
    const parsedDiff = buildReviewParsedDiff(
      modifiedFilePatch(2, contextCount),
      "native-word-context",
    );
    const comparisons = vi.mocked(diffWordsWithSpace).mockClear();
    const data = buildNativeReviewDiffData(parsedDiff);

    expect(comparisons).toHaveBeenCalledTimes(2);
    const changes = data.rows.filter((row) => row.kind === "line" && row.change !== "context");
    expect(changes).toHaveLength(4);
    for (const row of changes) {
      expect(
        row.wordDiffRanges?.map((range) => row.content!.slice(range.start, range.end)),
      ).toEqual([row.change === "delete" ? "before" : "after"]);
    }
  });
});

describe("buildNativeReviewDiffData rewritten line pairs", () => {
  function pairsPatch(pairs: ReadonlyArray<readonly [string, string]>) {
    return [
      "diff --git a/pairs.ts b/pairs.ts",
      "--- a/pairs.ts",
      "+++ b/pairs.ts",
      `@@ -1,${pairs.length} +1,${pairs.length} @@`,
      ...pairs.map(([deletion]) => `-${deletion}`),
      ...pairs.map(([, addition]) => `+${addition}`),
    ].join("\n");
  }

  function highlights(pairs: ReadonlyArray<readonly [string, string]>) {
    const data = buildNativeReviewDiffData(buildReviewParsedDiff(pairsPatch(pairs), "pairs"));
    return data.rows
      .filter((row) => row.kind === "line")
      .map((row) => row.wordDiffRanges?.map((range) => row.content!.slice(range.start, range.end)));
  }

  it("skips word matching for pairs no highlight can fit, still charging the pair budget", () => {
    const rewritten = Array.from(
      { length: 1_000 },
      (_, index) =>
        [`return legacyValue${index} ?? fallback;`, `throw new Error("x${index}");`] as const,
    );
    const similar = ['const label = "before";', 'const label = "after";'] as const;
    const comparisons = vi.mocked(diffWordsWithSpace).mockClear();
    const lines = highlights([...rewritten, similar]);

    expect(comparisons.mock.calls.length, "rewritten pairs reached jsdiff").toBe(0);
    expect(lines.every((ranges) => ranges === undefined)).toBe(true);
  });

  it("keeps highlights at the coverage and range limits and on one side of an uneven edit", () => {
    const pairs = [
      // 9 of 20 non-space characters change on each side: exactly 45%, then 50%.
      ["bbbbbbbbb aaaaaaaaaaa", "aaaaaaaaaaa ccccccccc"],
      ["aaaaaaaaaa bbbbbbbbbb", "aaaaaaaaaa cccccccccc"],
      ["aa, bb, cc, dd, ee", "aa; bb; cc; dd; ee"],
      ["aa, bb, cc, dd, ee, ff", "aa; bb; cc; dd; ee; ff"],
      ["value = old;", "value = completelyDifferentName();"],
    ] as const;
    const lines = highlights(pairs);

    expect(lines.slice(0, pairs.length), "deletion highlights").toEqual([
      ["bbbbbbbbb"],
      undefined,
      [",", ",", ",", ","],
      undefined,
      ["old"],
    ]);
    expect(lines.slice(pairs.length), "addition highlights").toEqual([
      ["ccccccccc"],
      undefined,
      [";", ";", ";", ";"],
      undefined,
      undefined,
    ]);
  });
});
