import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_FIND_SEARCH,
  type FindSearch,
  stepFindMatch,
  withActiveFindMatch,
} from "./RenderedMarkdownFind.logic.ts";

const START = { row: 0, occurrence: 0 };

describe("rendered Markdown find", () => {
  it("steps through rows in both directions and wraps at the ends", () => {
    const search: FindSearch = {
      ...EMPTY_FIND_SEARCH,
      indexed: [2, 0, 3000],
      active: { row: 0, occurrence: 1 },
    };
    expect(stepFindMatch(search, 1, 3)).toEqual({ row: 2, occurrence: 0 });
    expect(stepFindMatch(search, -1, 3)).toEqual({ row: 0, occurrence: 0 });
    expect(stepFindMatch({ ...search, active: START }, -1, 3)).toEqual({
      row: 2,
      occurrence: 2999,
    });
    expect(stepFindMatch({ ...search, active: { row: 2, occurrence: 2999 } }, 1, 3)).toEqual(START);
  });

  it("keeps the active match in a row outside the DOM while the file is counted again", () => {
    // Rows 2 and 3 are mounted. Row 1 holds the active match and has no count yet.
    const recount: FindSearch = {
      ...EMPTY_FIND_SEARCH,
      measured: new Map([
        [2, 1],
        [3, 1],
      ]),
      active: { row: 1, occurrence: 0 },
    };
    expect(withActiveFindMatch(recount, { row: 2, occurrence: 0 }, 5, false).active).toEqual({
      row: 1,
      occurrence: 0,
    });
    const counted = { ...recount, indexed: [1, 1, 1, 1, 1] };
    expect(withActiveFindMatch(counted, START, 5, true).active).toEqual({ row: 1, occurrence: 0 });
  });

  it("moves the active match when its row lost the match or is gone", () => {
    const active = { row: 1, occurrence: 0 };
    const removed: FindSearch = { ...EMPTY_FIND_SEARCH, indexed: [1, 0, 1], active };
    expect(withActiveFindMatch(removed, START, 3, true).active).toEqual({ row: 2, occurrence: 0 });
    const shorter: FindSearch = { ...EMPTY_FIND_SEARCH, indexed: [1], active };
    expect(withActiveFindMatch(shorter, START, 1, true).active).toEqual(START);
    const pastEnd: FindSearch = { ...shorter, indexed: [1, 1], active: { row: 2, occurrence: 0 } };
    expect(withActiveFindMatch(pastEnd, START, 2, true).active).toEqual(START);
    // Row 1 lost its match while rows 2 to 4 are outside the DOM and not counted yet.
    const recount: FindSearch = {
      ...EMPTY_FIND_SEARCH,
      measured: new Map([
        [0, 1],
        [1, 0],
      ]),
      active,
    };
    const measured = withActiveFindMatch(recount, START, 5, false);
    const counted = { ...measured, indexed: [1, 0, 0, 1, 0] };
    expect(withActiveFindMatch(counted, START, 5, true).active).toEqual({ row: 3, occurrence: 0 });
  });
});
