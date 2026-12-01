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
import { useLayoutStore } from "~/layout/layoutStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { readThreadShell } from "~/state/entities";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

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
      },
    })) as never,
  };
});
vi.mock(import("~/components/preview/usePreviewSession"), async (original) => ({
  ...(await original()),
  usePreviewSession: () => {},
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
  // Layer 6's surface tabs read the shell list and the layout, which outlive a case: reconnect
  // with this case's threads and start from an empty layout.
  appAtomRegistry.reset();
  useLayoutStore.getState().reset();
  stack.defer(() => {
    useLayoutStore.getState().reset();
    appAtomRegistry.reset();
  });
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
  // The browser tab counts its thread gone until the reconnected shell list has it.
  await vi.waitFor(() =>
    expect(readThreadShell(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id))).not.toBeNull(),
  );
  useRightPanelStore
    .getState()
    .openBrowser(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "tab-1");
  // Without app CSS the redesign's inline details card sizes from a canvas that grows with it,
  // so nothing after it in the page settles; these cases do not use the card.
  for (const thread of threads) {
    useRightPanelStore
      .getState()
      .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, thread.id), "inline", false);
  }
  // Unmounts the app, then the fake environment, as the tests' own bindings did.
  return { app: stack.move(), router, threads };
}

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
  } else {
    desktop.preview.captureScreenshot.mockResolvedValue(artifact);
    desktop.preview.readArtifact.mockResolvedValue(PNG_BYTES);
  }
  const capture = page.getByRole("button", {
    name: kind === "recording" ? "Stop recording" : "Capture screenshot",
  });
  await expect.element(capture).toBeEnabled();
  // Without app CSS layer 6's page keeps growing, so a pointer press and release on the
  // toolbar button can land on different elements; the button is clicked directly.
  (capture.element() as HTMLElement).click();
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

it("Attach to chat leaves another thread's composer alone when the chat changes mid-read", async () => {
  setup();
  const { router, app, threads } = await openThreadWithBrowser([
    "thread-capture-origin",
    "thread-capture-elsewhere",
  ]);
  await using _app = app;
  await saveCapture("screenshot");
  let finishRead!: (bytes: Uint8Array) => void;
  desktop.preview.readArtifact.mockImplementationOnce(
    () => new Promise((resolve) => (finishRead = resolve)),
  );

  await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
  await vi.waitFor(() => expect(finishRead).toBeDefined());
  await router.navigate({ href: `/${ENVIRONMENT_ID}/${threads[1]!.id}` });
  await expect.element(page.getByText("Answer 0 for thread-capture-elsewhere.")).toBeVisible();
  finishRead(PNG_BYTES);

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${threads[0]!.id}` });
  await expect
    .element(page.getByText("Open the chat this capture came from and try again."))
    .toBeVisible();
  expect(draftOf(threads[1]!.id)?.images ?? []).toEqual([]);
  expect(draftOf(threads[0]!.id)?.images ?? []).toEqual([]);
});

it("a screenshot whose intake finishes after a chat switch leaves that chat's caret alone", async () => {
  setup();
  const { router, app, threads } = await openThreadWithBrowser([
    "thread-focus-origin",
    "thread-focus-elsewhere",
  ]);
  await using _app = app;
  await saveCapture("screenshot");
  let releaseCompression!: () => void;
  const held = {
    started: false,
    gate: new Promise<void>((resolve) => (releaseCompression = resolve)),
  };
  desktop.compression = held;
  try {
    await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
    await vi.waitFor(() => expect(held.started).toBe(true));

    await router.navigate({ href: `/${ENVIRONMENT_ID}/${threads[1]!.id}` });
    await expect.element(page.getByText("Answer 0 for thread-focus-elsewhere.")).toBeVisible();
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await userEvent.keyboard("hello");
    await expect.element(editor).toHaveTextContent("hello");
    await userEvent.keyboard("{Home}");

    releaseCompression();
    // The image still lands in the chat it was captured in.
    await vi.waitFor(() => expect(draftOf(threads[0]!.id)?.images).toHaveLength(1));
    await userEvent.keyboard("X");
    await expect.element(editor).toHaveTextContent("Xhello");
    expect(draftOf(threads[1]!.id)?.images ?? []).toEqual([]);
  } finally {
    // An early failure must not leave intake waiting on the gate.
    releaseCompression();
    desktop.compression = null;
  }
});

it("a saved recording that restores an interrupted attachment counts as attached", async () => {
  setup("recording");
  const { app, threads } = await openThreadWithBrowser(["thread-reattach"]);
  await using _app = app;
  // An interrupted upload left a marker with this recording's name, type and size.
  useComposerDraftStore.getState().addFiles(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), [
    {
      type: "file",
      id: "marker-clip",
      name: "clip.webm",
      mimeType: "video/webm",
      sizeBytes: 3,
      file: null,
    },
  ]);
  await saveCapture("recording");

  await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
  await vi.waitFor(() => {
    const files = draftOf(threads[0]!.id)?.files ?? [];
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "clip.webm", mimeType: "video/webm" });
    expect(files[0]!.file).not.toBeNull();
    // The store gives the restored slot the new attachment's id and rewrites its references.
    expect(files[0]!.id).not.toBe("marker-clip");
  });
  await expect.element(page.getByText("Unable to add to chat")).not.toBeInTheDocument();

  // The same recording again duplicates the restored file, which the draft drops.
  await userEvent.click(page.getByRole("button", { name: "Attach to chat" }));
  await expect
    .element(page.getByText("The chat isn't ready to accept input right now."))
    .toBeVisible();
  expect(draftOf(threads[0]!.id)?.files).toHaveLength(1);
});
