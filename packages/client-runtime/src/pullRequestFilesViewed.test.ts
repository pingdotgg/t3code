import type { PullRequestFileViewedState } from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  isViewedPressAnswered,
  NO_FILES_VIEWED_READS,
  recordFilesViewedRead,
} from "./pullRequestFilesViewed.ts";

const read = (truncated: boolean, ...paths: ReadonlyArray<string>) => ({
  files: paths.map((path) => ({ path, state: "dismissed" as PullRequestFileViewedState })),
  truncated,
});

describe("isViewedPressAnswered", () => {
  it("lets a truncated read answer only for the marks it lists", () => {
    const reads = recordFilesViewedRead(NO_FILES_VIEWED_READS, read(true, "a.ts"));
    expect(isViewedPressAnswered(reads, "a.ts", true, 0)).toBe(true);
    expect(isViewedPressAnswered(reads, "b.ts", true, 0)).toBe(false);
    expect(isViewedPressAnswered(reads, "b.ts", false, 0)).toBe(true);
    const complete = recordFilesViewedRead(reads, read(false));
    expect(isViewedPressAnswered(complete, "b.ts", true, 0)).toBe(true);
  });

  it("does not bring an answered mark back when a later truncated read leaves it out", () => {
    const listed = recordFilesViewedRead(NO_FILES_VIEWED_READS, read(true, "a.ts"));
    const omitted = recordFilesViewedRead(listed, read(true, "b.ts"));
    expect(isViewedPressAnswered(omitted, "a.ts", true, 0)).toBe(true);
    expect(isViewedPressAnswered(omitted, "a.ts", true, 1)).toBe(false);
  });
});
