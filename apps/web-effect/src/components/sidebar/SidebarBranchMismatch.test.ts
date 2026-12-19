import { assert, describe, it } from "@effect/vitest";

import { branchCheckOf, checkedOutElsewhere } from "./SidebarBranchMismatch.ts";

describe("sidebar branch mismatch", () => {
  it("compare only a local thread's branch with its project's checkout", () => {
    assert.deepStrictEqual(branchCheckOf({ branch: "feature", worktreePath: null }, "/repo"), {
      cwd: "/repo",
      branch: "feature",
    });
    assert.isNull(branchCheckOf({ branch: "feature", worktreePath: "/wt" }, "/repo"));
    assert.isNull(branchCheckOf({ branch: null, worktreePath: null }, "/repo"));
  });

  it("warn once the checkout is known to be on another branch", () => {
    assert.isTrue(checkedOutElsewhere("feature", "main"));
    assert.isFalse(checkedOutElsewhere("feature", "feature"));
    assert.isFalse(checkedOutElsewhere("feature", null));
  });
});
