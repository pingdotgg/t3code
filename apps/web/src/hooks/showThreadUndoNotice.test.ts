import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import { announce, cancelAnnouncement } from "../lib/announce";
import {
  releaseThreadUndoShortcut,
  showThreadUndoNotice,
  threadUndoClaimsShortcut,
  useThreadUndoNotice,
} from "./showThreadUndoNotice";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";

vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
  const undo = vi.fn(async () => AsyncResult.success(undefined));
  const claim = ThreadUndo.begin("pin", "env/thread");
  const options = { action: "Unpinned" as const, failureTitle: "Restore failed", undo, claim };
  return { add, undo, claim, options };
}

function notice() {
  const value = useThreadUndoNotice.getState().notice;
  if (!value) throw new Error("Undo notice is missing");
  return value;
}

type SettleDetails = Pick<Parameters<typeof showThreadUndoNotice>[0], "undo" | "notesMarkedDone">;

function showSettle(thread: string, details: Partial<SettleDetails> = {}) {
  showThreadUndoNotice({
    action: "Settled",
    claim: ThreadUndo.begin("settle", `env/${thread}`),
    failureTitle: `Could not restore ${thread}`,
    undo: async () => AsyncResult.success(undefined),
    ...details,
  });
}

describe("thread undo notice", () => {
  it.each([
    [1, "Settled 1 thread and marked 1 note done, "],
    [2, "Settled 1 thread and marked 2 notes done, "],
  ] as const)("carries and announces a count of %i notes", (notesMarkedDone, summary) => {
    vi.mocked(announce).mockClear();
    showSettle("widgets", { notesMarkedDone });
    expect(notice().notesMarkedDone).toBe(notesMarkedDone);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(new RegExp(`^${summary}(?:Undo|.+ to undo)$`)),
      "thread-undo-notice",
    );
  });

  it.each([{}, { notesMarkedDone: 0 }])(
    "counts zero and keeps the existing settle announcement with %o",
    (details) => {
      vi.mocked(announce).mockClear();
      showSettle("widgets", details);
      expect(notice().notesMarkedDone).toBe(0);
      expect(announce).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Settled 1 thread, (?:Undo|.+ to undo)$/),
        "thread-undo-notice",
      );
    },
  );

  it("uses the existing announcement for a negative count", () => {
    vi.mocked(announce).mockClear();
    showSettle("widgets", { notesMarkedDone: -1 });
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Settled 1 thread, (?:Undo|.+ to undo)$/),
      "thread-undo-notice",
    );
  });

  it("sums all current settles in the group, including those without notes", () => {
    showSettle("widgets", { notesMarkedDone: 2 });
    showSettle("fixtures", { notesMarkedDone: 1 });
    showSettle("types");
    showSettle("build", { notesMarkedDone: 0 });
    expect(notice()).toMatchObject({ action: "Settled", count: 4, notesMarkedDone: 3 });
    expect(announce).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Settled 4 threads and marked 3 notes done, .*undo$/i),
      "thread-undo-notice",
    );
  });

  it("replaces the count from a superseded settle of the same thread", () => {
    showSettle("widgets", { notesMarkedDone: 2 });
    showSettle("widgets", { notesMarkedDone: 1 });
    expect(notice()).toMatchObject({ count: 1, notesMarkedDone: 1 });
  });

  it("counts only the latest group and uses the existing copy for other actions", () => {
    showSettle("widgets", { notesMarkedDone: 2 });
    const { options } = setup();
    showThreadUndoNotice({ ...options, notesMarkedDone: 4 });
    expect(announce).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Unpinned 1 thread, .*undo$/i),
      "thread-undo-notice",
    );
    showSettle("fixtures");
    expect(notice()).toMatchObject({ action: "Settled", count: 1, notesMarkedDone: 0 });
  });

  it.each([
    async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    async () => {
      throw new Error("offline");
    },
  ])(
    "reports a grouped undo failure and waits to announce just the restored thread (%#)",
    async (fail) => {
      const { add } = setup();
      const restore = Promise.withResolvers<void>();
      const undo = vi.fn(async () => {
        await restore.promise;
        return AsyncResult.success(undefined);
      });
      const failedUndo = vi.fn(fail);
      showSettle("widgets", { notesMarkedDone: 2, undo });
      showSettle("fixtures", { notesMarkedDone: 1, undo: failedUndo });
      vi.mocked(announce).mockClear();
      const group = notice();
      const pendingUndo = group.undo();
      await group.undo();
      expect(announce).not.toHaveBeenCalled();
      restore.resolve();
      await pendingUndo;
      expect(undo).toHaveBeenCalledOnce();
      expect(failedUndo).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "error",
          title: "Could not restore fixtures",
          description: "offline",
        }),
      );
      expect(announce).toHaveBeenCalledExactlyOnceWith("Undid settle of 1 thread");
    },
  );

  it("reports each failure and stays silent if neither thread was restored", async () => {
    const { add } = setup();
    const undo = async () => AsyncResult.failure(Cause.fail(new Error("offline")));
    showSettle("widgets", { notesMarkedDone: 2, undo });
    showSettle("fixtures", { notesMarkedDone: 1, undo });
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(add.mock.calls.map(([toast]) => toast.title).sort()).toEqual([
      "Could not restore fixtures",
      "Could not restore widgets",
    ]);
    expect(announce).not.toHaveBeenCalled();
  });

  it("announces both restored threads after a successful grouped undo", async () => {
    const { add } = setup();
    showSettle("widgets", { notesMarkedDone: 2 });
    showSettle("fixtures", { notesMarkedDone: 1 });
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(add).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledExactlyOnceWith("Undid settle of 2 threads");
  });

  it("drops invalidated claims immediately and rejects a captured stale undo", async () => {
    const { undo, options } = setup();
    showThreadUndoNotice(options);
    const stale = notice();
    ThreadUndo.invalidate("pin", "env/thread");
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/thread") });
    await stale.undo();
    expect(undo).not.toHaveBeenCalled();
    await notice().undo();
    expect(undo).toHaveBeenCalledOnce();
  });

  it("claims mod+z from text fields until the user types, then again for a new notice", () => {
    const { options } = setup();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice(options);
    expect(threadUndoClaimsShortcut()).toBe(true);
    releaseThreadUndoShortcut();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/next") });
    expect(threadUndoClaimsShortcut()).toBe(true);
  });

  it("stops claiming mod+z once nothing is left to undo", async () => {
    const { options } = setup();
    showThreadUndoNotice(options);
    await notice().undo();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/expiring") });
    vi.advanceTimersByTime(5_000);
    expect(threadUndoClaimsShortcut()).toBe(false);
  });

  it("announces each new summary once, and cancels it when the notice clears", async () => {
    const { options } = setup();
    vi.mocked(announce).mockClear();
    vi.mocked(cancelAnnouncement).mockClear();
    showThreadUndoNotice(options);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Unpinned 1 thread, /),
      "thread-undo-notice",
    );
    ThreadUndo.invalidate("pin", "env/other");
    expect(announce).toHaveBeenCalledOnce();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/second") });
    expect(announce).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Unpinned 2 threads, /),
      "thread-undo-notice",
    );
    await notice().undo();
    expect(cancelAnnouncement).toHaveBeenCalledWith("thread-undo-notice");
  });

  it("announces that the undo happened, naming the undone action", async () => {
    const { options } = setup();
    showThreadUndoNotice(options);
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(announce).toHaveBeenCalledExactlyOnceWith("Undid unpin of 1 thread");
  });

  it("does not announce an undo that failed", async () => {
    const { options, add } = setup();
    showThreadUndoNotice({
      ...options,
      undo: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    });
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(add).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalled();
  });
});
