import { EnvironmentId } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createFileSaveSessions,
  type FileSaveSessionDeps,
  type FileSaveTarget,
} from "./fileSaveSessions";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("file-save-sessions"),
  cwd: "/workspace",
  relativePath: "file.txt",
};

function setup() {
  vi.useFakeTimers();
  const state = {
    writable: true,
    unsaved: null as string | null,
    base: undefined as string | undefined,
    onWritable: [] as Array<() => void>,
  };
  const persist = vi.fn<FileSaveSessionDeps["persist"]>(async () => AsyncResult.success(undefined));
  const confirm = vi.fn((_target: FileSaveTarget, _contents: string) => true);
  const onPendingChange = vi.fn();
  const dismissFailure = vi.fn();
  const reportFailure = vi.fn<FileSaveSessionDeps["reportFailure"]>(() => dismissFailure);
  const sessions = createFileSaveSessions({
    debounceMs: 500,
    canPersist: () => state.writable,
    subscribeWritable: (_target, onWritable) => {
      state.onWritable.push(onWritable);
      return () => {
        state.onWritable = state.onWritable.filter((listener) => listener !== onWritable);
      };
    },
    persist,
    confirm,
    reportFailure,
    readUnsaved: () => state.unsaved,
    readBase: () => state.base,
  });
  const writes = () => persist.mock.calls.map(([written, contents]) => [written, contents]);
  return {
    state,
    sessions,
    persist,
    confirm,
    reportFailure,
    dismissFailure,
    onPendingChange,
    writes,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("file save sessions", () => {
  it("debounces edits and clears the pending marker once confirmed", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    h.sessions.change(target, "ab");
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "ab"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("flushes on the last release and drops edits from retired editors", async () => {
    using h = setup();
    const releaseFirst = h.sessions.acquire(target, h.onPendingChange);
    const releaseSecond = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "pending edit");
    releaseFirst();
    expect(h.persist).not.toHaveBeenCalled();
    releaseSecond();
    h.sessions.change(target, "stale editor contents");
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("saves each draft against the saved contents it started from", async () => {
    using h = setup();
    const conditionalWrites = () =>
      h.persist.mock.calls.map(([, contents, base]) => [contents, base]);
    h.state.base = "original";
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "edit");
    // The file query refetches while the draft is unsaved.
    h.state.base = "agent rewrite";
    await vi.advanceTimersByTimeAsync(500);
    // A clean editor then shows an agent's newer contents.
    h.state.base = "agent rewrite 2";
    h.sessions.change(target, "edit 2");
    h.sessions.change(target, "edit 3");
    await vi.advanceTimersByTimeAsync(500);
    expect(conditionalWrites()).toEqual([
      ["edit", "original"],
      ["edit 3", "agent rewrite 2"],
    ]);
  });

  it("saves the next draft after a write landed on disk but its reply was lost", async () => {
    using h = setup();
    let disk = "B0";
    let lostReplies = 1;
    h.persist.mockImplementation(async (_target, contents, expected, _isCurrent, unconfirmed) => {
      if (disk !== expected && disk !== unconfirmed) {
        return AsyncResult.failure(Cause.fail(new Error("changed on disk")));
      }
      disk = contents;
      if (lostReplies-- > 0) return AsyncResult.failure(Cause.fail(new Error("disconnected")));
      // A confirmed save is what the editor reads as saved until its refetch lands.
      h.state.base = contents;
      return AsyncResult.success(undefined);
    });
    h.state.base = "B0";
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "B0 x");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "B0 xy");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "B0 xyz");
    await vi.advanceTimersByTimeAsync(500);
    expect(disk).toBe("B0 xyz");
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("keeps refusing a conflicted draft until it is discarded", async () => {
    using h = setup();
    const conditionalWrites = () =>
      h.persist.mock.calls.map(([, contents, base]) => [contents, base]);
    h.state.base = "original";
    h.sessions.acquire(target, h.onPendingChange);
    const conflict = AsyncResult.failure(Cause.fail(new Error("changed")));
    h.persist.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict);
    h.sessions.change(target, "edit");
    await vi.advanceTimersByTimeAsync(500);
    h.state.base = "agent rewrite";
    h.sessions.change(target, "edit 2");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    h.sessions.discard(target);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
    h.sessions.change(target, "after reload");
    await vi.advanceTimersByTimeAsync(500);
    expect(conditionalWrites()).toEqual([
      ["edit", "original"],
      ["edit 2", "original"],
      ["after reload", "agent rewrite"],
    ]);
  });

  it("keeps a reloaded draft's base when a write from before the reload succeeds", async () => {
    using h = setup();
    const conditionalWrites = () =>
      h.persist.mock.calls.map(([, contents, base]) => [contents, base]);
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    h.state.base = "original";
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "saved before reload");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.discard(target);
    h.state.base = "outside rewrite";
    h.sessions.change(target, "after reload");
    finishWrite();
    await vi.advanceTimersByTimeAsync(500);
    expect(conditionalWrites()).toEqual([
      ["saved before reload", "original"],
      ["after reload", "outside rewrite"],
    ]);
    expect(h.confirm.mock.calls.map(([, contents]) => contents)).toEqual(["after reload"]);
  });

  it("keeps a cached draft's base across read-only reopens", async () => {
    using h = setup();
    const conditionalWrites = () =>
      h.persist.mock.calls.map(([, contents, base]) => [contents, base]);
    h.state.base = "original";
    h.state.writable = false;
    h.sessions.acquire(target, h.onPendingChange)();
    h.state.unsaved = "edit";
    h.sessions.change(target, "edit");
    const releaseFirst = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "edit");
    releaseFirst();
    await vi.runAllTimersAsync();
    h.sessions.acquire(target, h.onPendingChange)();
    await vi.runAllTimersAsync();
    h.state.base = "agent rewrite";
    h.state.writable = true;
    h.sessions.acquire(target, h.onPendingChange);
    await vi.advanceTimersByTimeAsync(500);
    expect(conditionalWrites()).toEqual([["edit", "original"]]);
  });

  it("resumes an unsaved draft when a session is created", async () => {
    using h = setup();
    h.state.unsaved = "pending draft";
    h.sessions.acquire(target, h.onPendingChange);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending draft"]]);
  });

  it("writes a rejoining surface's edit last, over the released session's queued draft", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "Y");
    release();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "Z");
    await vi.advanceTimersByTimeAsync(500);
    finishWrite();
    await vi.runAllTimersAsync();
    expect(h.writes().at(-1)).toEqual([target, "Z"]);
  });

  it("shows one failure at a time and reports again once it is dismissed", async () => {
    using h = setup();
    const failure = AsyncResult.failure(Cause.fail("permission denied"));
    h.persist
      .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(failure);
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledOnce();
    h.sessions.change(target, "ab");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledOnce();

    const [, , dismiss] = h.reportFailure.mock.calls[0]!;
    dismiss();
    h.sessions.change(target, "abc");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledTimes(2);
    expect(h.reportFailure).toHaveBeenLastCalledWith(target, failure, expect.any(Function));
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
  });

  it("keeps edits pending while unwritable and resumes them when access returns", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = false;
    h.sessions.change(target, "pending edit");
    h.state.unsaved = "pending edit";
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);

    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });
});
