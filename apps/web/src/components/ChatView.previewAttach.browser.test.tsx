import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// A 1x1 PNG: screenshots go through image intake, which decodes them.
const PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

const desktop = vi.hoisted(() => {
  // Any bridge call the panel makes that this test does not care about resolves to a stub.
  const stub = (): unknown =>
    new Proxy(() => stub(), { get: (_target, key) => (key === "then" ? undefined : stub()) });
  const preview = {
    captureScreenshot: vi.fn(),
    readArtifact: vi.fn<(id: string, maxBytes: number) => Promise<Uint8Array>>(),
    revealArtifact: vi.fn(async () => undefined),
    recording: stub(),
  };
  const bridge = new Proxy(preview, {
    get: (target, key) => (key in target ? target[key as keyof typeof target] : stub()),
  });
  return {
    bridge,
    preview,
    recordingRuntimeTabId: null as string | null,
    stopBrowserRecording: vi.fn(),
    // While set, image compression waits on it, as a large screenshot would.
    compression: null as { started: boolean; gate: Promise<void> } | null,
  };
});

// The socket is the only fake layer of the app; the desktop preview host is stubbed above.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));
// Only the Electron preview host is stubbed; the rest of the app runs as on the web.
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: desktop.bridge as never,
}));
// The desktop host owns tab state; every thread here shows one loaded desktop tab.
vi.mock(import("~/previewStateStore"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    isPreviewSupportedInRuntime: () => true,
    useThreadPreviewState: ((ref: { threadId: string }) => ({
      ...actual.useThreadPreviewState(ref as never),
      activeTabId: "tab-1",
      desktopByTabId: {
        "tab-1": {
          hasWebContents: true,
          navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
          canGoBack: false,
          canGoForward: false,
          loading: false,
          zoomFactor: 1,
          pictureInPicture: false,
          colorScheme: "system",
          audioMuted: false,
          audible: false,
          controller: "none",
        },
        "tab-failed": {
          hasWebContents: true,
          navStatus: {
            _tag: "LoadFailed",
            url: "http://127.0.0.1:1/",
            title: "",
            code: -102,
            description: "ERR_CONNECTION_REFUSED",
          },
          canGoBack: false,
          canGoForward: false,
          loading: false,
          zoomFactor: 1,
          pictureInPicture: false,
          colorScheme: "system",
          audioMuted: false,
          audible: false,
          controller: "none",
        },
      },
      sessions: {
        "tab-1": {
          threadId: ref.threadId,
          tabId: "tab-1",
          runtime: "desktop",
          navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-07-13T00:00:00.000Z",
        },
        "tab-failed": {
          threadId: ref.threadId,
          tabId: "tab-failed",
          runtime: "desktop",
          navStatus: {
            _tag: "LoadFailed",
            url: "http://127.0.0.1:1/",
            title: "",
            code: -102,
            description: "ERR_CONNECTION_REFUSED",
          },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-07-13T00:00:00.000Z",
        },
        "tab-stream": {
          threadId: ref.threadId,
          tabId: "tab-stream",
          runtime: "server",
          navStatus: { _tag: "Success", url: "http://example.com/stream", title: "Streamed" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-07-13T00:00:00.000Z",
        },
      },
    })) as never,
  };
});
vi.mock(import("~/components/preview/usePreviewSession"), async (original) => ({
  ...(await original()),
  usePreviewSession: () => {},
}));
vi.mock(import("~/browser/ServerBrowserSurface"), async (original) => ({
  ...(await original()),
  ServerBrowserSurface: ((props: { readonly tabId: string }) => (
    <div data-server-browser-surface={props.tabId}>
      <textarea aria-label="Browser page" className="sr-only top-0 left-0 text-base" />
    </div>
  )) as never,
}));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (
      ...args: Parameters<typeof actual.prepareImageForAttachment>
    ) => {
      const held = desktop.compression;
      if (held) {
        held.started = true;
        await held.gate;
      }
      return actual.prepareImageForAttachment(...args);
    },
  };
});
vi.mock(import("~/browser/browserRecording"), async (original) => ({
  ...(await original()),
  findActiveBrowserRecordingRuntimeTabId: () => desktop.recordingRuntimeTabId,
  stopBrowserRecording: desktop.stopBrowserRecording,
}));

// The vi.mock factories read this shared state, so each test starts from a clean copy.
function setup(recordingRuntimeTabId: string | null = null) {
  desktop.preview.captureScreenshot.mockReset();
  desktop.preview.readArtifact.mockReset();
  desktop.preview.revealArtifact.mockClear();
  desktop.stopBrowserRecording.mockReset();
  desktop.recordingRuntimeTabId = recordingRuntimeTabId;
  desktop.compression = null;
}

async function openThreadWithBrowser(threadIds: ReadonlyArray<string>) {
  // Wide enough for the docked right panel, as on a desktop window.
  await page.viewport(1600, 1000);
  await using stack = new AsyncDisposableStack();
  const threads = threadIds.map((id) => threadWithHistory(id, 1));
  stack.use(installFakeEnvironment(threads, { acceptCommands: true }));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(page.getByText(`Answer 0 for ${threadIds[0]}.`)).toBeVisible();
  useRightPanelStore
    .getState()
    .openBrowser(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "tab-1");
  // Unmounts the app, then the fake environment, as the tests' own bindings did.
  return { app: stack.move(), router, threads };
}

it("returns keyboard focus to the browser when cycling its only panel tab", async () => {
  setup();
  const { app, router } = await openThreadWithBrowser(["thread-single-browser"]);
  await using _app = app;
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await expect.element(page.getByRole("button", { name: "Capture screenshot" })).toBeVisible();
  const slot = document.querySelector<HTMLElement>("[data-browser-surface-slot]")!;
  const viewport = document.createElement("div");
  viewport.dataset.previewViewport = slot.dataset.browserSurfaceSlot;
  const webview = document.createElement("webview");
  webview.tabIndex = 0;
  webview.textContent = "Browser guest";
  viewport.append(webview);
  document.body.append(viewport);
  using _viewport = { [Symbol.dispose]: () => viewport.remove() };
  const panel = document.querySelector<HTMLElement>("[data-preview-panel-mode]")!;
  const before = useRightPanelStore.getState();

  for (const shiftKey of [false, true]) {
    await act(() => {
      // Electron releases guest focus to the host before forwarding the command.
      panel.focus();
      panel.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          ctrlKey: true,
          shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(webview));
    expect(useRightPanelStore.getState()).toBe(before);
  }
});

it("focuses the streamed browser surface when cycling to a server browser tab", async () => {
  setup();
  const { app, router, threads } = await openThreadWithBrowser(["thread-streamed-browser"]);
  await using _app = app;
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
  useRightPanelStore.getState().openBrowser(threadRef, "tab-stream");
  useRightPanelStore.getState().openBrowser(threadRef, "tab-1");
  await expect.element(page.getByRole("button", { name: "Capture screenshot" })).toBeVisible();

  const panel = document.querySelector<HTMLElement>("[data-preview-panel-mode]")!;
  await act(() => {
    panel.focus();
    panel.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  await vi.waitFor(() => {
    const streamInput = document.querySelector<HTMLTextAreaElement>(
      '[data-server-browser-surface="tab-stream"] textarea',
    );
    expect(streamInput).not.toBeNull();
    expect(document.activeElement).toBe(streamInput);
  });
});

it("keeps focus on the panel instead of focusing a hidden webview on a LoadFailed desktop tab", async () => {
  setup();
  const { app, router, threads } = await openThreadWithBrowser(["thread-failed-browser"]);
  await using _app = app;
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id);
  useRightPanelStore.getState().openBrowser(threadRef, "tab-failed");
  useRightPanelStore.getState().openBrowser(threadRef, "tab-1");
  await expect.element(page.getByRole("button", { name: "Capture screenshot" })).toBeVisible();

  const slot = document.querySelector<HTMLElement>("[data-browser-surface-slot]")!;
  const failedViewport = document.createElement("div");
  failedViewport.dataset.previewViewport = slot.dataset.browserSurfaceSlot!.replace(
    "tab-1",
    "tab-failed",
  );
  const failedWebview = document.createElement("webview");
  failedWebview.tabIndex = 0;
  failedWebview.textContent = "Hidden failed guest";
  failedViewport.append(failedWebview);
  document.body.append(failedViewport);
  using _viewport = { [Symbol.dispose]: () => failedViewport.remove() };

  const panel = document.querySelector<HTMLElement>("[data-preview-panel-mode]")!;
  await act(() => {
    panel.focus();
    panel.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
  await vi.waitFor(() => {
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(panel);
  });
  expect(document.activeElement).not.toBe(failedWebview);
});

const draftOf = (threadId: string) =>
  useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, threadId as never));

const saved = (kind: "screenshot" | "recording") =>
  kind === "screenshot"
    ? {
        id: "shot",
        path: "/artifacts/shot.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES.length,
      }
    : { id: "clip", path: "/artifacts/clip.webm", mimeType: "video/webm", sizeBytes: 3 };

async function saveCapture(kind: "screenshot" | "recording") {
  const artifact = saved(kind);
  if (kind === "recording") {
    desktop.stopBrowserRecording.mockResolvedValue(artifact);
    desktop.preview.readArtifact.mockResolvedValue(new Uint8Array([1, 2, 3]));
    await userEvent.click(page.getByRole("button", { name: "Stop recording" }));
  } else {
    desktop.preview.captureScreenshot.mockResolvedValue(artifact);
    desktop.preview.readArtifact.mockResolvedValue(PNG_BYTES);
    await userEvent.click(page.getByRole("button", { name: "Capture screenshot" }));
  }
  await expect
    .element(page.getByText(kind === "screenshot" ? "Screenshot saved" : "Recording saved"))
    .toBeVisible();
  return artifact;
}

it.each(["screenshot", "recording"] as const)(
  "Attach to chat stages a saved %s in the open thread's composer",
  async (kind) => {
    setup(kind === "recording" ? "recording" : null);
    const { app, threads } = await openThreadWithBrowser([`thread-attach-${kind}`]);
    await using _app = app;
    const artifact = await saveCapture(kind);

    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));

    await vi.waitFor(() => {
      const draft = draftOf(threads[0]!.id);
      const staged = kind === "screenshot" ? draft?.images : draft?.files;
      expect(staged?.map((attachment) => attachment.name)).toEqual([
        artifact.path.slice(artifact.path.lastIndexOf("/") + 1),
      ]);
    });
    expect(desktop.preview.readArtifact).toHaveBeenLastCalledWith(artifact.id, expect.any(Number));
    await expect.element(page.getByText("Unable to add to chat")).not.toBeInTheDocument();
  },
);
