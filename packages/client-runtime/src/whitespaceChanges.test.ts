import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { expect, it } from "vite-plus/test";

import { hideWhitespaceChanges } from "./whitespaceChanges.ts";

it("keeps real changes and turns whitespace-only ones into context", () => {
  const [file] = parsePatchFiles(
    [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,4 +1,5 @@",
      " start",
      "-if (a) {",
      "-old();",
      "+  if (a) {",
      "+next();",
      "+added();",
      " end",
      "",
    ].join("\n"),
  )[0]!.files;
  const hidden = hideWhitespaceChanges(file!);

  expect(hidden.hunks[0]).toMatchObject({ additionLines: 2, deletionLines: 1 });
  expect(
    hidden.hunks[0]!.hunkContent.map((block) =>
      block.type === "context" ? block.lines : [block.deletions, block.additions],
    ),
  ).toEqual([2, [1, 2], 1]);
});
