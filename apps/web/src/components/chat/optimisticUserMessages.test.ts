import { MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ChatMessage } from "../../types";
import {
  applyOptimisticUserMessagesAction,
  createOptimisticBlobPreviews,
  dropOptimisticHandoff,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
} from "./optimisticUserMessages";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function message(id: string, ...previewUrls: string[]): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...(previewUrls.length > 0
      ? {
          attachments: previewUrls.map((previewUrl, index) => ({
            type: "image",
            id: `${id}-image-${index}`,
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl,
          })),
        }
      : {}),
  } as ChatMessage;
}

const ids = (...values: string[]) => new Set(values.map((value) => MessageId.make(value)));

describe("optimistic user messages", () => {
  it("an acknowledged message stays gone after the server drops its row", () => {
    let state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("m1"),
      message("m2", "blob:two"),
      // A draft image restored after a reload previews from a data URL, not a blob.
      message("m3", "data:image/png;base64,AA==", "blob:three"),
    ]);
    state = reconcileOptimisticUserMessages(state, threadA, ids("m1", "m2", "m3"));
    expect(state.messages).toEqual([]);
    expect(state.handoff).toEqual({ m2: ["blob:two"], m3: [null, "blob:three"] });

    // A cancelled queued run or a rewind removes the server's copy again.
    state = reconcileOptimisticUserMessages(state, threadA, ids());
    expect(state.messages).toEqual([]);

    state = dropOptimisticHandoff(state, threadA, MessageId.make("m2"));
    state = dropOptimisticHandoff(state, threadA, MessageId.make("m3"));
    expect(state.handoff).toEqual({});
  });

  it("releases the previous thread's messages when the thread changes", () => {
    let state = applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
      message("a1"),
    ]);
    state = reconcileOptimisticUserMessages(state, threadB, ids());
    state = reconcileOptimisticUserMessages(state, threadA, ids());
    expect(state).toEqual(emptyOptimisticUserMessages(threadA));
  });

  it("drops a late update for a thread the view has left", () => {
    const state = reconcileOptimisticUserMessages(
      applyOptimisticUserMessagesAction(emptyOptimisticUserMessages(threadA), threadA, [
        message("a1"),
      ]),
      threadB,
      ids(),
    );
    expect(applyOptimisticUserMessagesAction(state, threadA, [message("a2")])).toBe(state);
  });
});

describe("createOptimisticBlobPreviews", () => {
  const threadC = ThreadId.make("thread-c");

  it("tracks retained warm threads and their attached descendants until eviction or revokeAll", () => {
    using revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const previews = createOptimisticBlobPreviews();
    previews.attachChild(threadA, threadB);
    previews.attachChild(threadB, threadC);
    previews.setRetainedThreads(new Set([threadA]));

    expect(previews.isThreadRetained(threadA)).toBe(true);
    expect(previews.isThreadRetained(threadB)).toBe(true);
    expect(previews.isThreadRetained(threadC)).toBe(true);

    previews.track(threadA, message("a1", "blob:a1"));
    previews.track(threadB, message("b1", "blob:b1"));
    previews.track(threadC, message("c1", "blob:c1"));

    const retainedAfterParentEviction = new Set([threadB]);
    previews.setRetainedThreads(retainedAfterParentEviction);
    previews.revokeThread(threadA, retainedAfterParentEviction);

    expect(previews.isThreadRetained(threadA)).toBe(false);
    expect(previews.isThreadRetained(threadB)).toBe(true);
    expect(previews.isThreadRetained(threadC)).toBe(true);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:a1");

    previews.revokeAll();
    expect(previews.isThreadRetained(threadB)).toBe(false);
    expect(previews.isThreadRetained(threadC)).toBe(false);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b1");
    expect(revokeSpy).toHaveBeenCalledWith("blob:c1");
  });

  it("detaches an explicitly revoked child thread from its still-retained parent", () => {
    using revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const previews = createOptimisticBlobPreviews();
    previews.attachChild(threadA, threadB);
    previews.setRetainedThreads(new Set([threadA]));
    previews.track(threadB, message("b1", "blob:b1"));

    previews.revokeThread(threadB);

    expect(previews.isThreadRetained(threadA)).toBe(true);
    expect(previews.isThreadRetained(threadB)).toBe(false);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b1");
  });
});
