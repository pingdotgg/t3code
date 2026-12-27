import { describe, expect, it } from "vite-plus/test";

import {
  LATEST_TURN_SECTION_ID,
  resolveReviewSelectedSectionId,
  reviewDefaultSectionFor,
  reviewFollowsLatestTurn,
} from "./reviewSectionSelection.ts";

function makeSection(id: string) {
  return { id, kind: id.startsWith("turn:") ? "turn" : "branch-range" } as const;
}

describe("resolveReviewSelectedSectionId", () => {
  const turn = makeSection("turn:2");
  const changes = makeSection("git:branch-range");

  it("shows the default while the picked section loads and returns to the pick once it does", () => {
    expect(resolveReviewSelectedSectionId([changes], "turn:2")).toBe("git:branch-range");
    expect(resolveReviewSelectedSectionId([turn, changes], "turn:2")).toBe("turn:2");
  });

  it("opens on the kind picked last, falling back to Changes while it is missing", () => {
    const olderTurn = makeSection("turn:1");
    const sections = [turn, olderTurn, changes];
    expect(reviewDefaultSectionFor(sections, "turn:2")).toBe("latest-turn");
    expect(reviewDefaultSectionFor(sections, "turn:1")).toBeNull();
    expect(reviewDefaultSectionFor(sections, "git:branch-range")).toBe("branch-range");
    expect(resolveReviewSelectedSectionId(sections, null, "latest-turn")).toBe("turn:2");
    expect(resolveReviewSelectedSectionId([changes], null, "latest-turn")).toBe("git:branch-range");
    expect(resolveReviewSelectedSectionId(sections, "turn:1", "latest-turn")).toBe("turn:1");
  });

  it("follows new turns after Latest turn is picked, and keeps a turn picked by number", () => {
    const newerTurn = makeSection("turn:3");
    expect(reviewDefaultSectionFor([turn, changes], LATEST_TURN_SECTION_ID)).toBe("latest-turn");
    expect(resolveReviewSelectedSectionId([turn, changes], LATEST_TURN_SECTION_ID)).toBe("turn:2");
    expect(resolveReviewSelectedSectionId([newerTurn, turn, changes], LATEST_TURN_SECTION_ID)).toBe(
      "turn:3",
    );
    expect(resolveReviewSelectedSectionId([newerTurn, turn, changes], "turn:2")).toBe("turn:2");
    expect(reviewFollowsLatestTurn([turn, changes], LATEST_TURN_SECTION_ID)).toBe(true);
    expect(reviewFollowsLatestTurn([turn, changes], null, "latest-turn")).toBe(true);
    expect(reviewFollowsLatestTurn([turn, changes], "turn:2", "latest-turn")).toBe(false);
    expect(reviewFollowsLatestTurn([turn, changes], null, "branch-range")).toBe(false);
  });
});
