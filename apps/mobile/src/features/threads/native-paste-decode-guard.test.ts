import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_NATIVE_PASTE_DECODE_STATE,
  applyNativePasteDecodeDelta,
  shouldAcceptNativePasteImages,
} from "./native-paste-decode-guard";

describe("native-paste-decode-guard", () => {
  it("accepts synchronous pastes and concurrent same-draft decodes", () => {
    let state = EMPTY_NATIVE_PASTE_DECODE_STATE;
    expect(shouldAcceptNativePasteImages(state, "thread-a", "draft-a")).toBe(true);

    state = applyNativePasteDecodeDelta(state, 2, "thread-a", "draft-a");
    state = applyNativePasteDecodeDelta(state, 1, "thread-a", "draft-a");
    expect(state.countsByOwner).toEqual({ "thread-a": 3 });
    expect(shouldAcceptNativePasteImages(state, "thread-a", "draft-a")).toBe(true);

    state = applyNativePasteDecodeDelta(state, -1, "thread-a", "draft-a");
    expect(state.countsByOwner).toEqual({ "thread-a": 2 });
    expect(shouldAcceptNativePasteImages(state, "thread-a", "draft-a")).toBe(true);

    state = applyNativePasteDecodeDelta(state, -2, "thread-a", "draft-a");
    expect(state).toEqual(EMPTY_NATIVE_PASTE_DECODE_STATE);
  });

  it("discards a late decode after switching to another thread and clears the original count", () => {
    let state = EMPTY_NATIVE_PASTE_DECODE_STATE;
    state = applyNativePasteDecodeDelta(state, 1, "thread-a", "draft-a");
    expect(state.countsByOwner).toEqual({ "thread-a": 1 });

    // Switched to thread B before thread A's decode finished.
    expect(state.countsByOwner["thread-b"] ?? 0).toBe(0);
    expect(shouldAcceptNativePasteImages(state, "thread-b", "draft-b")).toBe(false);

    state = applyNativePasteDecodeDelta(state, -1, "thread-b", "draft-b");
    expect(state).toEqual(EMPTY_NATIVE_PASTE_DECODE_STATE);
  });

  it("prevents cross-draft attachment when overlapping decodes across two threads finish out of order", () => {
    let state = EMPTY_NATIVE_PASTE_DECODE_STATE;

    // 1. Start decode in draft A, then switch to draft B and start another decode.
    state = applyNativePasteDecodeDelta(state, 1, "thread-a", "draft-a");
    state = applyNativePasteDecodeDelta(state, 1, "thread-b", "draft-b");
    expect(state.tainted).toBe(true);
    expect(state.totalPending).toBe(2);

    // 2. Draft B's batch finishes first while on B: rejected because untagged batches overlapped.
    expect(shouldAcceptNativePasteImages(state, "thread-b", "draft-b")).toBe(false);
    state = applyNativePasteDecodeDelta(state, -1, "thread-b", "draft-b");
    expect(state.tainted).toBe(true);
    expect(state.totalPending).toBe(1);

    // 3. Draft A's batch finishes second while still on B: must STILL be rejected so A never lands in B.
    expect(shouldAcceptNativePasteImages(state, "thread-b", "draft-b")).toBe(false);
    state = applyNativePasteDecodeDelta(state, -1, "thread-b", "draft-b");
    expect(state).toEqual(EMPTY_NATIVE_PASTE_DECODE_STATE);

    // 4. Subsequent paste in draft B starts a fresh, untainted epoch and succeeds.
    state = applyNativePasteDecodeDelta(state, 1, "thread-b", "draft-b");
    expect(state.tainted).toBe(false);
    expect(shouldAcceptNativePasteImages(state, "thread-b", "draft-b")).toBe(true);
    state = applyNativePasteDecodeDelta(state, -1, "thread-b", "draft-b");
    expect(state).toEqual(EMPTY_NATIVE_PASTE_DECODE_STATE);
  });
});
