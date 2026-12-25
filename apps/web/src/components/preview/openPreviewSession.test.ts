import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type { PreviewSessionSnapshot } from "@t2code/contracts/preview";
import { DEFAULT_CLIENT_SETTINGS } from "@t2code/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as browserDefaults from "~/browser/browserDefaults";
import {
  BrowserSettingsReadError,
  openFileInPreview,
  openUrlInPreview,
} from "~/browser/openFileInPreview";
import * as previewRuntime from "~/browser/previewRuntime";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  hostRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "~/rightPanelStore";
import {
  applyPreviewServerSnapshot,
  readThreadPreviewState,
  resetPreviewStateForTests,
  setActivePreviewTab,
} from "~/previewStateStore";

import { addBrowserSurface } from "./addBrowserSurface";
import { openPreviewSession } from "./openPreviewSession";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

const initialUrl = "https://example.com/";
const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "tab-1",
  navStatus: {
    _tag: "Loading",
    url: initialUrl,
    title: "",
  },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-06-11T23:00:00.000Z",
};

beforeEach(() => {
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("openPreviewSession", () => {
  it("duplicates a browser beside its source using its URL, profile, viewport and runtime", async () => {
    const source: PreviewSessionSnapshot = {
      ...snapshot,
      profileId: "work",
      viewport: { _tag: "freeform", width: 800, height: 600 },
      runtime: "server",
    };
    const panels = useRightPanelStore.getState();
    panels.openBrowser(threadRef, source.tabId);
    panels.openBrowser(threadRef, "other-tab");
    const openPreview = vi.fn(async () =>
      AsyncResult.success({ ...source, tabId: "duplicate-tab" }),
    );

    await addBrowserSurface({ threadRef, openPreview, duplicateFrom: source });

    expect(openPreview).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url: initialUrl,
        profileId: "work",
        viewport: source.viewport,
        runtime: "server",
        zoomFactor: 1,
        colorScheme: "system",
      },
    });
    const state = useRightPanelStore.getState();
    expect(Object.values(state.byThreadKey)[0]?.surfaces.map((surface) => surface.id)).toEqual([
      `browser:${source.tabId}`,
      "browser:duplicate-tab",
      "browser:other-tab",
    ]);
    expect(selectActiveRightPanelSurface(state.byThreadKey, threadRef)?.id).toBe(
      "browser:duplicate-tab",
    );

    const failed = await addBrowserSurface({
      threadRef,
      duplicateFrom: source,
      openPreview: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    });
    expect(failed._tag).toBe("Failure");
    expect(useRightPanelStore.getState().byThreadKey).toBe(state.byThreadKey);

    vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const clientRendered = { ...source, runtime: undefined };
    await addBrowserSurface({ threadRef, openPreview, duplicateFrom: clientRendered });
    expect(openPreview).toHaveBeenLastCalledWith({
      environmentId: threadRef.environmentId,
      input: expect.not.objectContaining({ runtime: expect.anything() }),
    });
  });

  it("duplicates a server browser with its zoom and appearance, as reopening a closed tab does", async () => {
    const source: PreviewSessionSnapshot = {
      ...snapshot,
      runtime: "server",
      zoomFactor: 1.5,
      colorScheme: "dark",
    };
    useRightPanelStore.getState().openBrowser(threadRef, source.tabId);
    const openPreview = vi.fn(async () =>
      AsyncResult.success({ ...source, tabId: "duplicate-tab" }),
    );

    await addBrowserSurface({ threadRef, openPreview, duplicateFrom: source });

    expect(openPreview).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: expect.objectContaining({ runtime: "server", zoomFactor: 1.5, colorScheme: "dark" }),
    });
  });

  it.each(["session", "link"] as const)(
    "does not open a %s with unread settings and uses the saved profile on retry",
    async (entryPoint) => {
      const failure = new Error("Settings read failed");
      vi.spyOn(browserDefaults, "resolveBrowserDefaults").mockRejectedValueOnce(failure);
      const viewport = { _tag: "freeform", width: 1280, height: 720 } as const;
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        browserDefaultViewport: viewport,
        browserDefaultProfileId: "work",
        browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
      });
      const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
      const input = { openPreview, threadRef, url: "https://example.com/" };
      const open = entryPoint === "session" ? openPreviewSession : openUrlInPreview;

      const result = await open(input);

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(Cause.squash(result.cause)).toBeInstanceOf(BrowserSettingsReadError);
        expect(Cause.squash(result.cause)).toMatchObject({ cause: failure });
      }
      expect(openPreview).not.toHaveBeenCalled();
      expect(readThreadPreviewState(threadRef).snapshot).toBeNull();
      expect(readThreadPreviewState(threadRef).recentlySeenUrls).toEqual([]);

      await expect(open(input)).resolves.toMatchObject({ _tag: "Success" });
      expect(openPreview).toHaveBeenCalledExactlyOnceWith({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          url: input.url,
          viewport,
          profileId: "work",
        },
      });
    },
  );

  it.each(["new tab", "link"] as const)(
    "opens a server tab from a %s with the default zoom and appearance",
    async (entryPoint) => {
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        browserDefaultZoomFactor: 0.8,
        browserDefaultAppearance: "dark",
      });
      const openPreview = vi.fn(async () => AsyncResult.success(snapshot));

      if (entryPoint === "link") {
        vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
        await openUrlInPreview({ openPreview, threadRef, url: "https://t3.chat/" });
      } else {
        await openPreviewSession({ openPreview, threadRef, runtime: "server" });
      }

      expect(openPreview).toHaveBeenCalledExactlyOnceWith({
        environmentId: threadRef.environmentId,
        input: expect.objectContaining({ runtime: "server", zoomFactor: 0.8, colorScheme: "dark" }),
      });
    },
  );
});

describe("openUrlInPreview from a link", () => {
  it.each(["link"] as const)(
    "opens a side chat's %s in the parent's browser panel after the pane unmounts",
    async (entryPoint) => {
      const sideChatRef = { ...threadRef, threadId: "side-chat" as ScopedThreadRef["threadId"] };
      const unhost = hostRightPanel(sideChatRef, threadRef);
      const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
      vi.spyOn(previewRuntime, "isPreviewAvailableFor").mockReturnValue(true);
      vi.spyOn(browserDefaults, "resolveBrowserDefaults").mockImplementation(async () => {
        unhost();
        return browserDefaults.getBrowserDefaults();
      });

      if (entryPoint === "link") {
        await openUrlInPreview({ openPreview, threadRef: sideChatRef, url: "https://t3.chat/" });
      } else {
        await openFileInPreview({
          threadRef: sideChatRef,
          filePath: "/repo/index.html",
          workspaceRoot: "/repo",
          httpBaseUrl: "http://localhost:3000",
          createAssetUrl: async () => {
            unhost();
            return AsyncResult.success({ relativeUrl: "/assets/index.html", expiresAt: 0 });
          },
          openPreview,
        });
      }

      expect(openPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ threadId: threadRef.threadId }),
        }),
      );
      expect(readThreadPreviewState(threadRef).activeTabId).toBe(snapshot.tabId);
      expect(readThreadPreviewState(sideChatRef).sessions).toEqual({});
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef)?.kind,
      ).toBe("preview");
    },
  );

  it.each(["link", "file"] as const)(
    "opens a side chat's %s in the parent's browser panel after the pane unmounts",
    async (entryPoint) => {
      const sideChatRef = { ...threadRef, threadId: "side-chat" as ScopedThreadRef["threadId"] };
      const unhost = hostRightPanel(sideChatRef, threadRef);
      const openPreview = vi.fn(async () => AsyncResult.success(snapshot));
      vi.spyOn(previewRuntime, "isPreviewAvailableFor").mockReturnValue(true);
      vi.spyOn(browserDefaults, "resolveBrowserDefaults").mockImplementation(async () => {
        unhost();
        return browserDefaults.getBrowserDefaults();
      });

      if (entryPoint === "link") {
        await openUrlInPreview({ openPreview, threadRef: sideChatRef, url: "https://t3.chat/" });
      } else {
        await openFileInPreview({
          threadRef: sideChatRef,
          filePath: "/repo/index.html",
          workspaceRoot: "/repo",
          httpBaseUrl: "http://localhost:3000",
          createAssetUrl: async () => {
            unhost();
            return AsyncResult.success({ relativeUrl: "/assets/index.html", expiresAt: 0 });
          },
          openPreview,
        });
      }

      expect(openPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ threadId: threadRef.threadId }),
        }),
      );
      expect(readThreadPreviewState(threadRef).activeTabId).toBe(snapshot.tabId);
      expect(readThreadPreviewState(sideChatRef).sessions).toEqual({});
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef)?.kind,
      ).toBe("preview");
    },
  );

  // regression: #16961 a background link open switched the active preview tab
  it("keeps the current tab active for a background open", async () => {
    applyPreviewServerSnapshot(threadRef, { ...snapshot, tabId: "tab-current" });

    await openUrlInPreview({
      openPreview: async () => AsyncResult.success(snapshot),
      threadRef,
      url: "https://example.com/",
      background: true,
    });

    const state = readThreadPreviewState(threadRef);
    expect(state.activeTabId).toBe("tab-current");
    expect(Object.keys(state.sessions).toSorted()).toEqual(["tab-1", "tab-current"]);
  });

  it("keeps a tab the user picked while a background open was in flight", async () => {
    applyPreviewServerSnapshot(threadRef, { ...snapshot, tabId: "tab-current" });
    applyPreviewServerSnapshot(threadRef, { ...snapshot, tabId: "tab-other" });
    setActivePreviewTab(threadRef, "tab-current");

    await openUrlInPreview({
      openPreview: async () => {
        applyPreviewServerSnapshot(threadRef, snapshot);
        setActivePreviewTab(threadRef, "tab-other");
        return AsyncResult.success(snapshot);
      },
      threadRef,
      url: "https://example.com/",
      background: true,
    });

    expect(readThreadPreviewState(threadRef).activeTabId).toBe("tab-other");
  });
});
