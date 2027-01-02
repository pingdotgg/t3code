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
});
