import { describe, expect, it } from "vite-plus/test";
import { viewedOverlay } from "./pullRequestFilesViewed";

describe("viewedOverlay", () => {
  it("yields a landed press to the next completed read, even one with unchanged data", () => {
    const presses = { "a.ts": { viewed: true, version: 1, awaitingReadAfter: 3 } };
    expect(viewedOverlay(presses, 3, null)).toEqual({ "a.ts": true });
    expect(viewedOverlay(presses, 4, null)).toEqual({});
  });

  it("keeps a saved mark a truncated read leaves out", () => {
    const presses = {
      "listed.ts": { viewed: true, version: 1, awaitingReadAfter: 3 },
      "omitted.ts": { viewed: true, version: 1, awaitingReadAfter: 3 },
      "unmarked.ts": { viewed: false, version: 1, awaitingReadAfter: 3 },
    };
    const files = [{ path: "listed.ts", state: "dismissed" as const }];
    expect(viewedOverlay(presses, 4, { files, truncated: true })).toEqual({ "omitted.ts": true });
    expect(viewedOverlay(presses, 4, { files, truncated: false })).toEqual({});
  });
});
