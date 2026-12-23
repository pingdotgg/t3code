import { describe, expect, it } from "vite-plus/test";

import {
  abortComposerDraftOperations,
  reserveComposerAttachmentSlots,
  reservedComposerAttachmentSlots,
  startComposerDraftOperation,
} from "./composerDraftOperations";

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

  it("tracks reserved attachment slots per draft and releases idempotently", () => {
    const first = reserveComposerAttachmentSlots("thread-slots", 2);
    const second = reserveComposerAttachmentSlots("thread-slots", 3);
    const other = reserveComposerAttachmentSlots("thread-other", 1);

    expect(reservedComposerAttachmentSlots("thread-slots")).toBe(5);
    expect(reservedComposerAttachmentSlots("thread-other")).toBe(1);

    first();
    first();
    expect(reservedComposerAttachmentSlots("thread-slots")).toBe(3);

    second();
    other();
    expect(reservedComposerAttachmentSlots("thread-slots")).toBe(0);
    expect(reservedComposerAttachmentSlots("thread-other")).toBe(0);
  });
});
