import type { ReviewDiffFileStat, ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { createReviewFileRows, reviewPatchGaps, visibleReviewNotices } from "./reviewFileRows.ts";

const stat = (path: string, additions: number): ReviewDiffFileStat => ({
  path,
  previousPath: null,
  changeType: "new",
  additions,
  deletions: 0,
});

describe("review file rows", () => {
  it("lists every file of the preview, whatever its patch holds", () => {
    const rowFor = createReviewFileRows<{
      readonly id: string;
      readonly path: string;
      readonly rows: string[];
    }>();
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
      parsed: { kind: "files" as const, files: [{ id: "patch", path: "new.ts", rows: ["+new"] }] },
    });
    const files = [
      {
        stat: stat("large.md", 20_000),
        patch: null,
        partial: { id: "cut", path: "large.md", rows: ["+first"] },
      },
      { stat: stat("new.ts", 1), patch: loaded },
      { stat: stat("server.key", 0), patch: AsyncResult.fail("unreadable") },
    ];
    const build = () =>
      files.map((file) =>
        rowFor({ ...file, diffHash: "preview", locale: "en", notice: (notice) => notice }),
      );
    const rows = build();
    expect(rows).toMatchObject([
      { id: "cut", additions: 20_000, rows: ["+first"], notice: "loading" },
      { id: "new.ts", additions: 1, rows: ["+new"] },
      { id: "server.key", additions: 0, rows: [], notice: "failed" },
    ]);
    expect(rows[1]).not.toHaveProperty("notice");
    build().forEach((row, index) => expect(row).toBe(rows[index]));
  });

  it("asks only for what the preview's patch lacks, wherever it is on screen", () => {
    const shown = ["a", "b", "c", "d", "z"].map((path) => ({ id: `patch:${path}`, path }));
    const files = [...["a", "b", "c", "d"].map((path) => stat(path, 1)), stat("z", 40_000)];
    const unreadable = stat("server.key", 0);
    const gaps = reviewPatchGaps({
      files: [...files, unreadable],
      shown,
      patch: "+abc\n",
      lastFileLines: 23_894,
    });
    expect(gaps).toEqual([{ stat: files[4], partial: shown[4] }, { stat: unreadable }]);
    const whole = { files, shown, lastFileLines: 40_000 };
    expect(reviewPatchGaps({ ...whole, patch: "+abc\n" })).toEqual([]);
    expect(reviewPatchGaps({ ...whole, patch: "+ab" })).toEqual([gaps[0]]);

    const rows = ["new-1", "new-2", "new-3", "new-4", "new-5"].flatMap((fileId) => [
      { kind: "file", fileId },
      { kind: "notice", fileId },
    ]);
    const visible = { rows, firstRowIndex: 0, lastRowIndex: 7, collapsed: new Set(["new-2"]) };
    expect(visibleReviewNotices(visible)).toEqual(["new-1", "new-3", "new-4"]);
  });
});
