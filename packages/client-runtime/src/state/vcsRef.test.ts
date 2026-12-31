import type { VcsListRefsResult } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { summarizeBranchRefPages } from "./vcsRef.ts";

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
