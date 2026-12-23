import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  PreviewCloseInput,
  PreviewSessionSnapshot,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useClosedViewStore } from "~/closedViewStore";
import {
  applyPreviewServerSnapshot,
  readThreadPreviewState,
  resetPreviewStateForTests,
} from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import * as entities from "~/state/entities";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { startAgentOpenedPreviews } from "./agentOpenedPreviews";
import { closePreviewSession } from "./closePreviewSession";

vi.mock("~/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/env")>()),
  isElectron: true,
}));
vi.mock("~/state/primaryEnvironment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/primaryEnvironment")>()),
  primaryEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
}));

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "tab-1",
  navStatus: {
    _tag: "Success",
    url: "http://localhost:3000/",
    title: "Local app",
  },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-06-18T19:00:00.000Z",
};

const setPrimaryEnvironment = (environmentId: EnvironmentId | null) => {
  if (!Atom.isWritable<EnvironmentId | null, EnvironmentId | null>(primaryEnvironmentIdAtom)) {
    throw new Error("primaryEnvironmentIdAtom is not writable");
  }
  appAtomRegistry.set(primaryEnvironmentIdAtom, environmentId);
};

beforeEach(() => {
  resetPreviewStateForTests();
  setPrimaryEnvironment(null);
  useClosedViewStore.setState({ entries: [] });
});

describe("closePreviewSession", () => {
  it("suppresses stale server snapshots while the close is in flight", async () => {
    applyPreviewServerSnapshot(threadRef, snapshot);
    let finishClose: (() => void) | undefined;
    const closePreview = vi.fn(
      (_input: PreviewCloseInput) =>
        new Promise<ReturnType<typeof AsyncResult.success<void>>>((resolve) => {
          finishClose = () => resolve(AsyncResult.success(undefined));
        }),
    );

    const closing = closePreviewSession({
      closePreview: ({ input }) => closePreview(input),
      snapshot,
      tabId: snapshot.tabId,
      threadRef,
    });

    expect(useClosedViewStore.getState().entries).toEqual([]);
    expect(readThreadPreviewState(threadRef).sessions).toEqual({});
    applyPreviewServerSnapshot(threadRef, snapshot);
    expect(readThreadPreviewState(threadRef).sessions).toEqual({});

    finishClose?.();
    await closing;
    expect(useClosedViewStore.getState().entries).toMatchObject([
      { kind: "browser", threadRef, snapshot },
    ]);
    expect(closePreview).toHaveBeenCalledWith({ threadId: "thread-1", tabId: "tab-1" });
  });

  it.each([true, false])(
    "keeps a native tab mounted during close only with a desktop channel (%s)",
    async (hasDesktopBrowser) => {
      using _desktopBrowser = vi
        .spyOn(entities, "readEnvironmentHasDesktopBrowser")
        .mockReturnValue(hasDesktopBrowser);
      setPrimaryEnvironment(threadRef.environmentId);
      const desktopSnapshot = { ...snapshot, runtime: "server" as const };
      applyPreviewServerSnapshot(threadRef, desktopSnapshot);
      let finishClose: (() => void) | undefined;
      const closing = closePreviewSession({
        closePreview: () =>
          new Promise<ReturnType<typeof AsyncResult.success<void>>>((resolve) => {
            finishClose = () => resolve(AsyncResult.success(undefined));
          }),
        snapshot: desktopSnapshot,
        tabId: desktopSnapshot.tabId,
        threadRef,
      });

      expect(readThreadPreviewState(threadRef).sessions).toEqual(
        hasDesktopBrowser ? { "tab-1": desktopSnapshot } : {},
      );
      finishClose?.();
      await closing;
      expect(readThreadPreviewState(threadRef).sessions).toEqual({});
      applyPreviewServerSnapshot(threadRef, desktopSnapshot);
      expect(readThreadPreviewState(threadRef).sessions).toEqual({});
    },
  );

  it("keeps a desktop tab closed while the server close is in flight", async () => {
    using _desktopBrowser = vi
      .spyOn(entities, "readEnvironmentHasDesktopBrowser")
      .mockReturnValue(true);
    setPrimaryEnvironment(threadRef.environmentId);
    useRightPanelStore.setState({ byThreadKey: {} });
    const stopFollowing = startAgentOpenedPreviews();
    const serverTab = (tabId: string): PreviewSessionSnapshot => ({
      ...snapshot,
      tabId,
      runtime: "server",
    });
    const browserTabs = () =>
      useRightPanelStore
        .getState()
        .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.map((surface) => surface.id);
    try {
      applyPreviewServerSnapshot(threadRef, serverTab("tab-1"));
      applyPreviewServerSnapshot(threadRef, serverTab("tab-2"));
      expect(browserTabs()).toEqual(["browser:tab-1", "browser:tab-2"]);

      let finishClose: (() => void) | undefined;
      useRightPanelStore.getState().closeSurfaces(threadRef, ["browser:tab-1"]);
      const closing = closePreviewSession({
        closePreview: () =>
          new Promise<ReturnType<typeof AsyncResult.success<void>>>((resolve) => {
            finishClose = () => resolve(AsyncResult.success(undefined));
          }),
        snapshot: serverTab("tab-1"),
        tabId: "tab-1",
        threadRef,
      });
      expect(browserTabs()).toEqual(["browser:tab-2"]);
      expect(readThreadPreviewState(threadRef).sessions["tab-1"]).toEqual(serverTab("tab-1"));
      expect(readThreadPreviewState(threadRef).closingTabIds.has("tab-1")).toBe(true);

      // Another tab finishes loading before the server confirms the close.
      applyPreviewServerSnapshot(threadRef, {
        ...serverTab("tab-2"),
        updatedAt: "2026-06-18T19:00:01.000Z",
      });
      expect(browserTabs()).toEqual(["browser:tab-2"]);

      finishClose?.();
      await closing;
      expect(browserTabs()).toEqual(["browser:tab-2"]);
      expect(readThreadPreviewState(threadRef).sessions["tab-1"]).toBeUndefined();
      expect(readThreadPreviewState(threadRef).closingTabIds.has("tab-1")).toBe(false);
    } finally {
      stopFollowing();
    }
  });
});
