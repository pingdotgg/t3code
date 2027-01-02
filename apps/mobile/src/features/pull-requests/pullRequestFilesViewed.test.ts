import { NO_FILES_VIEWED_READS } from "@t3tools/client-runtime/pull-request-files-viewed";
import { describe, expect, it } from "vite-plus/test";
import { viewedOverlay } from "./pullRequestFilesViewed";

describe("viewedOverlay", () => {
  it("yields a landed press to the next completed read, even one with unchanged data", () => {
    const presses = { "a.ts": { viewed: true, version: 1, awaitingReadAfter: 3 } };
    const reads = (count: number) => ({ ...NO_FILES_VIEWED_READS, count, complete: count });
    expect(viewedOverlay(presses, reads(3))).toEqual({ "a.ts": true });
    expect(viewedOverlay(presses, reads(4))).toEqual({});
  });
});
