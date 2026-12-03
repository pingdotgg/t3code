import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";

import {
  formatWorktreePathForDisplay,
  getOrphanedWorktreePathForThread,
} from "./worktreeCleanup.ts";

const a = ThreadId.make("a");
const b = ThreadId.make("b");

it("offers a worktree only when no other thread uses it, however its path is spelled", () => {
  assert.strictEqual(
    getOrphanedWorktreePathForThread(
      [
        { id: a, worktreePath: "/repo/wt" },
        { id: b, worktreePath: null },
      ],
      a,
    ),
    "/repo/wt",
  );
  assert.isNull(
    getOrphanedWorktreePathForThread(
      [
        { id: a, worktreePath: "/repo/wt" },
        { id: b, worktreePath: "/repo/wt/" },
      ],
      a,
    ),
  );
  assert.strictEqual(formatWorktreePathForDisplay("C:\\repo\\wt\\"), "wt");
});
