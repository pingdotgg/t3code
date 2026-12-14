import { describe, expect, it } from "@effect/vitest";

import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  liveThreadShareFlowKey,
  resolveIncomingSharePresentation,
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

  it("sends incoming shares to the last opened thread instead of creating a new draft", () => {
    const targetThread = { environmentId: "env-1", threadId: "thread-1" };
    const homeRoute = { key: "home-1", name: "Home" };
    const threadRoute = {
      key: "thread-route-1",
      name: "Thread",
      params: { environmentId: "env-1", threadId: "thread-1" },
    };

    const opened = resolveIncomingSharePresentation(EMPTY_INCOMING_SHARE_PRESENTATION_STATE, {
      route: homeRoute,
      pendingShare: { id: "share-1" },
      targetThread,
    });
    expect(opened.action).toEqual({
      kind: "open-thread",
      shareId: "share-1",
      thread: targetThread,
    });

    const handed = resolveIncomingSharePresentation(opened.state, {
      route: threadRoute,
      pendingShare: { id: "share-1" },
      targetThread,
    });
    expect(handed.action).toEqual({
      kind: "hand-to-thread",
      shareId: "share-1",
      thread: targetThread,
      flowKey: liveThreadShareFlowKey(threadRoute),
      routeKey: "thread-route-1",
    });

    const consumed = resolveIncomingSharePresentation(handed.state, {
      route: threadRoute,
      pendingShare: null,
      targetThread,
    });
    expect(consumed).toEqual({
      state: EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
      action: { kind: "none" },
    });

    const nextShare = resolveIncomingSharePresentation(consumed.state, {
      route: threadRoute,
      pendingShare: { id: "share-2" },
      targetThread,
    });
    expect(nextShare.action).toEqual({
      kind: "hand-to-thread",
      shareId: "share-2",
      thread: targetThread,
      flowKey: liveThreadShareFlowKey(threadRoute),
      routeKey: "thread-route-1",
    });

    const backedOut = resolveIncomingSharePresentation(nextShare.state, {
      route: homeRoute,
      pendingShare: { id: "share-2" },
      targetThread,
    });
    expect(backedOut.action).toEqual({ kind: "none" });
    expect(backedOut.state.dismissedShareId).toBe("share-2");
  });

  it("keeps joining an open new-task draft and falls back to a draft when no thread is eligible", () => {
    const targetThread = { environmentId: "env-1", threadId: "thread-1" };
    const draftRoute = {
      key: "draft-1",
      name: "Thread",
      params: { draft: { requestId: "req-1" } },
    };

    const joinedDraft = resolveIncomingSharePresentation(EMPTY_INCOMING_SHARE_PRESENTATION_STATE, {
      route: draftRoute,
      pendingShare: { id: "share-1" },
      targetThread,
    });
    expect(joinedDraft.action).toEqual({ kind: "hand-to-draft", shareId: "share-1" });

    const fallback = resolveIncomingSharePresentation(EMPTY_INCOMING_SHARE_PRESENTATION_STATE, {
      route: { key: "home-1", name: "Home" },
      pendingShare: { id: "share-2" },
      targetThread: null,
    });
    expect(fallback.action).toEqual({ kind: "open-draft", shareId: "share-2" });

    const onFallbackDraft = resolveIncomingSharePresentation(fallback.state, {
      route: draftRoute,
      pendingShare: { id: "share-2" },
      targetThread: null,
    });
    expect(onFallbackDraft.action).toEqual({ kind: "hand-to-draft", shareId: "share-2" });

    const backedOutOfFallbackDraft = resolveIncomingSharePresentation(onFallbackDraft.state, {
      route: { key: "home-1", name: "Home" },
      pendingShare: { id: "share-2" },
      targetThread: null,
    });
    expect(backedOutOfFallbackDraft.action).toEqual({ kind: "none" });
    expect(backedOutOfFallbackDraft.state.dismissedShareId).toBe("share-2");

    const reservedProjectDraft = resolveIncomingSharePresentation(
      EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
      {
        route: { key: "home-1", name: "Home" },
        pendingShare: {
          id: "share-3",
          destination: { environmentId: "env-1", projectId: "proj-1" },
        },
        targetThread,
      },
    );
    expect(reservedProjectDraft.action).toEqual({
      kind: "open-draft",
      shareId: "share-3",
      destination: { environmentId: "env-1", projectId: "proj-1" },
    });
  });
});
