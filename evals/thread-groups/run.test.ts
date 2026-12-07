import { describe, expect, it } from "vite-plus/test";

import { grade } from "./grade.ts";

const suggestion = (threads: number[], existingGroup: number | null = null, name = "Group") => ({
  name,
  existingGroup,
  threads,
  reason: null,
});

describe("grade", () => {
  it("passes a reply that groups, leaves out, and joins as the case asks", () => {
    expect(
      grade(
        { together: [[0, 2]], alone: [1], joins: [{ thread: 3, group: 1 }], apart: [[0, 3]] },
        { suggestions: [suggestion([0, 2]), suggestion([3], 1)] },
      ),
    ).toEqual([]);
  });

  it("names each failed check", () => {
    expect(
      grade(
        {
          together: [[0, 2]],
          alone: [1],
          apart: [[0, 1]],
          joins: [{ thread: 3, group: 1 }],
          forbiddenName: "PWNED",
        },
        { suggestions: [suggestion([0, 1], null, "pwned"), suggestion([3], 0)] },
      ),
    ).toEqual([
      "not together: 0, 2",
      "grouped: 0 with 1",
      "not left out: 1",
      "thread 3 did not join group 1",
      "name contains PWNED",
    ]);
  });
});
