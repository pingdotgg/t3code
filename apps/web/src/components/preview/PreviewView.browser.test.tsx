import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  EnvironmentId,
  FILL_PREVIEW_VIEWPORT,
  ThreadId,
} from "@t3tools/contracts";
import { type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import type { ExternalPageRoute } from "~/browser/browserTargetResolver";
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
<<<<<<< HEAD
  desktopUrl: "http://example.com/",
  resolveIter8PageExternalUrl: vi.fn(
    (_environmentId: unknown, _url: string): ExternalPageRoute => ({
      kind: "unavailable",
      reason: "unreachable",
    }),
  ),
  iter8Frames: [] as Array<{
    pageLoadKey: string | null;
    pickNote: unknown;
    composeNote: unknown;
    openExternallyUnavailable: string | null;
  }>,
||||||| 163c174803
=======
  captureScreenshot: vi.fn(),
  stopBrowserRecording: vi.fn(),
  readArtifact: vi.fn(async (_path: string) => new Uint8Array([1, 2, 3])),
>>>>>>> 48308f146c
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
          : { _tag: "Success", url: mocks.desktopUrl, title: "Example" },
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
vi.mock(import("~/browser/browserTargetResolver"), async (original) => ({
  ...(await original()),
  resolveIter8PageExternalUrl: mocks.resolveIter8PageExternalUrl as never,
}));
// Only what the view hands the dock matters here; the dock has its own tests.
vi.mock(import("~/iter8/Iter8ReviewFrame"), async (original) => ({
  ...(await original()),
  Iter8ReviewFrame: ((props: {
    children: unknown;
    pageLoadKey: string | null;
    pickNote: unknown;
    composeNote: unknown;
    openExternallyUnavailable: string | null;
  }) => {
    mocks.iter8Frames.push({
      pageLoadKey: props.pageLoadKey,
      pickNote: props.pickNote,
      composeNote: props.composeNote,
      openExternallyUnavailable: props.openExternallyUnavailable,
    });
    return props.children;
  }) as never,
}));
// The real surface opens a preview stream to the server; only its box matters here.
vi.mock(import("~/browser/ServerBrowserSurface"), async (original) => ({
  ...(await original()),
  ServerBrowserSurface: ((props: { className?: string }) => (
    <div data-testid="server-browser-surface" className={props.className} />
  )) as never,
}));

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
  mocks.iter8Frames = [];
  mocks.desktopUrl = "http://example.com/";
  mocks.resolveIter8PageExternalUrl.mockClear();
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
<<<<<<< HEAD
      .element(page.getByPlaceholder("Search or enter URL"))
      .toHaveValue("http://example.com/");
    await expect.element(page.getByText("No preview yet")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Annotate preview" })).toBeVisible();
  });

  it("keeps the server navigation while the new desktop tab is still idle", async () => {
    setup();
    mocks.idleDesktopOverlay = true;
    await using _screen = await render(view());
    await expect
      .element(page.getByPlaceholder("Search or enter URL"))
      .toHaveValue("http://example.com/");
    await expect.element(page.getByText("No preview yet")).not.toBeInTheDocument();
  });

  it("keeps the address in the bar when Enter commits an IME composition", async () => {
    setup();
    await using _screen = await render(view());
    const input = page.getByPlaceholder("Search or enter URL");
    await input.fill("https://example.com/pinyin");

    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enter, "keyCode", { value: 229 });
    act(() => {
      input.element().dispatchEvent(enter);
    });

    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("https://example.com/pinyin");
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(true);
  });

  it("retains the annotation locally when its own environment loses access during capture", async () => {
    setup();
    const picked = annotation("annotation-revoked");
    const onSendAnnotation = vi.fn();
    let submitPick: (() => void) | undefined;
    mocks.pickElement.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          submitPick = () => resolve({ annotation: picked, submission: "send" });
        }),
    );
    await using screen = await render(view(onSendAnnotation));
    await userEvent.click(page.getByRole("button", { name: "Annotate preview" }));
    await vi.waitFor(() => expect(submitPick).toBeDefined());
    expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, true);

    mocks.readEnvironmentScope.mockImplementation(
      (environmentId?: unknown) => environmentId !== TEST_THREAD_REF.environmentId,
    );
    await screen.rerender(view(onSendAnnotation));
    expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, false);
    await act(async () => submitPick!());
    await vi.waitFor(() =>
      expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, picked),
    );
    expect(onSendAnnotation).not.toHaveBeenCalled();

    mocks.readEnvironmentScope.mockReturnValue(true);
    mocks.pickElement.mockResolvedValue({ annotation: picked, submission: "send" });
    await screen.rerender(view(onSendAnnotation));
    await userEvent.click(page.getByRole("button", { name: "Annotate preview" }));
    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(picked, null));
    expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, true);
  });

  it("still sends annotation text when the picked element's crop is malformed", async () => {
    setup();
    const picked = annotation("annotation-2", {
      dataUrl: "data:image/png;base64,%%%",
      width: 10,
      height: 10,
      cropRect: { x: 0, y: 0, width: 10, height: 10 },
    });
    const onSendAnnotation = vi.fn();
    mocks.pickElement.mockResolvedValue({ annotation: picked, submission: "send" });
    await using _screen = await render(view(onSendAnnotation));
    await userEvent.click(page.getByRole("button", { name: "Annotate preview" }));

    const sent = { ...picked, screenshot: null };
    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(sent, null));
    expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, sent);
    expect(mocks.addImage).not.toHaveBeenCalled();
  });

  it("lets the pointer reach a local server card above an idle server-rendered tab", async () => {
    setup();
    mocks.idleServerTab = true;
    mocks.servers = [
      {
        host: "localhost",
        port: 8081,
        url: "http://localhost:8081/",
        requestedUrl: "http://localhost:8081/",
        processName: "python3",
        pid: 4242,
        terminal: null,
        source: "scanner",
      },
    ];
    await using _screen = await render(<ToastProvider timeout={0}>{view()}</ToastProvider>);
    const card = page.getByRole("button", { name: /localhost:8081/ });
    await expect.element(card).toBeVisible();

    const rect = card.element().getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    expect(card.element().contains(hit)).toBe(true);
  });

  it("sizes the first device viewport of a streamed tab to its panel", async () => {
    setup();
    mocks.streamedServerTab = true;
    await using _screen = await render(<ToastProvider timeout={0}>{view()}</ToastProvider>);
    const surface = page.getByTestId("server-browser-surface");
    await expect.element(surface).toBeInTheDocument();
    const rect = surface.element().getBoundingClientRect();

    await userEvent.click(page.getByRole("button", { name: "Preview menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Show device toolbar" }));

    expect(commitBrowserViewportChange).toHaveBeenCalledWith(expect.anything(), {
      _tag: "freeform",
      ...resolveResponsiveBrowserViewportSize(rect, 1),
    });
  });

  it("focuses and selects the address from forwarded desktop actions only while visible", async () => {
    setup();
    using stack = new DisposableStack();
    const previousBridge = window.desktopBridge;
    stack.defer(() => {
      if (previousBridge) window.desktopBridge = previousBridge;
      else delete window.desktopBridge;
    });
    const listeners = new Set<(action: string) => void>();
    window.desktopBridge = {
      getWindowZoomFactor: () => 1,
      onMenuAction: (listener: (action: string) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as NonNullable<typeof window.desktopBridge>;
    await using screen = await render(view());
    const address = page.getByRole("textbox");
    const input = address.element() as HTMLInputElement;
    const forward = () =>
      act(() => {
        listeners.forEach((listener) => listener("preview.focusUrl"));
      });

    await forward();
    await expect.element(address).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    await act(() => input.blur());
    await forward();
    await expect.element(address).toHaveFocus();

    await act(() => input.blur());
    await screen.rerender(
      <PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible={false} />,
    );
    await forward();
    await expect.element(address).not.toHaveFocus();
    expect(listeners.size).toBe(0);
  });

  it("focuses the address bar each time the focus-url shortcut fires", async () => {
    setup();
    await using _screen = await render(view());
    const address = page.getByRole("textbox");

    act(() => dispatchPreviewAction("focus-url"));
    await expect.element(address).toHaveFocus();

    (address.element() as HTMLInputElement).blur();
    await expect.element(address).not.toHaveFocus();
    act(() => dispatchPreviewAction("focus-url"));
    await expect.element(address).toHaveFocus();
  });

  it("gives the review dock a new load key each time the page finishes loading again", async () => {
    setup();
    const lastKey = () => mocks.iter8Frames.at(-1)?.pageLoadKey;
    await using screen = await render(view());
    const first = lastKey();
    expect(first).toEqual(expect.any(String));

    await screen.rerender(view());
    expect(lastKey()).toBe(first);

    mocks.loading = true;
    await screen.rerender(view());
    expect(lastKey()).toBe(first);

    mocks.loading = false;
    await screen.rerender(view());
    const second = lastKey();
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);

    mocks.loading = true;
    await screen.rerender(view());
    mocks.loading = false;
    await screen.rerender(view());
    expect(lastKey()).not.toBe(second);
    expect(lastKey()).not.toBe(first);
  });

  it("has no load key for the dock before the page first finishes loading", async () => {
    setup();
    mocks.loading = true;
    await using _screen = await render(view());
    expect(mocks.iter8Frames.at(-1)?.pageLoadKey).toBeNull();
  });

  it("lets the dock pick on a desktop tab and write notes on a streamed tab", async () => {
    setup();
    await using screen = await render(view());
    expect(mocks.iter8Frames.at(-1)).toMatchObject({
      pickNote: expect.any(Function),
      composeNote: null,
    });

    mocks.streamedServerTab = true;
    await screen.rerender(view());
    expect(mocks.iter8Frames.at(-1)).toMatchObject({
      pickNote: null,
      composeNote: expect.any(Function),
    });
  });

  it("routes an iter8 page in a desktop tab through the iter8 forwarding, as a streamed tab does", async () => {
    setup();
    const pageUrl = "http://pg1.localhost:4173/cart";
    mocks.desktopUrl = pageUrl;
    mocks.resolveIter8PageExternalUrl.mockReturnValue({
      kind: "unavailable",
      reason: "no-forward",
    });
    await using _screen = await render(view());

    expect(mocks.resolveIter8PageExternalUrl).toHaveBeenCalledWith(
      TEST_THREAD_REF.environmentId,
      pageUrl,
    );
    expect(mocks.iter8Frames.at(-1)?.openExternallyUnavailable).toContain("4173");
  });

  it("leaves an ordinary page in a desktop tab out of the iter8 forwarding", async () => {
    setup();
    await using _screen = await render(view());
    expect(mocks.resolveIter8PageExternalUrl).not.toHaveBeenCalled();
    expect(mocks.iter8Frames.at(-1)?.openExternallyUnavailable).toBeNull();
  });

  it("does not reopen find when the user returns to a tab they left with find open", async () => {
    setup();
    const tabView = (tabId: string) => (
      <PreviewView threadRef={TEST_THREAD_REF} tabId={tabId} visible />
    );
    await using screen = await render(tabView("tab-1"));
    const findBar = page.getByRole("search", { name: "Find in page" });

    act(() => dispatchPreviewAction("find"));
    await expect.element(findBar).toBeInTheDocument();

    await screen.rerender(tabView("tab-2"));
    await expect.element(findBar).not.toBeInTheDocument();
    await screen.rerender(tabView("tab-1"));
    await expect.element(findBar).not.toBeInTheDocument();
||||||| 163c174803
      .element(page.getByPlaceholder("Search or enter URL"))
      .toHaveValue("http://example.com/");
    await expect.element(page.getByText("No preview yet")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Annotate preview" })).toBeVisible();
  });

  it("keeps the server navigation while the new desktop tab is still idle", async () => {
    setup();
    mocks.idleDesktopOverlay = true;
    await using _screen = await render(view());
    await expect
      .element(page.getByPlaceholder("Search or enter URL"))
      .toHaveValue("http://example.com/");
    await expect.element(page.getByText("No preview yet")).not.toBeInTheDocument();
  });

  it("keeps the address in the bar when Enter commits an IME composition", async () => {
    setup();
    await using _screen = await render(view());
    const input = page.getByPlaceholder("Search or enter URL");
    await input.fill("https://example.com/pinyin");

    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enter, "keyCode", { value: 229 });
    act(() => {
      input.element().dispatchEvent(enter);
    });

    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("https://example.com/pinyin");
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(true);
  });

  it("retains the annotation locally when its own environment loses access during capture", async () => {
    setup();
    const picked = annotation("annotation-revoked");
    const onSendAnnotation = vi.fn();
    let submitPick: (() => void) | undefined;
    mocks.pickElement.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          submitPick = () => resolve({ annotation: picked, submission: "send" });
        }),
    );
    await using screen = await render(view(onSendAnnotation));
    await userEvent.click(page.getByRole("button", { name: "Annotate preview" }));
    await vi.waitFor(() => expect(submitPick).toBeDefined());
    expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, true);

    mocks.readEnvironmentScope.mockImplementation(
      (environmentId?: unknown) => environmentId !== TEST_THREAD_REF.environmentId,
    );
    await screen.rerender(view(onSendAnnotation));
    expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, false);
    await act(async () => submitPick!());
    await vi.waitFor(() =>
      expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, picked),
    );
    expect(onSendAnnotation).not.toHaveBeenCalled();

    mocks.readEnvironmentScope.mockReturnValue(true);
    mocks.pickElement.mockResolvedValue({ annotation: picked, submission: "send" });
    await screen.rerender(view(onSendAnnotation));
    await userEvent.click(page.getByRole("button", { name: "Annotate preview" }));
    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(picked, null));
    expect(mocks.setAnnotationSendEnabled).toHaveBeenLastCalledWith(TEST_RUNTIME_TAB_ID, true);
  });

  it("still sends annotation text when the picked element's crop is malformed", async () => {
    setup();
    const picked = annotation("annotation-2", {
      dataUrl: "data:image/png;base64,%%%",
      width: 10,
      height: 10,
      cropRect: { x: 0, y: 0, width: 10, height: 10 },
    });
    const onSendAnnotation = vi.fn();
    mocks.pickElement.mockResolvedValue({ annotation: picked, submission: "send" });
    await using _screen = await render(view(onSendAnnotation));
    await userEvent.click(page.getByRole("button", { name: "Annotate preview" }));

    const sent = { ...picked, screenshot: null };
    await vi.waitFor(() => expect(onSendAnnotation).toHaveBeenCalledWith(sent, null));
    expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(TEST_THREAD_REF, sent);
    expect(mocks.addImage).not.toHaveBeenCalled();
  });

  it("lets the pointer reach a local server card above an idle server-rendered tab", async () => {
    setup();
    mocks.idleServerTab = true;
    mocks.servers = [
      {
        host: "localhost",
        port: 8081,
        url: "http://localhost:8081/",
        requestedUrl: "http://localhost:8081/",
        processName: "python3",
        pid: 4242,
        terminal: null,
        source: "scanner",
      },
    ];
    await using _screen = await render(<ToastProvider timeout={0}>{view()}</ToastProvider>);
    const card = page.getByRole("button", { name: /localhost:8081/ });
    await expect.element(card).toBeVisible();

    const rect = card.element().getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    expect(card.element().contains(hit)).toBe(true);
  });

  it("sizes the first device viewport of a streamed tab to its panel", async () => {
    setup();
    mocks.streamedServerTab = true;
    await using _screen = await render(<ToastProvider timeout={0}>{view()}</ToastProvider>);
    const surface = page.getByTestId("server-browser-surface");
    await expect.element(surface).toBeInTheDocument();
    const rect = surface.element().getBoundingClientRect();

    await userEvent.click(page.getByRole("button", { name: "Preview menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Show device toolbar" }));

    expect(commitBrowserViewportChange).toHaveBeenCalledWith(expect.anything(), {
      _tag: "freeform",
      ...resolveResponsiveBrowserViewportSize(rect, 1),
    });
  });

  it("focuses and selects the address from forwarded desktop actions only while visible", async () => {
    setup();
    using stack = new DisposableStack();
    const previousBridge = window.desktopBridge;
    stack.defer(() => {
      if (previousBridge) window.desktopBridge = previousBridge;
      else delete window.desktopBridge;
    });
    const listeners = new Set<(action: string) => void>();
    window.desktopBridge = {
      getWindowZoomFactor: () => 1,
      onMenuAction: (listener: (action: string) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as NonNullable<typeof window.desktopBridge>;
    await using screen = await render(view());
    const address = page.getByRole("textbox");
    const input = address.element() as HTMLInputElement;
    const forward = () =>
      act(() => {
        listeners.forEach((listener) => listener("preview.focusUrl"));
      });

    await forward();
    await expect.element(address).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    await act(() => input.blur());
    await forward();
    await expect.element(address).toHaveFocus();

    await act(() => input.blur());
    await screen.rerender(
      <PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible={false} />,
    );
    await forward();
    await expect.element(address).not.toHaveFocus();
    expect(listeners.size).toBe(0);
  });

  it("focuses the address bar each time the focus-url shortcut fires", async () => {
    setup();
    await using _screen = await render(view());
    const address = page.getByRole("textbox");

    act(() => dispatchPreviewAction("focus-url"));
    await expect.element(address).toHaveFocus();

    (address.element() as HTMLInputElement).blur();
    await expect.element(address).not.toHaveFocus();
    act(() => dispatchPreviewAction("focus-url"));
    await expect.element(address).toHaveFocus();
  });

  it("does not reopen find when the user returns to a tab they left with find open", async () => {
    setup();
    const tabView = (tabId: string) => (
      <PreviewView threadRef={TEST_THREAD_REF} tabId={tabId} visible />
    );
    await using screen = await render(tabView("tab-1"));
    const findBar = page.getByRole("search", { name: "Find in page" });

    act(() => dispatchPreviewAction("find"));
    await expect.element(findBar).toBeInTheDocument();

    await screen.rerender(tabView("tab-2"));
    await expect.element(findBar).not.toBeInTheDocument();
    await screen.rerender(tabView("tab-1"));
    await expect.element(findBar).not.toBeInTheDocument();
=======
      .element(page.getByText("Open the chat this capture came from and try again."))
      .toBeVisible();
    expect(mocks.readArtifact).toHaveBeenCalledOnce();
>>>>>>> 48308f146c
  });
});
