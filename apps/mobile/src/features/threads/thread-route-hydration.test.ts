import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deletedSideChatRouteOutcome,
  reopenedThreadOutcome,
  shouldClearPreviewedSideChat,
  threadRouteIsHydrating,
} from "./thread-route-hydration";

const settled = {
  isLoadingConnections: false,
  environmentRegistered: true,
  localCacheRead: true,
  connectionState: "connected" as const,
  shellStatus: "live" as const,
  shellHasError: false,
  detailStatus: "live" as const,
  detailHasError: false,
};

describe("threadRouteIsHydrating", () => {
  it("waits for shell and thread detail hydration", () => {
    expect(threadRouteIsHydrating({ ...settled, shellStatus: "synchronizing" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, shellStatus: "empty" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "synchronizing" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "empty" })).toBe(true);
  });

  it("waits for the local cache before trusting an offline connection", () => {
    const offline = {
      ...settled,
      connectionState: "offline" as const,
      detailStatus: "empty" as const,
    };
    expect(threadRouteIsHydrating({ ...offline, localCacheRead: false })).toBe(true);
    expect(threadRouteIsHydrating(offline)).toBe(false);
    expect(threadRouteIsHydrating({ ...offline, connectionState: "reconnecting" })).toBe(false);
    expect(threadRouteIsHydrating({ ...offline, connectionState: "connecting" })).toBe(true);
    expect(
      threadRouteIsHydrating({ ...offline, localCacheRead: false, environmentRegistered: false }),
    ).toBe(false);
  });

  it("stops waiting once an empty detail has an actionable outcome", () => {
    expect(
      threadRouteIsHydrating({
        ...settled,
        shellStatus: "empty",
        shellHasError: true,
        detailStatus: "deleted",
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        detailStatus: "empty",
        detailHasError: true,
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "available",
        detailStatus: "empty",
      }),
    ).toBe(false);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "deleted" })).toBe(false);
  });
});

describe("reopenedThreadOutcome", () => {
  const open = { archivedAt: null, deletedAt: null };
  const archived = { ...open, archivedAt: "2026-01-01" };
  const synced = {
    alone: true,
    removed: false,
    isLoadingConnections: false,
    environmentRegistered: true,
    connectionState: "connected" as const,
    detailStatus: "live" as const,
    detailHasError: false,
    thread: open,
  };

  it("closes a reopened chat only when its detail says it was archived or deleted", () => {
    expect(reopenedThreadOutcome({ ...synced, thread: archived })).toBe("close");
    expect(reopenedThreadOutcome({ ...synced, thread: { ...open, deletedAt: "2026-01-01" } })).toBe(
      "close",
    );
    expect(reopenedThreadOutcome({ ...synced, detailStatus: "deleted", thread: null })).toBe(
      "close",
    );
    expect(reopenedThreadOutcome(synced)).toBe("keep");
    for (const detailStatus of ["empty", "cached", "synchronizing", "live"] as const) {
      expect(reopenedThreadOutcome({ ...synced, detailStatus, thread: null })).toBe("keep");
    }
    // A chat still being created: its first read can miss.
    expect(reopenedThreadOutcome({ ...synced, detailStatus: "deleted" })).toBe("keep");
    // A route above it, a sheet, or a subagent in its inspector: closing would remove those.
    expect(reopenedThreadOutcome({ ...synced, alone: false, thread: archived })).toBe("keep");
  });

  it("closes a reopened chat whose removal the shell applied, whatever its cached detail says", () => {
    // A thread deleted while the app was closed keeps its cached detail and never reads as deleted.
    expect(reopenedThreadOutcome({ ...synced, removed: true })).toBe("close");
    expect(
      reopenedThreadOutcome({
        ...synced,
        removed: true,
        detailStatus: "cached",
        detailHasError: true,
      }),
    ).toBe("close");
    expect(reopenedThreadOutcome({ ...synced, removed: true, alone: false })).toBe("keep");
  });

  it("trusts cached archived detail only when no synced read is coming", () => {
    // Another client can unarchive the chat while this app is closed.
    const cached = { ...synced, detailStatus: "cached" as const, thread: archived };
    expect(reopenedThreadOutcome(cached)).toBe("wait");
    expect(reopenedThreadOutcome({ ...cached, detailStatus: "synchronizing" })).toBe("wait");
    expect(reopenedThreadOutcome({ ...cached, connectionState: "connecting" })).toBe("wait");
    expect(
      reopenedThreadOutcome({
        ...cached,
        isLoadingConnections: true,
        environmentRegistered: false,
        connectionState: "available",
      }),
    ).toBe("wait");
    // No endless loading screen: offline, a failed attempt or a failed read closes it.
    for (const connectionState of ["offline", "reconnecting", "error", "available"] as const) {
      expect(reopenedThreadOutcome({ ...cached, connectionState })).toBe("close");
    }
    expect(reopenedThreadOutcome({ ...cached, detailHasError: true })).toBe("close");
    expect(reopenedThreadOutcome({ ...cached, environmentRegistered: false })).toBe("close");
  });
});

describe("deletedSideChatRouteOutcome", () => {
  const envId = EnvironmentId.make("env-1");
  const parentId = ThreadId.make("parent-1");
  const sideChatId = ThreadId.make("side-chat-1");

  it("pops a pushed side chat when its parent thread is directly below, else replaces with parent", () => {
    const parentRoute = {
      name: "Thread",
      params: { environmentId: String(envId), threadId: String(parentId) },
    };
    const sideChatRoute = {
      name: "Thread",
      params: { environmentId: String(envId), threadId: String(sideChatId) },
    };

    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "pushed",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: true,
        routes: [{ name: "Home" }, parentRoute, sideChatRoute],
        index: 2,
      }),
    ).toEqual({ kind: "pop" });

    // Even when a file screen is above the side chat, resolving against the side chat's own stack index still detects the parent below it.
    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "pushed",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: true,
        routes: [{ name: "Home" }, parentRoute, sideChatRoute, { name: "ThreadFile" }],
        index: 2,
      }),
    ).toEqual({ kind: "pop" });

    // Cold deep-link with no parent below replaces with the captured parent thread.
    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "pushed",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: false,
        routes: [sideChatRoute],
        index: 0,
      }),
    ).toEqual({
      kind: "replace-parent",
      parent: { environmentId: envId, threadId: parentId },
    });

    // Deep-link stacked over Home or a draft route still returns to the captured parent thread.
    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "pushed",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: true,
        routes: [{ name: "Home" }, sideChatRoute],
        index: 1,
      }),
    ).toEqual({
      kind: "replace-parent",
      parent: { environmentId: envId, threadId: parentId },
    });
    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "pushed",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: true,
        routes: [
          { name: "Home" },
          {
            name: "Thread",
            params: {
              environmentId: String(envId),
              threadId: String(parentId),
              draft: { requestId: "draft-1" },
            },
          },
          sideChatRoute,
        ],
        index: 2,
      }),
    ).toEqual({
      kind: "replace-parent",
      parent: { environmentId: envId, threadId: parentId },
    });
  });

  it("hides a docked inspector side chat and dismisses a maximized side chat on deletion", () => {
    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "docked",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: false,
      }),
    ).toEqual({ kind: "hide-docked" });

    expect(
      deletedSideChatRouteOutcome({
        isSideChat: true,
        detailStatus: "deleted",
        presentation: "maximized",
        environmentId: envId,
        parentThreadId: parentId,
        canGoBack: true,
      }),
    ).toEqual({ kind: "dismiss" });
  });

  it("leaves the side chat open when not deleted and leaves regular threads untouched", () => {
    for (const presentation of ["pushed", "docked", "maximized"] as const) {
      for (const detailStatus of ["live", "cached", "synchronizing", "empty"] as const) {
        expect(
          deletedSideChatRouteOutcome({
            isSideChat: true,
            detailStatus,
            presentation,
            environmentId: envId,
            parentThreadId: parentId,
            canGoBack: true,
          }),
        ).toEqual({ kind: "none" });
      }
      expect(
        deletedSideChatRouteOutcome({
          isSideChat: false,
          detailStatus: "deleted",
          presentation,
          environmentId: envId,
          parentThreadId: parentId,
          canGoBack: true,
        }),
      ).toEqual({ kind: "none" });
    }
  });
});

describe("shouldClearPreviewedSideChat", () => {
  it("clears a previewed side chat when deleted, removed by shell, or dropped from shell while parent stays live", () => {
    expect(
      shouldClearPreviewedSideChat({
        previewTargetType: "thread",
        previewedSideChat: true,
        hadSideChatShell: true,
        previewedShellPresent: true,
        previewedDetailStatus: "deleted",
        removedByShell: false,
        parentShellPresent: true,
      }),
    ).toBe(true);

    expect(
      shouldClearPreviewedSideChat({
        previewTargetType: "thread",
        previewedSideChat: false,
        hadSideChatShell: true,
        previewedShellPresent: false,
        previewedDetailStatus: "empty",
        removedByShell: true,
        parentShellPresent: true,
      }),
    ).toBe(true);

    expect(
      shouldClearPreviewedSideChat({
        previewTargetType: "thread",
        previewedSideChat: false,
        hadSideChatShell: true,
        previewedShellPresent: false,
        previewedDetailStatus: "cached",
        removedByShell: false,
        parentShellPresent: true,
      }),
    ).toBe(true);
  });

  it("keeps live side chats, subagents, non-thread previews, and disconnected shells open", () => {
    // Live side chat (for example after canceling delete confirmation or RPC failure).
    expect(
      shouldClearPreviewedSideChat({
        previewTargetType: "thread",
        previewedSideChat: true,
        hadSideChatShell: true,
        previewedShellPresent: true,
        previewedDetailStatus: "live",
        removedByShell: false,
        parentShellPresent: true,
      }),
    ).toBe(false);

    // Subagent thread preview is not a side chat.
    expect(
      shouldClearPreviewedSideChat({
        previewTargetType: "thread",
        previewedSideChat: false,
        hadSideChatShell: false,
        previewedShellPresent: false,
        previewedDetailStatus: "deleted",
        removedByShell: true,
        parentShellPresent: true,
      }),
    ).toBe(false);

    // Non-thread inspector targets are untouched.
    for (const previewTargetType of ["linkedThread", "device", "localPreview", null] as const) {
      expect(
        shouldClearPreviewedSideChat({
          previewTargetType,
          previewedSideChat: true,
          hadSideChatShell: true,
          previewedShellPresent: false,
          previewedDetailStatus: "deleted",
          removedByShell: true,
          parentShellPresent: true,
        }),
      ).toBe(false);
    }

    // Whole-environment shell clear (parent also absent) does not falsely dismiss.
    expect(
      shouldClearPreviewedSideChat({
        previewTargetType: "thread",
        previewedSideChat: false,
        hadSideChatShell: true,
        previewedShellPresent: false,
        previewedDetailStatus: "cached",
        removedByShell: false,
        parentShellPresent: false,
      }),
    ).toBe(false);
  });
});
