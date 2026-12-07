import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  EnvironmentId,
  FILL_PREVIEW_VIEWPORT,
  ThreadId,
} from "@t3tools/contracts";
import { type ComponentProps, useEffect, useLayoutEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

import type { PreviewableServer } from "./useDiscoveredLocalServers";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_tabId: string, _url: string): Promise<void> => undefined),
  rememberPreviewUrl: vi.fn(),
  readPreparedConnection: vi.fn(() => ({ httpBaseUrl: "http://172.25.85.75:3773" })),
  readEnvironmentScope: vi.fn((_environmentId?: unknown, _scope?: unknown) => true),
  setAnnotationSendEnabled: vi.fn(async (_tabId: string, _enabled: boolean): Promise<void> => {}),
  cancelPickElement: vi.fn(async (_tabId: string) => undefined),
  openPictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  closePictureInPicture: vi.fn(async (_tabId: string): Promise<void> => undefined),
  pickElement: vi.fn(),
  addPreviewAnnotation: vi.fn(),
  addImage: vi.fn(),
  pictureInPicture: false,
  showEmptyState: false,
  idleServerTab: false,
  idleDesktopTab: false,
  idleDesktopOverlay: false,
  loading: false,
  nativeServerTab: false,
  streamedServerTab: false,
  serverEpoch: null as string | null,
  servers: [] as PreviewableServer[],
  recordingTabIds: new Set<string>(),
  recordingRuntimeTabId: null as string | null,
  recordVisitForThread: vi.fn(),
  captureScreenshot: vi.fn(),
  stopBrowserRecording: vi.fn(),
  readArtifact: vi.fn(async (_path: string) => new Uint8Array([1, 2, 3])),
  annotateRequestListeners: new Set<
    (event: { readonly tabId: string; readonly selectContextTarget: boolean }) => void
  >(),
}));

const STUB_BROWSER_DEFAULTS = {
  viewport: FILL_PREVIEW_VIEWPORT,
  zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR,
  appearance: DEFAULT_PREVIEW_APPEARANCE,
  autoShowFloatingPreview: true,
  profiles: BUILT_IN_BROWSER_PROFILES,
  profileId: DEFAULT_BROWSER_PROFILE_ID,
};

// The desktop bridge only exists inside Electron; the view reads it once at import.
vi.mock(import("./previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    navigate: mocks.navigate,
    pickElement: mocks.pickElement,
    captureScreenshot: mocks.captureScreenshot,
    readArtifact: mocks.readArtifact,
    revealArtifact: vi.fn(async () => undefined),
    annotationVoice: { onEvent: () => () => {}, update: async () => {} },
    setAnnotationSendEnabled: mocks.setAnnotationSendEnabled,
    cancelPickElement: mocks.cancelPickElement,
    refresh: vi.fn(async () => undefined),
    goBack: vi.fn(async () => undefined),
    goForward: vi.fn(async () => undefined),
    hardReload: vi.fn(async () => undefined),
    openDevTools: vi.fn(async () => undefined),
    setColorScheme: vi.fn(async () => undefined),
    zoomIn: vi.fn(async () => undefined),
    zoomOut: vi.fn(async () => undefined),
    resetZoom: vi.fn(async () => undefined),
    clearCookies: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
    pictureInPicture: {
      open: mocks.openPictureInPicture,
      close: mocks.closePictureInPicture,
    },
    findInPage: vi.fn(async () => undefined),
    stopFindInPage: vi.fn(async () => undefined),
    onFindResult: vi.fn(() => () => undefined),
    onAnnotateRequest: vi.fn(
      (
        listener: (event: {
          readonly tabId: string;
          readonly selectContextTarget: boolean;
        }) => void,
      ) => {
        mocks.annotateRequestListeners.add(listener);
        return () => {
          mocks.annotateRequestListeners.delete(listener);
        };
      },
    ),
  } as never,
}));
vi.mock(import("~/browserHistoryStore"), async (original) => ({
  ...(await original()),
  recordVisitForThread: mocks.recordVisitForThread,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readPreparedConnection: mocks.readPreparedConnection as never,
  readEnvironmentScope: mocks.readEnvironmentScope,
  useEnvironmentScope: mocks.readEnvironmentScope,
}));
vi.mock(import("~/browser/browserDefaults"), async (original) => ({
  ...(await original()),
  useBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
  getBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
}));
vi.mock(import("~/previewStateStore"), async (original) => ({
  ...(await original()),
  rememberPreviewUrl: mocks.rememberPreviewUrl,
  useThreadPreviewState: (() => ({
    activeTabId: "tab-1",
    serverEpoch: mocks.serverEpoch,
    desktopByTabId: {
      "tab-1": {
        hasWebContents: true,
        navStatus: mocks.idleDesktopOverlay
          ? { _tag: "Idle" }
          : { _tag: "Success", url: "http://example.com/", title: "Example" },
        canGoBack: false,
        canGoForward: false,
        loading: mocks.loading,
        zoomFactor: 1,
        pictureInPicture: mocks.pictureInPicture,
        colorScheme: "system",
        audioMuted: false,
        audible: false,
        controller: "none",
      },
    },
    recentlySeenUrls: [],
    sessions: mocks.showEmptyState
      ? {}
      : mocks.idleServerTab || mocks.idleDesktopTab
        ? {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.idleDesktopTab ? "desktop" : "server",
              navStatus: { _tag: "Idle" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          }
        : {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.nativeServerTab || mocks.streamedServerTab ? "server" : "desktop",
              navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          },
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({ label: "WSL" })) as never,
  useEnvironmentHttpBaseUrl: () => "http://172.25.85.75:3773",
  usePrimaryEnvironmentId: () => null,
}));
vi.mock(import("~/browser/browserRecording"), async (original) => ({
  ...(await original()),
  findActiveBrowserRecordingRuntimeTabId: () => mocks.recordingRuntimeTabId,
  useActiveBrowserRecordingTabIds: () => mocks.recordingTabIds,
  stopBrowserRecording: mocks.stopBrowserRecording,
}));
vi.mock(import("./useDiscoveredLocalServers"), async (original) => ({
  ...(await original()),
  useDiscoveredLocalServers: () => mocks.servers,
}));
vi.mock(import("./usePreviewSession"), async (original) => ({
  ...(await original()),
  usePreviewSession: () => {},
}));

// Capture toasts belong to the capture's thread and only render while it is open.
vi.mock(import("~/hooks/useThreadRouteTarget"), async (original) => ({
  ...(await original()),
  useThreadRouteTarget: () => ({
    kind: "server" as const,
    threadRef: { environmentId: "environment-1", threadId: "thread-1" } as never,
  }),
}));

vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  useRendersServerTabNatively: () => mocks.nativeServerTab,
}));

vi.mock(import("~/browser/browserViewportActions"), { spy: true });
// The real surface opens a preview stream to the server; only its box matters here.
vi.mock(import("~/browser/ServerBrowserSurface"), async (original) => ({
  ...(await original()),
  ServerBrowserSurface: ((props: { className?: string }) => (
    <div data-testid="server-browser-surface" className={props.className} />
  )) as never,
}));

import { useStableCallback } from "~/hooks/useStableCallback";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { PreviewView } from "./PreviewView";
import { ToastProvider } from "~/components/ui/toast";
import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "../chat/ChatComposer";

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;
const TEST_RUNTIME_TAB_ID = previewRuntimeTabId(TEST_THREAD_REF, null, "tab-1");

function view(onSendAnnotation?: ComponentProps<typeof PreviewView>["onSendAnnotation"]) {
  return (
    <PreviewView
      threadRef={TEST_THREAD_REF}
      tabId="tab-1"
      visible
      {...(onSendAnnotation ? { onSendAnnotation } : {})}
    />
  );
}

// The mocked modules and stores are shared by the whole file, so every test starts by
// resetting them.
function setup() {
  vi.clearAllMocks();
  mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
  mocks.setAnnotationSendEnabled.mockReset().mockResolvedValue(undefined);
  mocks.pickElement.mockReset();
  mocks.pictureInPicture = false;
  mocks.showEmptyState = false;
  mocks.idleServerTab = false;
  mocks.idleDesktopTab = false;
  mocks.idleDesktopOverlay = false;
  mocks.loading = false;
  mocks.nativeServerTab = false;
  mocks.streamedServerTab = false;
  mocks.serverEpoch = null;
  mocks.servers = [];
  mocks.recordingTabIds = new Set();
  mocks.recordingRuntimeTabId = null;
  mocks.annotateRequestListeners.clear();
  useComposerDraftStore.setState({
    addPreviewAnnotation: mocks.addPreviewAnnotation,
    addImage: mocks.addImage,
  });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useBrowserPointerStore.setState({ byTabId: {} });
}

describe("PreviewView", () => {
  const savedCapture = (kind: "screenshot" | "recording", sizeBytes = 3) => {
    const artifact =
      kind === "screenshot"
        ? { id: "shot", path: "/artifacts/shot.png", mimeType: "image/png", sizeBytes }
        : { id: "clip", path: "/artifacts/clip.webm", mimeType: "video/webm", sizeBytes };
    if (kind === "recording") {
      mocks.recordingRuntimeTabId = TEST_RUNTIME_TAB_ID;
      mocks.stopBrowserRecording.mockResolvedValue(artifact);
    } else {
      mocks.captureScreenshot.mockResolvedValue(artifact);
    }
    return artifact;
  };

  const renderWithComposer = (handle: Partial<ChatComposerHandle>) =>
    render(
      <ComposerHandleContext value={{ current: handle as ChatComposerHandle }}>
        <ToastProvider timeout={0}>{view()}</ToastProvider>
      </ComposerHandleContext>,
    );

  it.each([
    { kind: "screenshot", capture: "Capture screenshot", saved: "Screenshot saved" },
  ] as const)("stages a saved $kind in its chat from Attach to chat", async (capture) => {
    setup();
    const artifact = savedCapture(capture.kind);
    const attachFilesToThread = vi.fn(async (_threadRef: unknown, _files: File[]) => true);
    const attachmentLimitFor = vi.fn(() => ({ maxBytes: 1024 }));
    await using _screen = await renderWithComposer({ attachFilesToThread, attachmentLimitFor });
    await userEvent.click(page.getByRole("button", { name: capture.capture }));
    await expect.element(page.getByText(capture.saved)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy image" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));

    await vi.waitFor(() => expect(attachFilesToThread).toHaveBeenCalledOnce());
    expect(attachmentLimitFor).toHaveBeenCalledWith(TEST_THREAD_REF, {
      name: artifact.path.slice(11),
      type: artifact.mimeType,
    });
    expect(mocks.readArtifact).toHaveBeenCalledWith(artifact.id, 1024);
    const [threadRef, [file]] = attachFilesToThread.mock.calls[0]!;
    expect(threadRef).toBe(TEST_THREAD_REF);
    expect(file).toMatchObject({ name: artifact.path.slice(11), type: artifact.mimeType, size: 3 });

    attachmentLimitFor.mockReturnValue(null as never);
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
    await expect
      .element(page.getByText("Open the chat this capture came from and try again."))
      .toBeVisible();
    expect(mocks.readArtifact).toHaveBeenCalledOnce();
  });

  it("starts element annotation when requested from the preview context menu", async () => {
    setup();
    let resolvePick: (value: null) => void = () => {};
    mocks.pickElement.mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          resolvePick = resolve;
        }),
    );
    await using _screen = await render(view());

    for (const listener of mocks.annotateRequestListeners) {
      listener({ tabId: "other-tab", selectContextTarget: true });
    }
    expect(mocks.pickElement).not.toHaveBeenCalled();

    for (const listener of mocks.annotateRequestListeners) {
      listener({ tabId: TEST_RUNTIME_TAB_ID, selectContextTarget: true });
    }
    await vi.waitFor(() =>
      expect(mocks.pickElement).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID, expect.any(Object), {
        selectContextTarget: true,
      }),
    );
    await expect.element(page.getByRole("button", { name: "Cancel annotation" })).toBeVisible();

    resolvePick(null);
    await expect.element(page.getByRole("button", { name: "Annotate preview" })).toBeVisible();
  });

  it("cancels an in-flight pick on the bridge when superseded and recovers if setup fails", async () => {
    setup();
    let resolveFirstPick: (value: unknown) => void = () => {};
    const firstPick = new Promise((resolve) => {
      resolveFirstPick = resolve;
    });
    mocks.pickElement.mockImplementationOnce(() => firstPick);
    await using _screen = await render(view());

    await act(async () => {
      for (const listener of mocks.annotateRequestListeners) {
        listener({ tabId: TEST_RUNTIME_TAB_ID, selectContextTarget: true });
      }
    });
    await vi.waitFor(() => expect(mocks.pickElement).toHaveBeenCalledOnce());
    await expect.element(page.getByRole("button", { name: "Cancel annotation" })).toBeVisible();

    // Hold the replacement in `picking` while the superseded first pick resolves.
    let rejectReplacementSetup: (reason?: unknown) => void = () => {};
    let replacementSetupStarted: () => void = () => {};
    const replacementSetupCalled = new Promise<void>((resolve) => {
      replacementSetupStarted = resolve;
    });
    mocks.setAnnotationSendEnabled.mockImplementationOnce(() => {
      replacementSetupStarted();
      return new Promise<void>((_resolve, reject) => {
        rejectReplacementSetup = reject;
      });
    });
    await act(async () => {
      for (const listener of mocks.annotateRequestListeners) {
        listener({ tabId: TEST_RUNTIME_TAB_ID, selectContextTarget: true });
      }
    });

    await vi.waitFor(() =>
      expect(mocks.cancelPickElement).toHaveBeenCalledWith(TEST_RUNTIME_TAB_ID),
    );
    await replacementSetupCalled;
    await expect.element(page.getByRole("button", { name: "Cancel annotation" })).toBeVisible();

    // A stale resolution from the superseded pick must be dropped while the replacement is still picking.
    await act(async () => {
      resolveFirstPick({
        annotation: {
          id: "stale-ann",
          pageUrl: "http://example.com/",
          comment: "stale",
          elements: [],
          regions: [],
          strokes: [],
          styleChanges: [],
          screenshot: null,
        },
        submission: "attach",
      });
      await firstPick;
    });
    expect(mocks.addPreviewAnnotation).not.toHaveBeenCalled();
    expect(mocks.addImage).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Cancel annotation" })).toBeVisible();

    // Failing replacement setup recovers back to idle without starting a second pick.
    await act(async () => {
      rejectReplacementSetup(new Error("bridge unavailable"));
    });
    await expect.element(page.getByRole("button", { name: "Annotate preview" })).toBeVisible();
    expect(mocks.pickElement).toHaveBeenCalledOnce();
  });

  it.each(["same-thread", "unmount", "thread-switch"] as const)(
    "handles a send annotation when %s occurs while reading its screenshot",
    async (outcome) => {
      setup();
      const onSendAnnotation = vi.fn();
      const annotation = {
        id: `ann-${outcome}`,
        pageUrl: "http://example.com/",
        pageTitle: "Example",
        comment: "fix spacing",
        elements: [],
        regions: [],
        strokes: [],
        styleChanges: [],
        screenshot: {
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          width: 1,
          height: 1,
          cropRect: { x: 0, y: 0, width: 1, height: 1 },
        },
        createdAt: "2026-07-13T00:00:00.000Z",
      };
      mocks.pickElement.mockResolvedValueOnce({ annotation, submission: "send" });

      let readStarted!: () => void;
      const readingBytes = new Promise<void>((resolve) => {
        readStarted = resolve;
      });
      let finishRead!: (bytes: ArrayBuffer) => void;
      const bytesPromise = new Promise<ArrayBuffer>((resolve) => {
        finishRead = resolve;
      });
      const arrayBufferSpy = vi.spyOn(File.prototype, "arrayBuffer").mockImplementationOnce(() => {
        readStarted();
        return bytesPromise;
      });

      try {
        await using screen = await render(view(onSendAnnotation));
        await act(async () => {
          for (const listener of mocks.annotateRequestListeners) {
            listener({ tabId: TEST_RUNTIME_TAB_ID, selectContextTarget: true });
          }
        });
        await readingBytes;

        if (outcome === "unmount") {
          await screen.unmount();
        } else if (outcome === "thread-switch") {
          await screen.rerender(
            <PreviewView
              threadRef={{
                environmentId: TEST_THREAD_REF.environmentId,
                threadId: ThreadId.make("thread-2"),
              }}
              tabId="tab-1"
              visible
              onSendAnnotation={onSendAnnotation}
            />,
          );
        }

        await act(async () => {
          finishRead(new ArrayBuffer(1));
          await bytesPromise;
        });

        await vi.waitFor(() => {
          expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, annotation);
          expect(mocks.addImage).toHaveBeenCalledWith(
            TEST_THREAD_REF,
            expect.objectContaining({ id: annotation.id }),
          );
        });
        if (outcome === "same-thread") {
          expect(onSendAnnotation).toHaveBeenCalledWith(
            annotation,
            expect.objectContaining({ id: annotation.id }),
          );
        } else {
          expect(onSendAnnotation).not.toHaveBeenCalled();
        }
      } finally {
        arrayBufferSpy.mockRestore();
      }
    },
  );

  it("does not send into the next thread when screenshot bytes resolve after a thread-switch commit before passive effects flush", async () => {
    setup();
    const sentTo: Array<ThreadId> = [];
    const nextThreadRef = {
      environmentId: TEST_THREAD_REF.environmentId,
      threadId: ThreadId.make("thread-2"),
    };
    const annotation = {
      id: "ann-commit-race",
      pageUrl: "http://example.com/",
      pageTitle: "Example",
      comment: "fix spacing",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: {
        dataUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        width: 1,
        height: 1,
        cropRect: { x: 0, y: 0, width: 1, height: 1 },
      },
      createdAt: "2026-07-13T00:00:00.000Z",
    };
    mocks.pickElement.mockResolvedValueOnce({ annotation, submission: "send" });

    let readStarted!: () => void;
    const readingBytes = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let finishRead!: (bytes: ArrayBuffer) => void;
    const bytesPromise = new Promise<ArrayBuffer>((resolve) => {
      finishRead = resolve;
    });
    const arrayBufferSpy = vi.spyOn(File.prototype, "arrayBuffer").mockImplementationOnce(() => {
      readStarted();
      return bytesPromise;
    });

    let switchThread!: () => void;
    let passiveCleanupCount = 0;
    let passiveCleanupCountAtCommit: number | null = null;
    mocks.addPreviewAnnotation.mockImplementationOnce(() => {
      passiveCleanupCountAtCommit = passiveCleanupCount;
    });
    function ThreadSwitchHost() {
      const [currentThreadRef, setCurrentThreadRef] = useState(TEST_THREAD_REF);
      switchThread = () => setCurrentThreadRef(nextThreadRef);
      const sendForCurrentThread = useStableCallback(() => {
        sentTo.push(currentThreadRef.threadId);
      });
      useLayoutEffect(() => {
        if (currentThreadRef === nextThreadRef) {
          // Resolve the pending byte read after the thread-switch commit updates
          // useStableCallback and layout effects, but before passive effects flush.
          finishRead(new ArrayBuffer(1));
        }
      }, [currentThreadRef]);
      useEffect(() => {
        return () => {
          passiveCleanupCount += 1;
        };
      }, [currentThreadRef]);
      return (
        <PreviewView
          threadRef={currentThreadRef}
          tabId="tab-1"
          visible
          onSendAnnotation={sendForCurrentThread}
        />
      );
    }

    try {
      await using _screen = await render(<ThreadSwitchHost />);
      await act(async () => {
        for (const listener of mocks.annotateRequestListeners) {
          listener({ tabId: TEST_RUNTIME_TAB_ID, selectContextTarget: true });
        }
      });
      await readingBytes;

      switchThread();
      await bytesPromise;

      await vi.waitFor(() => {
        expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, annotation);
        expect(mocks.addImage).toHaveBeenCalledWith(
          TEST_THREAD_REF,
          expect.objectContaining({ id: annotation.id }),
        );
      });
      expect(passiveCleanupCountAtCommit).toBe(0);
      expect(sentTo).toEqual([]);
    } finally {
      arrayBufferSpy.mockRestore();
    }
  });
});
