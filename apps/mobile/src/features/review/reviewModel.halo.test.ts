import { describe, expect, it } from "vite-plus/test";

import { buildReviewSectionItems } from "./reviewModel";

describe("buildReviewSectionItems", () => {
  it("keeps a failed or loading git source selectable beside the other one", () => {
    const source = (kind: "working-tree" | "branch-range") => ({
      id: kind,
      kind,
      title: kind === "working-tree" ? "Uncommitted" : "Changes",
      baseRef: "HEAD",
      headRef: null,
      diff: "diff --git a/a.ts b/a.ts\n",
      diffHash: "hash",
      truncated: false,
    });
    const build = (
      gitSections: ReadonlyArray<ReturnType<typeof source>>,
      gitSectionStates: Parameters<typeof buildReviewSectionItems>[0]["gitSectionStates"],
      gitRepositoryCwd?: string,
    ) =>
      buildReviewSectionItems({
        checkpoints: [],
        gitRepositoryCwd,
        gitSections,
        turnDiffById: {},
        gitSectionStates,
      }).map((section) => [section.id, section.diff === null, section.isLoading]);

    expect(
      build([source("working-tree")], { "working-tree": null, "branch-range": "failed" }),
    ).toEqual([
      ["git:working-tree", false, false],
      ["git:branch-range", true, false],
    ]);
    expect(
      build([source("branch-range")], { "working-tree": "loading", "branch-range": null }),
    ).toEqual([
      ["git:working-tree", true, true],
      ["git:branch-range", false, false],
    ]);
    expect(
      build(
        [source("branch-range")],
        { "working-tree": "loading", "branch-range": null },
        "/work/api",
      ),
    ).toEqual([
      ["git:working-tree:/work/api", true, true],
      ["git:branch-range:/work/api", false, false],
    ]);
  });
});
