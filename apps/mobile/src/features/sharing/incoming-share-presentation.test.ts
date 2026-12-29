import { describe, expect, it } from "@effect/vitest";

import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  canHandShareToDraft,
  transitionIncomingSharePresentation,
} from "./incoming-share-presentation";

describe("incoming share presentation", () => {
  it("does not reopen a dismissed share when refresh returns a new object for the same id", () => {
    const presented = transitionIncomingSharePresentation(EMPTY_INCOMING_SHARE_PRESENTATION_STATE, {
      isShareSheetPresented: false,
      pendingShareId: "share-1",
    });
    expect(presented.shareIdToPresent).toBe("share-1");

    const whilePresented = transitionIncomingSharePresentation(presented.state, {
      isShareSheetPresented: true,
      pendingShareId: "share-1",
    });
    expect(whilePresented).toEqual({ state: presented.state, shareIdToPresent: null });

    const dismissed = transitionIncomingSharePresentation(whilePresented.state, {
      isShareSheetPresented: false,
      pendingShareId: "share-1",
    });
    expect(dismissed.state.dismissedShareId).toBe("share-1");

    expect(
      transitionIncomingSharePresentation(dismissed.state, {
        isShareSheetPresented: false,
        pendingShareId: "share-1",
      }),
    ).toEqual({ state: dismissed.state, shareIdToPresent: null });
  });

  it("hands a dismissed share to the next draft the user starts, not to a saved draft they reopen", () => {
    const dismissed = { presentedShareId: null, dismissedShareId: "share-1" };
    const hand = (shareId: string, reopensSavedDraft: boolean) =>
      canHandShareToDraft(dismissed, { shareId, reopensSavedDraft });
    expect(hand("share-1", true)).toBe(false);
    expect(hand("share-1", false)).toBe(true);
    // A share that arrives while the saved draft is open was never dismissed.
    expect(hand("share-2", true)).toBe(true);
  });
});
