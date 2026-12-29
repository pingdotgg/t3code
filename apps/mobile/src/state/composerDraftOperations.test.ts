import { SLOW_ATTACHMENT_NOTICE_MS } from "@t3tools/client-runtime/state/attachments";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import {
  abortComposerDraftOperations,
  hasComposerDraftOperations,
  startComposerDraftOperation,
} from "./composerDraftOperations";
import {
  keepWaitingForAttachments,
  slowAttachmentLoadsAtom,
  stopWaitingForAttachments,
} from "./slowAttachmentLoads";

const slowDrafts = () => Object.keys(appAtomRegistry.get(slowAttachmentLoadsAtom));

describe("composer draft operations", () => {
  it("aborts every running operation for the draft and leaves other drafts alone", () => {
    const first = startComposerDraftOperation("thread-a");
    const second = startComposerDraftOperation("thread-a");
    const other = startComposerDraftOperation("thread-b");

    abortComposerDraftOperations("thread-a");

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    other.finish();
  });

  it("explains an accepted import that is still loading, on its own draft only", () => {
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const openPicker = startComposerDraftOperation("thread-a");
    const discarded = startComposerDraftOperation("thread-b");
    discarded.startAttachmentImport();
    vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS - 1);
    abortComposerDraftOperations("thread-b");
    vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS);
    // A picker with nothing chosen is not a load, and a discarded draft has nothing to explain.
    expect(slowDrafts()).toEqual([]);

    openPicker.startAttachmentImport();
    vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS);
    expect(slowDrafts()).toEqual(["thread-a"]);
    keepWaitingForAttachments("thread-a");
    vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS * 2);
    expect(slowDrafts()).toEqual([]);
    expect(openPicker.signal.aborted).toBe(false);
    openPicker.finish();

    const stalled = startComposerDraftOperation("thread-a");
    const healthy = startComposerDraftOperation("thread-a");
    stalled.startAttachmentImport();
    vi.advanceTimersByTime(SLOW_ATTACHMENT_NOTICE_MS - 1);
    healthy.startAttachmentImport();
    vi.advanceTimersByTime(1);
    stopWaitingForAttachments("thread-a");
    expect(slowDrafts()).toEqual([]);
    expect(stalled.signal.aborted).toBe(true);
    expect(healthy.signal.aborted).toBe(false);
    healthy.finish();
    expect(hasComposerDraftOperations("thread-a")).toBe(false);
  });
});
