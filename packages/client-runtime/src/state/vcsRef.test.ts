import type { VcsListRefsResult, VcsRef } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { appendBranchPageCursor, summarizeBranchRefPages } from "./vcsRef.ts";

const makePage = (names: ReadonlyArray<string>, nextCursor: number | null): VcsListRefsResult => ({
  refs: names.map((name): VcsRef => ({
    name,
    current: name === "main",
    isDefault: name === "main",
    isRemote: name.startsWith("origin/"),
    worktreePath: null,
  })),
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor,
  totalCount: names.length + (nextCursor === null ? 0 : 10),
});

describe("summarizeBranchRefPages", () => {
  it("reports loadingInitial only while enabled and waiting on the first page without failure", () => {
    expect(summarizeBranchRefPages([], { enabled: false })).toMatchObject({
      refs: [],
      failed: undefined,
      nextCursor: null,
      loadingInitial: false,
      loadingMore: false,
    });

    expect(summarizeBranchRefPages([AsyncResult.initial(true)])).toMatchObject({
      refs: [],
      failed: undefined,
      nextCursor: null,
      loadingInitial: true,
      loadingMore: false,
    });

    const failure = AsyncResult.failure<VcsListRefsResult, Error>(
      Cause.fail(new Error("Git ref listing failed.")),
    );
    const failedSummary = summarizeBranchRefPages([failure]);
    expect(failedSummary.loadingInitial).toBe(false);
    expect(failedSummary.loadingMore).toBe(false);
    expect(failedSummary.nextCursor).toBeNull();
    expect(failedSummary.failed).toBe(failure);
  });

  it("gates nextCursor and flags loadingMore while a subsequent page is in flight", () => {
    const page1 = makePage(["main", "feature/one"], 100);
    const settled = summarizeBranchRefPages([AsyncResult.success(page1, { waiting: true })]);
    expect(settled.nextCursor).toBe(100);
    expect(settled.loadingInitial).toBe(false);
    expect(settled.loadingMore).toBe(false);

    const fetchingNext = summarizeBranchRefPages([
      AsyncResult.success(page1, { waiting: true }),
      AsyncResult.initial(true),
    ]);
    expect(fetchingNext.nextCursor).toBeNull();
    expect(fetchingNext.loadingInitial).toBe(false);
    expect(fetchingNext.loadingMore).toBe(true);
    expect(fetchingNext.refs.map((ref) => ref.name)).toEqual(["main", "feature/one"]);

    const page2 = makePage(["feature/two"], null);
    const done = summarizeBranchRefPages([
      AsyncResult.success(page1, { waiting: true }),
      AsyncResult.success(page2, { waiting: true }),
    ]);
    expect(done.nextCursor).toBeNull();
    expect(done.loadingMore).toBe(false);
    expect(done.refs.map((ref) => ref.name)).toEqual(["main", "feature/one", "feature/two"]);
  });

  it("preserves resolved pages and clears nextCursor when a cached refresh or next page fails", () => {
    const page1 = makePage(["main", "feature/one"], 100);
    const cachedFailure = AsyncResult.failureWithPrevious(Cause.fail(new Error("Host offline")), {
      previous: Option.some(AsyncResult.success(page1)),
    });
    const cachedSummary = summarizeBranchRefPages([cachedFailure]);
    expect(cachedSummary.refs.map((ref) => ref.name)).toEqual(["main", "feature/one"]);
    expect(cachedSummary.failed).toBe(cachedFailure);
    expect(cachedSummary.nextCursor).toBeNull();
    expect(cachedSummary.loadingInitial).toBe(false);
    expect(cachedSummary.loadingMore).toBe(false);

    const page2Failure = AsyncResult.failure<VcsListRefsResult, Error>(
      Cause.fail(new Error("Page 2 failed")),
    );
    const page2Summary = summarizeBranchRefPages([
      AsyncResult.success(page1, { waiting: true }),
      page2Failure,
    ]);
    expect(page2Summary.refs.map((ref) => ref.name)).toEqual(["main", "feature/one"]);
    expect(page2Summary.failed).toBe(page2Failure);
    expect(page2Summary.nextCursor).toBeNull();
    expect(page2Summary.loadingMore).toBe(false);
  });
});

describe("appendBranchPageCursor", () => {
  it("appends a new cursor once and ignores null, undefined, or duplicate cursors", () => {
    const first: ReadonlyArray<number | undefined> = [undefined];
    const second = appendBranchPageCursor(first, 100);
    expect(second).toEqual([undefined, 100]);
    expect(appendBranchPageCursor(second, 100)).toBe(second);
    expect(appendBranchPageCursor(second, null)).toBe(second);
    expect(appendBranchPageCursor(second, undefined)).toBe(second);
  });
});
