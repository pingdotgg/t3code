import { expect, it } from "vite-plus/test";

import { estimateDraftLines } from "./draftLines.ts";

it("counts a draft's own line breaks and its wrapped lines, up to the editor's limit", () => {
  expect(estimateDraftLines("fix the flaky test", 40, 4)).toBe(1);
  expect(estimateDraftLines("one\ntwo\n\nfour", 40, 4)).toBe(4);
  expect(estimateDraftLines("a".repeat(90), 40, 4)).toBe(3);
  expect(estimateDraftLines("a\n".repeat(50), 40, 4)).toBe(4);
});
