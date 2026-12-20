import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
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

describe("thread undo notice", () => {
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

  it("keeps a newer action as the next undo when an older draft undo is refused", async () => {
    setup();
    let refuse!: () => void;
    const draftUndo = vi.fn(
      () =>
        new Promise<{ readonly _tag: "Refused"; readonly message: string }>((resolve) => {
          refuse = () => resolve({ _tag: "Refused", message: "Draft has new content" });
        }),
    );
    showThreadUndoNotice({
      action: "Discarded",
      failureTitle: "Restore failed",
      undo: draftUndo,
      claim: ThreadUndo.begin("discard", "env/draft"),
    });
    const pendingDraftUndo = notice().undo();
    await vi.waitFor(() => expect(draftUndo).toHaveBeenCalledOnce());

    const newerUndo = vi.fn(async () => AsyncResult.success(undefined));
    showThreadUndoNotice({
      action: "Unpinned",
      failureTitle: "Restore failed",
      undo: newerUndo,
      claim: ThreadUndo.begin("pin", "env/other"),
    });
    expect(notice().action).toBe("Unpinned");

    refuse();
    await pendingDraftUndo;
    expect(notice().action).toBe("Unpinned");
    await notice().undo();
    expect(newerUndo).toHaveBeenCalledOnce();
    expect(draftUndo).toHaveBeenCalledOnce();
  });
});
