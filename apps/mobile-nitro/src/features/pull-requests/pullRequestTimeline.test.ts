import { describe, expect, it } from "@effect/vitest";

import { pullRequestActivityEvents } from "./pullRequestTimeline";

describe("pullRequestActivityEvents", () => {
  it("lists commits made in the same second newest first, and oldest first when asked", () => {
    // Activity commits come oldest first; git keeps commit times to the second.
    const activity = {
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [],
      commits: ["first", "second"].map((oid) => ({
        oid,
        messageHeadline: oid,
        committedDate: "2026-07-02T08:40:45Z",
      })),
    };
    const order = (newestFirst: boolean) =>
      pullRequestActivityEvents(activity, newestFirst).map((event) => event.key);
    expect(order(true)).toEqual(["commit:second", "commit:first"]);
    expect(order(false)).toEqual(["commit:first", "commit:second"]);
  });
});
