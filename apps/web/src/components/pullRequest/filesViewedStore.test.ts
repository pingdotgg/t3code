import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestFilesViewedResult, PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createFilesViewedStore,
  type FilesViewedStoreDeps,
  type FilesViewedTarget,
} from "./filesViewedStore";

const reference = (number: number): PullRequestRef => ({
  projectId: ProjectId.make("project"),
  repository: "t3/code",
  number,
});

const first: FilesViewedTarget = {
  environmentId: EnvironmentId.make("files-viewed"),
  reference: reference(1),
};
const second: FilesViewedTarget = { ...first, reference: reference(2) };

const answer = (viewed: boolean): PullRequestFilesViewedResult => ({
  files: [{ path: "a.ts", state: viewed ? "viewed" : "unviewed" }],
  truncated: false,
});

function setup(initial: PullRequestFilesViewedResult | null = answer(false)) {
  vi.useFakeTimers();
  const answers = new Map<string, (answer: PullRequestFilesViewedResult | null) => void>();
  const settles: Array<(result: AsyncResult.AsyncResult<unknown, unknown>) => void> = [];
  const send = vi.fn<FilesViewedStoreDeps["send"]>(
    () =>
      new Promise((resolve) => {
        settles.push((result) => resolve(result as never));
      }),
  );
  const refresh = vi.fn();
  const reportFailure = vi.fn();
  const store = createFilesViewedStore({
    flushDelayMs: 400,
    subscribeAnswers: (target, onAnswer) => {
      const key = String(target.reference.number);
      answers.set(key, onAnswer);
      onAnswer(initial);
      return () => answers.delete(key);
    },
    send,
    refresh,
    reportFailure,
  });
  const answerFor = (target: FilesViewedTarget, next: PullRequestFilesViewedResult | null) =>
    answers.get(String(target.reference.number))?.(next);
  return {
    store,
    send,
    refresh,
    reportFailure,
    settles,
    answerFor,
    answers,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("createFilesViewedStore", () => {
  it("batches presses and holds them until a read that could have seen them", async () => {
    const unchanged = { files: [{ path: "a.ts", state: "dismissed" as const }], truncated: false };
    using t = setup(unchanged);
    const scope = t.store.scope(first);
    const release = scope.subscribe(() => {});
    scope.setViewed("a.ts", true, "shown-a");
    expect(scope.getSnapshot().get("a.ts")).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0]?.[1]).toEqual([
      { path: "a.ts", viewed: true, revision: "shown-a" },
    ]);

    t.settles[0]?.(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.refresh).toHaveBeenCalledWith(first);
    expect(scope.getSnapshot().get("a.ts")).toBe(true);

    // A push landed between the write and the next read: the host's answer wins.
    t.answerFor(first, unchanged);
    expect(scope.getSnapshot().size).toBe(0);
    release();
  });

  it("refreshes a split Viewed range once and only rolls back failed batches", async () => {
    using t = setup();
    const scope = t.store.scope(first);
    const release = scope.subscribe(() => {});
    const paths = Array.from({ length: 1001 }, (_, i) => `file-${i}.ts`);
    for (const path of paths) scope.setViewed(path, true);
    await vi.advanceTimersByTimeAsync(400);

    const batches = t.send.mock.calls.map(([, files]) => files);
    expect(batches.map((files) => files.length)).toEqual([500, 500, 1]);
    expect(batches.flat().map((file) => file.path)).toEqual(paths);

    t.settles[0]?.(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.refresh).not.toHaveBeenCalled();
    t.answerFor(first, answer(false));
    expect(scope.getSnapshot().size).toBe(paths.length);

    t.settles[1]?.(AsyncResult.failure(Cause.fail("nope")));
    t.settles[2]?.(AsyncResult.failure(Cause.fail("nope")));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.refresh).toHaveBeenCalledTimes(1);
    expect(t.reportFailure).toHaveBeenCalledTimes(1);
    expect(scope.getSnapshot().size).toBe(500);
    expect(scope.getSnapshot().has("file-500.ts")).toBe(false);
    t.answerFor(first, answer(false));
    expect(scope.getSnapshot().size).toBe(0);
    release();
  });

  it("keeps saved marks a truncated read leaves out until a read lists them", async () => {
    using t = setup();
    const scope = t.store.scope(first);
    const release = scope.subscribe(() => {});
    for (const path of ["a.ts", "b.ts", "c.ts"]) scope.setViewed(path, true);
    await vi.advanceTimersByTimeAsync(400);
    t.settles[0]?.(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);

    t.answerFor(first, { files: [{ path: "a.ts", state: "dismissed" }], truncated: true });
    expect([...scope.getSnapshot().keys()]).toEqual(["b.ts", "c.ts"]);
    t.answerFor(first, { files: [{ path: "b.ts", state: "dismissed" }], truncated: true });
    expect([...scope.getSnapshot().keys()]).toEqual(["c.ts"]);
    t.answerFor(first, { files: [], truncated: false });
    expect(scope.getSnapshot().size).toBe(0);
    release();
  });

  it("puts a failed press back and reports it", async () => {
    using t = setup();
    const scope = t.store.scope(first);
    const release = scope.subscribe(() => {});
    scope.setViewed("a.ts", true);
    await vi.advanceTimersByTimeAsync(400);
    t.settles[0]?.(AsyncResult.failure(Cause.fail("nope")));
    await vi.advanceTimersByTimeAsync(0);
    expect(scope.getSnapshot().size).toBe(0);
    expect(t.reportFailure).toHaveBeenCalledTimes(1);
    expect(t.refresh).toHaveBeenCalledWith(first);
    release();
  });

  it("sends the last presses to the scope being left, and ignores their answer", async () => {
    using t = setup();
    const left = t.store.scope(first);
    const releaseLeft = left.subscribe(() => {});
    left.setViewed("a.ts", true);
    releaseLeft();
    const entered = t.store.scope(second);
    const releaseEntered = entered.subscribe(() => {});

    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0]?.[0]).toEqual(first);
    expect(t.answers.has("1")).toBe(false);
    expect(left.getSnapshot().size).toBe(0);

    t.settles[0]?.(AsyncResult.failure(Cause.fail("nope")));
    await vi.advanceTimersByTimeAsync(400);
    expect(t.reportFailure).not.toHaveBeenCalled();
    expect(t.refresh).toHaveBeenCalledWith(first);
    expect(t.send).toHaveBeenCalledTimes(1);
    releaseEntered();
  });
});
