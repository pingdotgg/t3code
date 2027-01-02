import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  formatWorktreePathForDisplay,
  getOrphanedWorktreePathForThread,
  threadDeletionCascade,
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

it("deleting a thread takes its subagents and side chats along, all the way down", () => {
  const child = (id: string, parent: string, relationshipToParent: "fork" | "subagent" | null) => ({
    id: ThreadId.make(id),
    lineage: { parentThreadId: ThreadId.make(parent), relationshipToParent },
  });
  const removed = threadDeletionCascade(
    [
      child("sub", "a", "subagent"),
      child("sub-sub", "sub", "subagent"),
      {
        ...child("side", "a", null),
        lineage: { ...child("side", "a", null).lineage, sideChat: true },
      },
      child("fork", "a", "fork"),
    ],
    a,
    [b],
  );
  assert.deepStrictEqual([...removed].toSorted(), ["b", "side", "sub", "sub-sub"]);
});

it("keeps a worktree that holds another thread's checkout or a project's root", () => {
  assert.isNull(
    getOrphanedWorktreePathForThread(
      [
        { id: a, worktreePath: "/repo/wt" },
        { id: b, worktreePath: "/repo/wt/nested" },
      ],
      a,
    ),
  );
  for (const workspaceRoot of ["/repo/wt/", "/repo/wt/packages/app"]) {
    assert.isNull(
      getOrphanedWorktreePathForThread([{ id: a, worktreePath: "/repo/wt" }], a, [
        { workspaceRoot },
      ]),
    );
  }
  assert.strictEqual(
    getOrphanedWorktreePathForThread([{ id: a, worktreePath: "/repo/wt" }], a, [
      { workspaceRoot: "/repo" },
      { workspaceRoot: "/repo/wt-2" },
    ]),
    "/repo/wt",
  );
});
