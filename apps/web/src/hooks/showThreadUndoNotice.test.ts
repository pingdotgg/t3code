import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import {
  keepThreadUndoShortcut,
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
    expect(threadUndoClaimsShortcut(true)).toBe(false);
    showThreadUndoNotice(options);
    expect(threadUndoClaimsShortcut(true)).toBe(true);
    releaseThreadUndoShortcut();
    expect(threadUndoClaimsShortcut(true)).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/next") });
    expect(threadUndoClaimsShortcut(true)).toBe(true);
  });

  it("keeps mod+z only for actions that started before one closed the sidebar", () => {
    const { options } = setup();
    const sameBatch = ThreadUndo.begin("pin", "env/same-batch");
    showThreadUndoNotice(options);
    expect(threadUndoClaimsShortcut(false)).toBe(false);
    keepThreadUndoShortcut();
    expect(threadUndoClaimsShortcut(false)).toBe(true);
    showThreadUndoNotice({ ...options, claim: sameBatch });
    expect(threadUndoClaimsShortcut(false)).toBe(true);
    const later = ThreadUndo.begin("settle", "env/later");
    showThreadUndoNotice({ ...options, action: "Settled", claim: later });
    expect(threadUndoClaimsShortcut(false)).toBe(false);
  });

  it("keeps newer actions ahead of late replies and groups only adjacent matching actions", async () => {
    const undoA = vi.fn(async () => AsyncResult.success(undefined));
    const undoB = vi.fn(async () => AsyncResult.success(undefined));
    const claimA = ThreadUndo.begin("pin", "env/thread-a");
    const claimB = ThreadUndo.begin("snooze", "env/thread-b");

    showThreadUndoNotice({
      action: "Snoozed",
      failureTitle: "Restore failed",
      undo: undoB,
      claim: claimB,
    });
    showThreadUndoNotice({
      action: "Unpinned",
      failureTitle: "Restore failed",
      undo: undoA,
      claim: claimA,
    });

    expect(notice()).toMatchObject({ action: "Snoozed", count: 1, sequence: claimB.sequence });
    await notice().undo();
    expect(undoB).toHaveBeenCalledOnce();
    expect(undoA).not.toHaveBeenCalled();

    expect(notice()).toMatchObject({ action: "Unpinned", count: 1, sequence: claimA.sequence });
    await notice().undo();
    expect(undoA).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toBeNull();

    const undo1 = vi.fn(async () => AsyncResult.success(undefined));
    const undo2 = vi.fn(async () => AsyncResult.success(undefined));
    const undo3 = vi.fn(async () => AsyncResult.success(undefined));
    const undo4 = vi.fn(async () => AsyncResult.success(undefined));
    const claim1 = ThreadUndo.begin("snooze", "env/s1");
    const claim2 = ThreadUndo.begin("pin", "env/p1");
    const claim3 = ThreadUndo.begin("snooze", "env/s2");
    const claim4 = ThreadUndo.begin("snooze", "env/s3");

    showThreadUndoNotice({
      action: "Snoozed",
      failureTitle: "Restore failed",
      undo: undo4,
      claim: claim4,
    });
    showThreadUndoNotice({
      action: "Snoozed",
      failureTitle: "Restore failed",
      undo: undo1,
      claim: claim1,
    });
    showThreadUndoNotice({
      action: "Snoozed",
      failureTitle: "Restore failed",
      undo: undo3,
      claim: claim3,
    });
    showThreadUndoNotice({
      action: "Unpinned",
      failureTitle: "Restore failed",
      undo: undo2,
      claim: claim2,
    });

    expect(notice()).toMatchObject({ action: "Snoozed", count: 2, sequence: claim4.sequence });
    await notice().undo();
    expect(undo3).toHaveBeenCalledOnce();
    expect(undo4).toHaveBeenCalledOnce();
    expect(undo1).not.toHaveBeenCalled();
    expect(undo2).not.toHaveBeenCalled();

    expect(notice()).toMatchObject({ action: "Unpinned", count: 1, sequence: claim2.sequence });
    await notice().undo();
    expect(undo2).toHaveBeenCalledOnce();
    expect(undo1).not.toHaveBeenCalled();

    expect(notice()).toMatchObject({ action: "Snoozed", count: 1, sequence: claim1.sequence });
    await notice().undo();
    expect(undo1).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
  });
});
