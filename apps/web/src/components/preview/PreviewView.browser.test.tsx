import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
} from "@t3tools/contracts/browserProfile";
import {
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
} from "@t3tools/contracts/preview";
import { CANVAS_SNAPSHOT_SCRIPT } from "@t3tools/shared/previewCanvas";
import { type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { render } from "../../../test/render";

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
vi.mock(import("~/connection/catalog"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([[EnvironmentId.make("environment-1"), { target: { label: "WSL" } }]]),
  });
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogValueAtom as never,
    },
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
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

import { useComposerDraftStore } from "~/composerDraftStore";
import { browserSurfaceElementId } from "~/browser/browserSurfaceStore";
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
  useComposerDraftStore.setState({
    addPreviewAnnotation: mocks.addPreviewAnnotation,
    addImage: mocks.addImage,
  });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useBrowserPointerStore.setState({ byTabId: {} });
}

function mountGuest(
  html = '<html><body style="margin:0"><button id="buy" style="width:100vw;height:100vh">Buy now</button></body></html>',
) {
  const bitmap = document.createElement("canvas");
  bitmap.width = 480;
  bitmap.height = 320;
  const guest = document.createElement("webview");
  Object.assign(guest, {
    executeJavaScript: async () =>
      JSON.stringify({
        url: "http://example.com/",
        width: 480,
        height: 320,
        html,
      }),
    capturePage: async () => ({ isEmpty: () => false, toDataURL: () => bitmap.toDataURL() }),
  });
  const host = document.createElement("div");
  host.id = browserSurfaceElementId(TEST_RUNTIME_TAB_ID);
  host.append(guest);
  document.body.append(host);
  return host;
}

describe("PreviewView", () => {
  it("keeps page structure and styles but excludes scripts and private form data", () => {
    const doc = document.implementation.createHTMLDocument();
    doc.head.innerHTML = "<style>button {color: red;}</style>";
    doc.body.innerHTML =
      '<button onclick="alert(1)" data-theme="dark" data-astro-cid-abc="" data-v-123="" data-token="secret">Buy</button><input value="secret"><input type="hidden" value="private"><textarea>personal</textarea><div contenteditable="true">personal</div><div contenteditable="false">Card title</div><script>tracking()</script>';
    const snapshot = new Function("document", "return " + CANVAS_SNAPSHOT_SCRIPT);
    const result = JSON.parse(snapshot(doc));
    expect(result.html).toContain("Card title");
    expect(result.html).toContain('data-theme="dark"');
    expect(result.html).toContain('data-astro-cid-abc=""');
    expect(result.html).toContain('data-v-123=""');
    expect(result.html).toContain('data-t3-scheme="');
    expect(result.html).toContain("button { color: red; }");
    expect(result.html).not.toMatch(/secret|private|personal|onclick|tracking/);
    expect(doc.querySelector("input")?.value).toBe("secret");
    doc.body.append(doc.createElement("embed"));
    expect(snapshot(doc)).toBeNull();
  });

  it("applies the snapshot limit after escaping the payload", () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.textContent = '"'.repeat(1_600_000);
    const snapshot = new Function("document", "return " + CANVAS_SNAPSHOT_SCRIPT);
    expect(snapshot(doc)).toBeNull();
  });

  it("keeps the same canvas when preview reloads or the panel is hidden", async () => {
    setup();
    const host = mountGuest();
    try {
      const panel = (visible: boolean) => (
        <div className="flex h-96 flex-col">
          <PreviewView threadRef={TEST_THREAD_REF} tabId="tab-1" visible={visible} />
        </div>
      );
      await using screen = await render(panel(true));
      await userEvent.click(screen.getByRole("button", { name: "Open in Canvas" }));
      await expect.element(screen.getByRole("region", { name: "Preview canvas" })).toBeVisible();
      await vi.waitFor(() =>
        expect(document.querySelector("[data-board-node] iframe")).toBeTruthy(),
      );
      const frame = document.querySelector("[data-board-node] iframe");
      await screen.rerender(panel(false));
      mocks.loading = true;
      await screen.rerender(panel(true));
      expect(document.querySelector("[data-board-node] iframe")).toBe(frame);
      await userEvent.click(screen.getByRole("button", { name: "Back to preview" }));
      expect(document.querySelector("[data-board-node]")).toBeNull();
    } finally {
      host.remove();
    }
  });

  it("keeps repeated logos within the snapshot pixel budget", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    try {
      const doc = frame.contentDocument!;
      const src = URL.createObjectURL(
        new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"/>'], {
          type: "image/svg+xml",
        }),
      );
      try {
        for (let index = 0; index < 100; index++) {
          const logo = doc.createElement("img");
          logo.src = src;
          doc.body.append(logo);
        }
        await Promise.all([...doc.images].map((image) => image.decode()));
        const snapshot = new Function("document", "return " + CANVAS_SNAPSHOT_SCRIPT);
        const result = JSON.parse(snapshot(doc));
        expect(result.html.match(/src="data:image\/png/g)).toHaveLength(100);
      } finally {
        URL.revokeObjectURL(src);
      }
    } finally {
      frame.remove();
    }
  });

  it("does not offer viewport resizing on a flat screenshot", async () => {
    setup();
    const host = mountGuest();
    try {
      Object.assign(host.querySelector("webview")!, { executeJavaScript: async () => null });
      await using screen = await render(<div className="flex h-96 flex-col">{view()}</div>);
      await userEvent.click(screen.getByRole("button", { name: "Open in Canvas" }));
      await expect.element(screen.getByRole("region", { name: "Preview canvas" })).toBeVisible();
      await vi.waitFor(() =>
        expect(document.querySelector("[data-board-node] iframe")).toBeTruthy(),
      );
      const node = document.querySelector<HTMLElement>("[data-board-node]")!;
      await userEvent.click(node);
      expect(document.querySelector("[data-canvas-resize]")).toBeNull();
      expect(node.querySelector("[data-canvas-page-view]")).toBeNull();
    } finally {
      host.remove();
    }
  });

  it("opens a thread board from a blank tab without capturing a page", async () => {
    setup();
    mocks.idleDesktopTab = true;
    mocks.idleDesktopOverlay = true;
    await using screen = await render(<div className="flex h-96 flex-col">{view()}</div>);
    await userEvent.click(screen.getByRole("button", { name: "Open in Canvas" }));
    await expect.element(screen.getByText("Nothing to see yet")).toBeVisible();
    expect(mocks.captureScreenshot).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Back to preview" }));
    await expect
      .element(screen.getByRole("region", { name: "Preview canvas" }))
      .not.toBeInTheDocument();
  });

  it("edits a frame label in place without opening the page or triggering canvas shortcuts", async () => {
    setup();
    const host = mountGuest();
    try {
      await using screen = await render(<div className="flex h-96 flex-col">{view()}</div>);
      await userEvent.click(screen.getByRole("button", { name: "Open in Canvas" }));
      const label = () =>
        document.querySelector<HTMLElement>("[data-board-node] [data-canvas-text]")!;
      await vi.waitFor(() => expect(label()).toBeTruthy());
      const original = label().textContent;
      await userEvent.dblClick(label());
      const field = screen.getByRole("textbox", { name: "Rename" });
      await expect.element(field).toHaveFocus();
      expect(label().contains(document.activeElement)).toBe(true);
      await userEvent.keyboard("Concept v2{Enter}");
      expect(label().textContent).toBe("Concept v2");
      expect(localStorage.getItem("t3code:preview-canvas:v1") ?? "").not.toContain("Concept v2");
      await userEvent.dblClick(label());
      await userEvent.keyboard("Discard{Escape}");
      expect(label().textContent).toBe("Concept v2");
      await userEvent.dblClick(label());
      await userEvent.keyboard("{Backspace}{Enter}");
      expect(label().textContent).toBe(original);
    } finally {
      host.remove();
    }
  });

  it("receives section measurements from the window hosting a popped-out thread", async () => {
    setup();
    const windowFrame = document.createElement("iframe");
    windowFrame.width = "800";
    windowFrame.height = "600";
    document.body.append(windowFrame);
    try {
      const owner = windowFrame.contentWindow!;
      const doc = owner.document;
      const container = doc.createElement("div");
      doc.body.append(
        mountGuest(
          '<html><body style="margin:0"><section style="height:320px">Start</section><section style="height:320px">Details</section></body></html>',
        ),
        container,
      );
      const style = doc.createElement("style");
      style.textContent = '[aria-label="Canvas"] {width:760px;height:450px}';
      doc.head.append(style);
      await using _screen = await render(
        <OwnerWindowContext value={owner}>{view()}</OwnerWindowContext>,
        { container },
      );
      doc.querySelector<HTMLButtonElement>('[aria-label="Open in Canvas"]')!.click();
      await vi.waitFor(() => expect(doc.querySelector('[data-canvas-section="1"]')).toBeTruthy());
    } finally {
      windowFrame.remove();
    }
  });

  it("resumes the live tab, then comments on the visible section at its page offset", async () => {
    setup();
    const host = mountGuest();
    try {
      await using screen = await render(<div className="flex h-96 flex-col">{view()}</div>);
      const open = screen.getByRole("button", { name: "Open in Canvas" });
      await userEvent.click(open);
      const node = () => document.querySelector<HTMLElement>("[data-board-node]")!;
      await vi.waitFor(() => expect(node()?.querySelector("iframe")).toBeTruthy());
      await userEvent.dblClick(node());
      await expect.element(open).toHaveTextContent("Canvas");
      expect(document.querySelector("[data-board-view]")).toBeNull();
      Object.assign(host.querySelector("webview")!, {
        executeJavaScript: async () =>
          JSON.stringify({
            url: "http://example.com/",
            width: 480,
            height: 320,
            html: '<html data-t3-scroll-y="320"><body style="margin:0"><section style="height:320px">Start</section><section id="details" style="height:320px;display:grid;place-items:center"><h2>Details</h2></section></body></html>',
          }),
      });
      await userEvent.click(open);
      await vi.waitFor(() =>
        expect(node()?.querySelector<HTMLElement>('[data-canvas-section="2"]')?.style.top).toBe(
          "0px",
        ),
      );
      expect(node().querySelector('[data-canvas-section="1"]')).toBeNull();
      await userEvent.hover(node());
      await userEvent.click(page.getByRole("button", { name: "Comment on section 2, Details" }));
      await userEvent.type(
        page.getByRole("textbox", { name: "Comment for the agent" }),
        "Simplify this section",
      );
      await userEvent.click(page.getByRole("button", { name: "Add to message" }));
      const annotation = mocks.addPreviewAnnotation.mock.calls.at(-1)?.[1];
      expect(annotation.regions[0].rect).toMatchObject({ x: 0, y: 320, width: 480, height: 320 });
      expect(annotation.elements[0].element.selector).toContain("#details");
    } finally {
      host.remove();
    }
  });

  it("scrolls a pinned page independently and restores selection with Escape", async () => {
    setup();
    const host = mountGuest(
      '<html><body style="margin:0"><section style="height:320px">Start</section><section style="height:320px">Details</section></body></html>',
    );
    try {
      await using screen = await render(<div className="flex h-96 flex-col">{view()}</div>);
      const open = screen.getByRole("button", { name: "Open in Canvas" });
      await userEvent.click(open);
      await userEvent.click(
        page.getByRole("button", { name: "Pin snapshot and return to preview" }),
      );
      await userEvent.click(open);
      await vi.waitFor(() =>
        expect(document.querySelectorAll('[data-canvas-section="1"]')).toHaveLength(2),
      );
      const [pinned, current] = document.querySelectorAll<HTMLElement>("[data-board-node]");
      const frame = pinned!.querySelector("iframe")!;
      await userEvent.dblClick(pinned!);
      await vi.waitFor(() => expect(getComputedStyle(frame).pointerEvents).toBe("auto"));
      await userEvent.click(frame);
      await userEvent.wheel(frame, { delta: { y: 500 } });
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(getComputedStyle(frame).pointerEvents).toBe("none"));
      await vi.waitFor(() =>
        expect(pinned!.querySelector('[data-canvas-section="2"]')).toBeTruthy(),
      );
      expect(current!.querySelector('[data-canvas-section="2"]')).toBeNull();
    } finally {
      host.remove();
    }
  });

  it("keeps the other design still when moving or resizing an HTML preview", async () => {
    setup();
    const host = mountGuest();
    try {
      await using screen = await render(<div className="flex h-96 flex-col">{view()}</div>);
      const open = screen.getByRole("button", { name: "Open in Canvas" });
      await userEvent.click(open);
      await userEvent.click(
        page.getByRole("button", { name: "Pin snapshot and return to preview" }),
      );
      await userEvent.click(open);
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-board-node] iframe")).toHaveLength(2),
      );
      const [first, second] = Array.from(
        document.querySelectorAll<HTMLElement>("[data-board-node]"),
      );
      const before = first!.getBoundingClientRect();
      const neighbor = second!.getBoundingClientRect().toJSON();
      const width = first!.querySelector("iframe")!.offsetWidth;
      const drag = async (target: Element, dx: number, dy: number) => {
        const bounds = target.getBoundingClientRect();
        const start = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
        await userEvent.pointer([
          { coords: start, keys: "[MouseLeft>]" },
          { coords: { x: start.x + dx, y: start.y + dy } },
        ]);
        expect(second!.getBoundingClientRect().toJSON()).toEqual(neighbor);
        await userEvent.pointer("[/MouseLeft]");
        expect(second!.getBoundingClientRect().toJSON()).toEqual(neighbor);
      };
      await drag(first!, -20, 10);
      const moved = first!.getBoundingClientRect();
      expect(moved.x).toBeCloseTo(before.x - 20, 0);
      expect(moved.y).toBeCloseTo(before.y + 10, 0);
      const handle = document.querySelector<HTMLElement>("[data-canvas-resize]")!;
      const doc = first!.querySelector("iframe")!.contentWindow;
      await drag(handle, 24, 0);
      const larger = first!.getBoundingClientRect();
      expect(larger.width).toBeCloseTo(before.width + 24, 0);
      expect(larger.height).toBeCloseTo(before.height, 0);
      expect(larger.x).toBeCloseTo(moved.x, 0);
      const resizedWidth = first!.querySelector("iframe")!.offsetWidth;
      expect(resizedWidth).toBeGreaterThan(width);
      expect(first!.querySelector('[data-canvas-page-view="custom"]')).toBeTruthy();
      expect(first!.querySelector("iframe")!.contentWindow).toBe(doc);
      await userEvent.keyboard("c");
      const start = { x: larger.x + 16, y: larger.y + 14 };
      const finish = { x: start.x + 70, y: start.y + 45 };
      await userEvent.pointer([{ coords: start, keys: "[MouseLeft>]" }, { coords: finish }]);
      const shade = document.querySelector("[data-canvas-marquee]")!.getBoundingClientRect();
      await userEvent.pointer("[/MouseLeft]");
      const marked = first!.querySelector("[data-canvas-comment-area]")!.getBoundingClientRect();
      expect(marked.x).toBeCloseTo(shade.x, 0);
      expect(marked.y).toBeCloseTo(shade.y, 0);
      expect(marked.width).toBeCloseTo(shade.width, 0);
      expect(marked.height).toBeCloseTo(shade.height, 0);
      await userEvent.type(
        page.getByRole("textbox", { name: "Comment for the agent" }),
        "Rework this area",
      );
      await userEvent.click(page.getByRole("button", { name: "Add to message" }));
      const annotation = mocks.addPreviewAnnotation.mock.calls.at(-1)?.[1];
      expect(annotation.regions[0].rect.width).toBeCloseTo(
        Math.round((marked.width * resizedWidth) / larger.width),
        0,
      );
      expect(annotation.elements[0].element.selector).toBe("#buy");
      expect(second!.getBoundingClientRect().toJSON()).toEqual(neighbor);
      await userEvent.click(page.getByRole("button", { name: "Reset layout" }));
      expect(first!.getBoundingClientRect().toJSON()).toEqual(before.toJSON());
      expect(second!.getBoundingClientRect().toJSON()).toEqual(neighbor);
    } finally {
      host.remove();
    }
  });

  it("compares pinned variants in one tab and attaches the selected DOM element", async () => {
    setup();
    const host = mountGuest();
    try {
      const panel = () => <div className="flex h-96 flex-col">{view()}</div>;
      await using screen = await render(panel());
      const open = page.getByRole("button", { name: "Open in Canvas" });
      await userEvent.click(open);
      await userEvent.click(
        page.getByRole("button", { name: "Pin snapshot and return to preview" }),
      );
      await userEvent.click(open);
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-board-node] iframe")).toHaveLength(2),
      );
      await userEvent.click(page.getByLabelText("Comment (C)"));
      await userEvent.click(document.querySelector<HTMLElement>("[data-board-node]")!);
      await userEvent.type(
        page.getByRole("textbox", { name: "Comment for the agent" }),
        "Align this",
      );
      await userEvent.keyboard("{Escape}");
      const draft = page.getByRole("button", { name: "Align this" });
      await expect.element(draft).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Back to preview" }));
      await userEvent.click(open);
      await userEvent.click(draft);
      await expect
        .element(page.getByRole("textbox", { name: "Comment for the agent" }))
        .toHaveValue("Align this");
      await userEvent.click(page.getByRole("button", { name: "Add to message" }));
      await vi.waitFor(() => expect(mocks.addPreviewAnnotation).toHaveBeenCalledOnce());
      expect(mocks.addPreviewAnnotation).toHaveBeenCalledWith(
        TEST_THREAD_REF,
        expect.objectContaining({
          comment: "Align this",
          pageUrl: "http://example.com/",
          elements: [
            expect.objectContaining({
              element: expect.objectContaining({ selector: "#buy", tagName: "button" }),
            }),
          ],
        }),
      );
      const [first, second] = document.querySelectorAll<HTMLElement>("[data-board-node]");
      const editor = page.getByRole("textbox", { name: "Comment for the agent" });
      const from = { x: 18, y: 16 };
      const to = { x: 86, y: 62 };
      await userEvent.pointer([
        { target: first!, coords: to, keys: "[MouseLeft>]" },
        { target: first!, coords: from, keys: "[/MouseLeft]" },
      ]);
      await expect.element(editor).toBeVisible();
      const area = first!.querySelector("[data-canvas-comment-area]")!.getBoundingClientRect();
      expect(area.width).toBeCloseTo(to.x - from.x, 0);
      expect(area.height).toBeCloseTo(to.y - from.y, 0);
      await userEvent.type(editor, "Match these");
      await userEvent.keyboard("{Shift>}");
      const firstBox = first!.getBoundingClientRect();
      expect(
        first!.contains(document.elementFromPoint(firstBox.left + 10, firstBox.top + 10)),
      ).toBe(true);
      await userEvent.pointer({ target: first!, coords: { x: 10, y: 10 }, keys: "[MouseLeft]" });
      await userEvent.keyboard("{/Shift}");
      expect(document.querySelector("[data-canvas-comment-box] textarea")).toHaveValue(
        "Match these",
      );
      expect(first!.querySelectorAll("[data-canvas-comment-spot]")).toHaveLength(1);
      expect(document.querySelector("[data-canvas-comment-box]")!.textContent).not.toContain(
        "<button>",
      );
      await userEvent.click(page.getByRole("button", { name: "Add to message" }));
      expect(mocks.addPreviewAnnotation).toHaveBeenLastCalledWith(
        TEST_THREAD_REF,
        expect.objectContaining({
          comment: "Match these",
          pageTitle: expect.stringContaining("2 places"),
          regions: [
            expect.objectContaining({
              rect: expect.objectContaining({ width: expect.any(Number) }),
            }),
          ],
          elements: [
            expect.objectContaining({ element: expect.objectContaining({ selector: "#buy" }) }),
          ],
        }),
      );
      await userEvent.pointer([
        { target: first!, coords: from, keys: "[MouseLeft>]" },
        { target: second!, coords: to, keys: "[/MouseLeft]" },
      ]);
      await expect.element(editor).toBeVisible();
      expect(document.querySelectorAll("[data-canvas-comment-frame]")).toHaveLength(2);
      await userEvent.type(editor, "Compare both");
      await userEvent.click(page.getByRole("button", { name: "Add to message" }));
      expect(mocks.addPreviewAnnotation).toHaveBeenLastCalledWith(
        TEST_THREAD_REF,
        expect.objectContaining({
          comment: "Compare both",
          pageTitle: expect.stringContaining("2 canvas items together"),
        }),
      );
      expect(mocks.addImage).not.toHaveBeenCalled();
      expect(mocks.captureScreenshot).not.toHaveBeenCalled();
      mocks.serverEpoch = "reconnected";
      await screen.rerender(panel());
      await expect
        .element(page.getByRole("region", { name: "Preview canvas" }))
        .not.toBeInTheDocument();
      host.id = browserSurfaceElementId(
        previewRuntimeTabId(TEST_THREAD_REF, mocks.serverEpoch, "tab-1"),
      );
      await userEvent.click(open);
      await expect.element(page.getByRole("region", { name: "Preview canvas" })).toBeVisible();
      await expect.element(draft).not.toBeInTheDocument();
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-board-node] iframe")).toHaveLength(1),
      );
    } finally {
      host.remove();
    }
  });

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
    const attachmentLimitFor = vi.fn(() => ({ maxBytes: 1024, indirectRoute: null }));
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

  it("disables Float preview over chat on an idle server tab until a page loads", async () => {
    setup();
    mocks.idleServerTab = true;
    await using screen = await render(view());
    await expect
      .element(page.getByRole("button", { name: "Float preview over chat" }))
      .toBeDisabled();

    mocks.idleServerTab = false;
    mocks.streamedServerTab = true;
    await screen.rerender(view());
    await expect
      .element(page.getByRole("button", { name: "Float preview over chat" }))
      .toBeEnabled();
  });
});
