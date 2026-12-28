import type { ReviewDiffFileStat, ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { createReviewFileRows, shownPatchIndices } from "./reviewFileRows.ts";

const stat = (path: string, additions: number): ReviewDiffFileStat => ({
  path,
  previousPath: null,
  changeType: "new",
  additions,
  deletions: 0,
});

describe("review file rows", () => {
  it("lists every file of the preview, whatever its patch holds", () => {
    const rowFor = createReviewFileRows<{ readonly path: string; readonly rows: string[] }>();
    const source: ReviewDiffPreviewSource = {
      id: "working-tree",
      kind: "working-tree",
      title: "Uncommitted",
      baseRef: "HEAD",
      headRef: null,
      diff: "",
      diffHash: "patch",
      truncated: false,
    };
    const loaded = AsyncResult.success({
      source,
      parsed: { kind: "files" as const, files: [{ path: "new.ts", rows: ["+new"] }] },
    });
    const files = [
      { stat: stat("large.md", 20_000), patch: null },
      { stat: stat("new.ts", 1), patch: loaded },
      { stat: stat("server.key", 0), patch: AsyncResult.fail("unreadable") },
    ];
    const build = () =>
      files.map((file) =>
        rowFor({ ...file, diffHash: "preview", locale: "en", notice: (notice) => notice }),
      );
    const rows = build();
    expect(rows).toMatchObject([
      { id: "large.md", additions: 20_000, rows: [], notice: "loading" },
      { id: "new.ts", additions: 1, rows: ["+new"] },
      { id: "server.key", additions: 0, rows: [], notice: "failed" },
    ]);
    expect(rows[1]).not.toHaveProperty("notice");
    build().forEach((row, index) => expect(row).toBe(rows[index]));
  });

  it("loads patches for the files the review will show, skipping hidden tests", () => {
    const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.ts", "e.test.ts", "f.ts", "g.ts"].map(
      (path) => ({ path }),
    );
    expect(shownPatchIndices(files, true, null)).toEqual([3, 5, 6]);
    expect(shownPatchIndices(files, true, 5, 1)).toEqual([5]);
    expect(shownPatchIndices(files, true, 5)).toEqual([5, 6]);
    expect(shownPatchIndices(files, true, 4)).toEqual([4]);
    expect(shownPatchIndices(files, false, null)).toEqual([0, 1, 2]);
  });
});
