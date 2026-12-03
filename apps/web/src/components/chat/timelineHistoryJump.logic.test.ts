import { describe, expect, it } from "vite-plus/test";

import {
  IDLE_HISTORY_TOP_JUMP,
  armHistoryTopJump,
  canTriggerHistoryLoadEarlier,
  classifyTimelineJumpKeyDown,
  resolveArmedEscapeHatch,
  resolveArmedPromiseSettled,
  shouldReleaseFollowForTopJump,
  syncHistoryTopJump,
  type TimelineJumpKeyInput,
} from "./timelineHistoryJump.logic";

function baseKeyInput(overrides?: Partial<TimelineJumpKeyInput>): TimelineJumpKeyInput {
  return {
    platform: "MacIntel",
    key: "ArrowUp",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 38,
    repeat: false,
    consumed: false,
    defaultPrevented: false,
    targetInScrollNode: true,
    targetIsDocumentBody: false,
    inSideChatPane: false,
    scrollNodeBlockedByAncestor: false,
    blockedByFloatingLayer: false,
    editableFocused: false,
    terminalFocused: false,
    previewFocused: false,
    commandPaletteOpen: false,
    modelPickerOpen: false,
    fullscreenAppOpen: false,
    innerScrollerConsumes: false,
    customShortcutMatched: false,
    ...overrides,
  };
}

describe("classifyTimelineJumpKeyDown", () => {
  it("resolves Command+ArrowUp and Command+ArrowDown on macOS for timeline and body targets", () => {
    expect(classifyTimelineJumpKeyDown(baseKeyInput())).toBe("up");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ key: "ArrowDown", keyCode: 40 }))).toBe(
      "down",
    );
    expect(
      classifyTimelineJumpKeyDown(
        baseKeyInput({ targetInScrollNode: false, targetIsDocumentBody: true }),
      ),
    ).toBe("up");
  });

  it("ignores non-macOS platforms, extra modifiers, IME composition, and consumed events", () => {
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ platform: "Linux x86_64" }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ platform: "Win32" }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ metaKey: false }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ shiftKey: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ altKey: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ ctrlKey: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ isComposing: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ keyCode: 229 }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ consumed: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ defaultPrevented: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ key: "ArrowLeft" }))).toBe("ignore");
  });

  it("returns prevent-only on repeated presses so holding the key does not cascade loads", () => {
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ repeat: true }))).toBe("prevent-only");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ key: "ArrowDown", repeat: true }))).toBe(
      "prevent-only",
    );
  });

  it("respects editable focus, blocking surfaces, custom shortcuts, inner scrollers, and side-chat scoping", () => {
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ editableFocused: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ terminalFocused: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ previewFocused: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ commandPaletteOpen: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ modelPickerOpen: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ fullscreenAppOpen: true }))).toBe("ignore");
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ scrollNodeBlockedByAncestor: true }))).toBe(
      "ignore",
    );
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ blockedByFloatingLayer: true }))).toBe(
      "ignore",
    );
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ customShortcutMatched: true }))).toBe(
      "ignore",
    );
    expect(classifyTimelineJumpKeyDown(baseKeyInput({ innerScrollerConsumes: true }))).toBe(
      "ignore",
    );
    expect(
      classifyTimelineJumpKeyDown(
        baseKeyInput({
          targetInScrollNode: false,
          targetIsDocumentBody: true,
          inSideChatPane: true,
        }),
      ),
    ).toBe("ignore");
    expect(
      classifyTimelineJumpKeyDown(
        baseKeyInput({
          targetInScrollNode: false,
          targetIsDocumentBody: false,
        }),
      ),
    ).toBe("ignore");
  });

  it("allows embedded side chats when focus is inside the side-chat timeline and not blocked by an ancestor or external floating layer", () => {
    expect(
      classifyTimelineJumpKeyDown(
        baseKeyInput({
          targetInScrollNode: true,
          inSideChatPane: true,
          scrollNodeBlockedByAncestor: false,
          blockedByFloatingLayer: false,
        }),
      ),
    ).toBe("up");
    expect(
      classifyTimelineJumpKeyDown(
        baseKeyInput({
          targetInScrollNode: false,
          targetIsDocumentBody: true,
          innerScrollerConsumes: true,
        }),
      ),
    ).toBe("up");
  });
});

describe("history top-jump state machine", () => {
  it("transitions armed -> loading -> settling when more history remains", () => {
    const armed = armHistoryTopJump({
      identity: "thread-1",
      initialFirstRowId: "row-10",
      awaitsPromise: true,
    });
    const loading = syncHistoryTopJump(armed, {
      identity: "thread-1",
      firstRowId: "row-10",
      historyControls: { hasMoreHistory: true, loading: true, error: null },
    });
    expect(loading).toEqual({ phase: "loading", identity: "thread-1" });

    const settling = syncHistoryTopJump(loading, {
      identity: "thread-1",
      firstRowId: "row-5",
      historyControls: { hasMoreHistory: true, loading: false, error: null },
    });
    expect(settling).toEqual({ phase: "settling", identity: "thread-1" });
  });

  it("transitions loading -> settling when the final page clears historyControls to undefined", () => {
    const loading = { phase: "loading", identity: "thread-1" } as const;
    const settling = syncHistoryTopJump(loading, {
      identity: "thread-1",
      firstRowId: "row-1",
      historyControls: undefined,
    });
    expect(settling).toEqual({ phase: "settling", identity: "thread-1" });
  });

  it("settles at offset 0 on load error so the error banner stays visible and still permits retry", () => {
    const loading = { phase: "loading", identity: "thread-1" } as const;
    const erroredControls = {
      hasMoreHistory: true,
      loading: false,
      error: "Network error",
    } as const;
    expect(
      syncHistoryTopJump(loading, {
        identity: "thread-1",
        firstRowId: "row-10",
        historyControls: erroredControls,
      }),
    ).toEqual({ phase: "settling", identity: "thread-1" });
    const retrying = armHistoryTopJump({
      identity: "thread-1",
      initialFirstRowId: "row-10",
      initialError: "Network error",
      awaitsPromise: true,
    });
    expect(
      syncHistoryTopJump(retrying, {
        identity: "thread-1",
        firstRowId: "row-10",
        historyControls: erroredControls,
      }),
    ).toBe(retrying);
    expect(canTriggerHistoryLoadEarlier(erroredControls)).toBe(true);
    expect(canTriggerHistoryLoadEarlier({ hasMoreHistory: true, loading: true, error: null })).toBe(
      false,
    );
    expect(
      canTriggerHistoryLoadEarlier({ hasMoreHistory: false, loading: false, error: "Network" }),
    ).toBe(false);
    expect(canTriggerHistoryLoadEarlier(undefined)).toBe(false);
  });

  it("keeps promise-backed armed loads waiting across frames and settles when the promise resolves", () => {
    const armed = armHistoryTopJump({
      identity: "thread-1",
      initialFirstRowId: "row-10",
      awaitsPromise: true,
    });
    const pendingSnapshot = {
      identity: "thread-1",
      firstRowId: "row-10",
      historyControls: { hasMoreHistory: true, loading: false, error: null },
    };
    expect(resolveArmedEscapeHatch(armed, pendingSnapshot)).toBe(armed);
    expect(resolveArmedPromiseSettled(armed, pendingSnapshot)).toEqual({
      phase: "settling",
      identity: "thread-1",
    });
  });

  it("resolves void callers via synchronous first-row change or next-frame escape hatch", () => {
    const armed = armHistoryTopJump({
      identity: "thread-1",
      initialFirstRowId: "row-10",
      awaitsPromise: false,
    });
    expect(
      syncHistoryTopJump(armed, {
        identity: "thread-1",
        firstRowId: "row-5",
        historyControls: { hasMoreHistory: true, loading: false, error: null },
      }),
    ).toEqual({ phase: "settling", identity: "thread-1" });
    expect(
      resolveArmedEscapeHatch(armed, {
        identity: "thread-1",
        firstRowId: "row-10",
        historyControls: { hasMoreHistory: true, loading: false, error: null },
      }),
    ).toEqual({ phase: "settling", identity: "thread-1" });
  });

  it("re-enters loading from settling if a late serialized load flips loading to true", () => {
    const settling = { phase: "settling", identity: "thread-1" } as const;
    expect(
      syncHistoryTopJump(settling, {
        identity: "thread-1",
        firstRowId: "row-10",
        historyControls: { hasMoreHistory: true, loading: true, error: null },
      }),
    ).toEqual({ phase: "loading", identity: "thread-1" });
  });

  it("ignores promise settlement when already idle or when the request token is stale", () => {
    const snapshot = {
      identity: "thread-1",
      firstRowId: "row-10",
      historyControls: { hasMoreHistory: true, loading: false, error: null },
    };
    expect(resolveArmedPromiseSettled(IDLE_HISTORY_TOP_JUMP, snapshot, 1)).toBe(
      IDLE_HISTORY_TOP_JUMP,
    );
    const armed = armHistoryTopJump({
      identity: "thread-1",
      token: 2,
      initialFirstRowId: "row-10",
      awaitsPromise: true,
    });
    expect(resolveArmedPromiseSettled(armed, snapshot, 1)).toBe(armed);
    expect(resolveArmedPromiseSettled(armed, snapshot, 2)).toEqual({
      phase: "settling",
      identity: "thread-1",
    });
  });

  it("clears back to idle immediately when thread identity changes", () => {
    const states = [
      armHistoryTopJump({ identity: "thread-1", initialFirstRowId: "row-10", awaitsPromise: true }),
      { phase: "loading", identity: "thread-1" } as const,
      { phase: "settling", identity: "thread-1" } as const,
    ];
    for (const state of states) {
      expect(
        syncHistoryTopJump(state, {
          identity: "thread-2",
          firstRowId: "row-1",
          historyControls: { hasMoreHistory: true, loading: false, error: null },
        }),
      ).toBe(IDLE_HISTORY_TOP_JUMP);
    }
  });
});

describe("shouldReleaseFollowForTopJump", () => {
  it("preserves follow on threads at offset 0 and at end without unloaded history", () => {
    expect(
      shouldReleaseFollowForTopJump({
        hasMoreHistory: false,
        scrollTop: 0,
        isAtEnd: true,
      }),
    ).toBe(false);
  });

  it("releases follow when unloaded history exists or the viewport can scroll up", () => {
    expect(
      shouldReleaseFollowForTopJump({
        hasMoreHistory: true,
        scrollTop: 0,
        isAtEnd: true,
      }),
    ).toBe(true);
    expect(
      shouldReleaseFollowForTopJump({
        hasMoreHistory: false,
        scrollTop: 120,
        isAtEnd: true,
      }),
    ).toBe(true);
    expect(
      shouldReleaseFollowForTopJump({
        hasMoreHistory: false,
        scrollTop: 0,
        isAtEnd: false,
      }),
    ).toBe(true);
  });
});
