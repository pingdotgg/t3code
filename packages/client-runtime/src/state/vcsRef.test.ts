import type { VcsListRefsResult } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { resolveConfirmedSelectedRef, summarizeBranchRefPages } from "./vcsRef.ts";

it("keeps loaded refs and stops paging when the next page fails", () => {
  const firstPage: VcsListRefsResult = {
    refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: 100,
    totalCount: 101,
  };
  const failed = AsyncResult.failure<VcsListRefsResult, Error>(
    Cause.fail(new Error("Page two failed.")),
  );

  expect(summarizeBranchRefPages([AsyncResult.success(firstPage), failed])).toMatchObject({
    data: { refs: firstPage.refs, nextCursor: null },
    failed,
    loadingInitial: false,
    loadingMore: false,
  });
});

const listed = { name: "fix", current: false, isDefault: false, worktreePath: "/linked" };

it("confirms a detached worktree past substring matches and stops at the exact local ref", async () => {
  const cursors: number[] = [];
  const result = await resolveConfirmedSelectedRef(
    listed,
    async ({ cwd, query, refKind, cursor = 0 }) => {
      expect({ cwd, query, refKind }).toEqual({ cwd: "/linked", query: "fix", refKind: "local" });
      cursors.push(cursor);
      if (cursor === 0) return { refs: [{ ...listed, name: "a-fix" }], nextCursor: 1 };
      if (cursor === 1) return { refs: [{ ...listed, isRemote: true }], nextCursor: 2 };
      return { refs: [listed], nextCursor: 3 };
    },
    () => true,
  );
  expect(result).toBe(listed);
  expect(cursors).toEqual([0, 1, 2]);
});

it.each([
  ["current", { ...listed, current: true, worktreePath: null }, "/linked"],
  ["released", { ...listed, worktreePath: null }, null],
  ["moved", { ...listed, worktreePath: "/other" }, null],
  ["missing", { ...listed, name: "a-fix" }, null],
  ["failed", null, null],
] as const)("checks a %s worktree claim", async (_label, ref, expected) => {
  const result = await resolveConfirmedSelectedRef(
    listed,
    async ({ cursor }) => {
      expect(cursor).toBe(0);
      return ref && { refs: [ref], nextCursor: ref.name === listed.name ? 1 : null };
    },
    () => true,
  );
  expect(result.worktreePath).toBe(expected);
});

it("stops paging when a newer branch pick wins", async () => {
  const result = await resolveConfirmedSelectedRef(
    listed,
    async ({ cursor }) => {
      expect(cursor).toBe(0);
      return { refs: [{ ...listed, name: "a-fix" }], nextCursor: 1 };
    },
    () => false,
  );
  expect(result.worktreePath).toBeNull();
});
