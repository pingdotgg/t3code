import { describe, expect, it } from "@effect/vitest";

import {
  assumeComposerControlledState,
  isComposerNativeEcho,
  resolveComposerControlledEventCount,
  type ComposerNativeEventSnapshot,
} from "./composerEditorRevision";
import {
  isPendingListContinuationActive,
  resolveNativeListContinuationStep,
  type PendingListContinuation,
} from "./composerListContinuation";

const MAX_CHARS = 120_000;

describe("resolveNativeListContinuationStep", () => {
  it("handles two-event autocorrect + Return batched before React re-renders (F1)", () => {
    // Native emitted event 1 ("- teh" -> "- the"), then event 2 ("- the" -> "- the\n") before React rendered.
    const snapshots: ComposerNativeEventSnapshot[] = [
      { eventCount: 0, value: "- teh", selection: { start: 5, end: 5 } },
      { eventCount: 1, value: "- the", selection: { start: 5, end: 5 } },
    ];
    const prevNativeValue = snapshots.at(-1)!.value;
    const step = resolveNativeListContinuationStep(
      null,
      prevNativeValue,
      "- the\n",
      { start: 6, end: 6 },
      2,
      0,
      false,
      true,
      false,
      MAX_CHARS,
    );
    expect(step.rewritten).toBe(true);
    expect(step.value).toBe("- the\n- ");
    expect(step.selection).toEqual({ start: 8, end: 8 });
    expect(step.nextPending).toMatchObject({
      raw: "- the\n",
      continued: "- the\n- ",
      rawCaret: 6,
      channel: "text",
      eventCount: 2,
      resetGeneration: 0,
    });
  });

  it("handles Android ordering A: deferred onSelectionChanged after text event does not revert continuation (F2A)", () => {
    const step1 = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      10,
      null,
      false,
      true,
      false,
      MAX_CHARS,
    );
    expect(step1.rewritten).toBe(true);
    expect(step1.value).toBe("- foo\n- ");

    // Deferred onSelectionChanged arrives at eventCount 11 with the pre-continuation raw text & caret.
    const step2 = resolveNativeListContinuationStep(
      step1.nextPending,
      "- foo\n",
      "- foo\n",
      { start: 6, end: 6 },
      11,
      null,
      true,
      true,
      false,
      MAX_CHARS,
    );
    expect(step2.rewritten).toBe(true);
    expect(step2.value).toBe("- foo\n- ");
    expect(step2.selection).toEqual({ start: 8, end: 8 });
    expect(step2.nextPending?.eventCount).toBe(11);
    expect(isPendingListContinuationActive(step2.nextPending, true, "- foo\n- ", 11, null)).toBe(
      true,
    );
  });

  it("handles Android ordering B: selection event carries newline first, then paired text event arrives (F2B)", () => {
    const step1 = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      10,
      null,
      true,
      true,
      false,
      MAX_CHARS,
    );
    expect(step1.rewritten).toBe(true);
    expect(step1.value).toBe("- foo\n- ");
    expect(step1.nextPending?.channel).toBe("selection");

    // Paired afterTextChanged arrives at eventCount 11 with raw text.
    const step2 = resolveNativeListContinuationStep(
      step1.nextPending,
      "- foo\n",
      "- foo\n",
      { start: 6, end: 6 },
      11,
      null,
      false,
      true,
      false,
      MAX_CHARS,
    );
    expect(step2.rewritten).toBe(true);
    expect(step2.value).toBe("- foo\n- ");
    expect(step2.nextPending?.channel).toBe("text");
    expect(step2.nextPending?.eventCount).toBe(11);
  });

  it("does not swallow iOS Undo right after list continuation (O1)", () => {
    const step1 = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      5,
      0,
      false,
      true,
      false,
      MAX_CHARS,
    );
    expect(step1.rewritten).toBe(true);
    expect(step1.value).toBe("- foo\n- ");

    // Native applied "- foo\n- " silently (assumed controlled state), then user triggers Undo -> "- foo\n".
    const undoStep = resolveNativeListContinuationStep(
      step1.nextPending,
      "- foo\n- ",
      "- foo\n",
      { start: 6, end: 6 },
      6,
      0,
      false,
      true,
      false,
      MAX_CHARS,
    );
    expect(undoStep.rewritten).toBe(false);
    expect(undoStep.value).toBe("- foo\n");
    expect(undoStep.nextPending).toBeNull();
  });

  it("does not yank back a user tap that moves the caret on the raw text (O1)", () => {
    const step1 = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      5,
      0,
      false,
      true,
      false,
      MAX_CHARS,
    );
    const tapStep = resolveNativeListContinuationStep(
      step1.nextPending,
      "- foo\n",
      "- foo\n",
      { start: 2, end: 2 },
      6,
      0,
      true,
      true,
      false,
      MAX_CHARS,
    );
    expect(tapStep.rewritten).toBe(false);
    expect(tapStep.selection).toEqual({ start: 2, end: 2 });
    expect(tapStep.nextPending).toBeNull();
  });

  it("preserves fast typing after Return without losing characters", () => {
    const step1 = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      5,
      null,
      false,
      true,
      false,
      MAX_CHARS,
    );
    const fastKey = resolveNativeListContinuationStep(
      step1.nextPending,
      "- foo\n",
      "- foo\na",
      { start: 7, end: 7 },
      6,
      null,
      false,
      true,
      false,
      MAX_CHARS,
    );
    expect(fastKey.rewritten).toBe(false);
    expect(fastKey.value).toBe("- foo\na");
    expect(fastKey.nextPending).toBeNull();
  });

  it("bypasses continuation on dictation rebase, paste, flushPendingInput, or when disabled (O2/F10)", () => {
    const step1 = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      5,
      0,
      false,
      true,
      false,
      MAX_CHARS,
    );
    // Bypass active (e.g. dictation rebase or paste or flushPendingInput)
    const bypassed = resolveNativeListContinuationStep(
      step1.nextPending,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      6,
      0,
      false,
      true,
      true,
      MAX_CHARS,
    );
    expect(bypassed.rewritten).toBe(false);
    expect(bypassed.nextPending).toBeNull();

    // Preference turned off
    const disabled = resolveNativeListContinuationStep(
      null,
      "- foo",
      "- foo\n",
      { start: 6, end: 6 },
      7,
      0,
      false,
      false,
      false,
      MAX_CHARS,
    );
    expect(disabled.rewritten).toBe(false);
    expect(disabled.value).toBe("- foo\n");
    expect(disabled.nextPending).toBeNull();
  });
});

describe("isPendingListContinuationActive (F3/F4/O3)", () => {
  const pending: PendingListContinuation = {
    raw: "- a\n",
    continued: "- a\n- ",
    selection: { start: 6, end: 6 },
    rawCaret: 4,
    channel: "text",
    eventCount: 8,
    resetGeneration: 1,
  };

  it("forces the stamp even when an older snapshot already had the same continued text (F3)", () => {
    // User previously had "- a\n- " at event 4, deleted back to "- a", and pressed Return at event 8.
    const snapshots = assumeComposerControlledState(
      [
        { eventCount: 4, value: "- a\n- ", selection: { start: 6, end: 6 } },
        { eventCount: 8, value: "- a\n", selection: { start: 4, end: 4 } },
      ],
      4,
      "- a\n- ",
    );
    // Without pendingContinuation forcing mostRecentEventCount, revision resolution falls back to 4.
    expect(resolveComposerControlledEventCount("- a\n- ", { start: 6, end: 6 }, 8, snapshots)).toBe(
      4,
    );
    expect(isComposerNativeEcho("- a\n- ", { start: 6, end: 6 }, 8, snapshots)).toBe(false);
    // With pendingContinuation active, the render forces eventCount 8 and supplies selection {6, 6}.
    expect(isPendingListContinuationActive(pending, true, "- a\n- ", 8, 1)).toBe(true);
  });

  it("deactivates on failed-send same-text restore at a newer revision, reset generation advance, or toggle off (O3)", () => {
    // Newer revision (e.g. failed send restored same text later) -> inactive
    expect(isPendingListContinuationActive(pending, true, "- a\n- ", 9, 1)).toBe(false);
    // Reset generation advanced (draft switched / cleared) -> inactive
    expect(isPendingListContinuationActive(pending, true, "- a\n- ", 8, 2)).toBe(false);
    // User toggled setting off -> inactive
    expect(isPendingListContinuationActive(pending, false, "- a\n- ", 8, 1)).toBe(false);
    // Android (resetGeneration = null) -> active when eventCount & value match
    expect(
      isPendingListContinuationActive(
        { ...pending, resetGeneration: null },
        true,
        "- a\n- ",
        8,
        null,
      ),
    ).toBe(true);
  });
});
