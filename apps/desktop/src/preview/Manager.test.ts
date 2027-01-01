import { PREVIEW_UNLOAD_BINDING_PREFIX } from "@t3tools/contracts/desktopBrowser";
import * as NodeEvents from "node:events";

import { it as effectIt } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  DesktopPreviewFindResultEvent,
  DesktopPreviewRecordingInputEvent,
  PreviewAnnotationPayload,
  PreviewAnnotationRect,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import * as Cause from "effect/Cause";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as BrowserSession from "./BrowserSession.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";
import * as PreviewManager from "./Manager.ts";
import * as PreviewPasskeys from "./Passkeys.ts";
import { ELEMENT_PICKED_CHANNEL, START_PICK_CHANNEL } from "./GuestProtocol.ts";

describe("previewWindowOpenAction", () => {
  const details = (overrides: {
    readonly url?: string;
    readonly disposition?: Electron.HandlerDetails["disposition"];
  }) => ({
    url: "https://accounts.google.com/o/oauth2/auth",
    disposition: "new-window" as Electron.HandlerDetails["disposition"],
    ...overrides,
  });

  it("opens a real window for scripted popups so the opener survives", () => {
    expect(PreviewManager.previewWindowOpenAction(details({}))).toBe("popup");
    expect(
      PreviewManager.previewWindowOpenAction(details({ url: "http://localhost:5173/auth" })),
    ).toBe("popup");
  });

  it("does not hand a window to schemes that cannot be hardened", () => {
    for (const url of [
      "vscode://vscode-remote/ssh-remote+box/tmp",
      "blob:https://example.com/0b6c6a5e-55d4-4b4c-9d47-8f1b0c1d2e3f",
    ]) {
      expect(PreviewManager.previewWindowOpenAction(details({ url }))).toBe("navigate");
    }
  });

  it("denies local and inline schemes that no page could open in place itself", () => {
    for (const url of [
      "data:text/html,<h1>hi</h1>",
      "DaTa:text/html,<h1>hi</h1>",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "view-source:https://example.com",
      "chrome://gpu",
      "about:srcdoc",
      "devtools://devtools/bundled/inspector.html",
      "filesystem:https://example.com/temporary/page.html",
      "not a url",
    ]) {
      for (const disposition of ["new-window", "foreground-tab", "background-tab"] as const) {
        expect(PreviewManager.previewWindowOpenAction(details({ url, disposition }))).toBe("deny");
      }
    }
  });
});

const {
  browserWindowConstructor,
  clipboardItemConstructor,
  createFromPath,
  fromId,
  getFocusedWebContents,
  mkdir,
  previewSession,
  showItemInFolder,
  showMessageBoxSync,
  webviewSend,
  writeFile,
  writeClipboard,
} = vi.hoisted(() => ({
  /** The Leave/Stay box; 0 is Leave. */
  showMessageBoxSync: vi.fn((_options: Electron.MessageBoxSyncOptions) => 0),
  browserWindowConstructor: vi.fn(),
  clipboardItemConstructor: vi.fn(),
  createFromPath: vi.fn((): { readonly isEmpty: () => boolean; readonly toPNG: () => Buffer } => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from("png"),
  })),
  fromId: vi.fn<(_id?: number) => Electron.WebContents | null>((_id?: number) => null),
  getFocusedWebContents: vi.fn(() => null),
  mkdir: vi.fn((_path: string) => undefined),
  previewSession: { on: vi.fn() },
  showItemInFolder: vi.fn(),
  webviewSend: vi.fn(),
  writeFile: vi.fn((_path: string, _data: Uint8Array) => undefined),
  writeClipboard: vi.fn(async () => undefined),
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn() },
  BrowserWindow: browserWindowConstructor,
  // oxlint-disable-next-line typescript/no-extraneous-class -- This constructor-only mock implements the browser ClipboardItem API.
  ClipboardItem: class {
    constructor(data: Record<string, unknown>) {
      clipboardItemConstructor(data);
    }
  },
  clipboard: {
    write: writeClipboard,
  },
  nativeImage: {
    createFromPath,
  },
  shell: {
    showItemInFolder,
  },
  session: {
    fromPartition: vi.fn(),
  },
  webContents: {
    fromId,
    getFocusedWebContents,
  },
}));

const layerBrowserSession = Layer.succeed(
  BrowserSession.BrowserSession,
  BrowserSession.BrowserSession.of({
    getPartition: () => Effect.succeed("persist:t3code-preview-test"),
    isPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
    getSession: () => Effect.succeed(previewSession as unknown as Electron.Session),
    clearCookies: () => Effect.void,
    cookiesCleared: () => Effect.void,
    clearCache: () => Effect.void,
  }),
);

const environmentLayer = (browserArtifactsDir = "/tmp/t3/dev/browser-artifacts") =>
  Layer.succeed(
    DesktopEnvironment.DesktopEnvironment,
    DesktopEnvironment.DesktopEnvironment.of({
      browserArtifactsDir,
      dirname: "/tmp/t3/desktop",
      path: {
        join: (...parts: ReadonlyArray<string>) => parts.join("/"),
      },
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
  );
const layerEnvironment = environmentLayer();

const layerFileSystem = FileSystem.layerNoop({
  makeDirectory: (path) =>
    Effect.sync(() => {
      mkdir(path);
    }),
  writeFile: (path, data) =>
    Effect.sync(() => {
      writeFile(path, data);
    }),
  open: (path) =>
    Effect.succeed({
      writeAll: (data: Uint8Array) =>
        Effect.sync(() => {
          writeFile(path, data);
        }),
      stat: Effect.succeed({ type: "File", dev: 1n, ino: Option.some(1n) }),
    } as unknown as FileSystem.File),
});

// A real artifact directory, when given, swaps the stubbed file system for a real one.
const managerLayer = (
  platform: NodeJS.Platform = "darwin",
  artifacts?: { readonly directory: string; readonly fileSystem: FileSystem.FileSystem },
) =>
  PreviewManager.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
        register: () => Effect.void,
        recordMetrics: () => Effect.void,
        shutdown: Effect.void,
        mainRendererGone: Stream.empty,
      }),
    ),
    Layer.provideMerge(DesktopBrowserHost.layer),
    Layer.provideMerge(layerBrowserSession),
    Layer.provideMerge(
      Layer.mock(ElectronDialog.ElectronDialog)({
        showMessageBoxSync: (options) => Effect.sync(() => showMessageBoxSync(options)),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(PreviewPasskeys.PreviewPasskeys)({
        bridgeEnabled: false,
        installSessionHandlers: () => {},
        attachGuest: () => () => {},
      }),
    ),
    Layer.provideMerge(
      artifacts === undefined ? layerEnvironment : environmentLayer(artifacts.directory),
    ),
    Layer.provideMerge(
      artifacts === undefined
        ? layerFileSystem
        : Layer.succeed(FileSystem.FileSystem, artifacts.fileSystem),
    ),
    Layer.provideMerge(Path.layer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, platform)),
  );

const withManager = <A>(
  use: (
    manager: PreviewManager.PreviewManager["Service"],
  ) => Effect.Effect<A, PreviewManager.PreviewManagerError, Scope.Scope>,
  platform: NodeJS.Platform = "darwin",
) =>
  Effect.gen(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* use(manager);
  }).pipe(Effect.provide(managerLayer(platform)), Effect.scoped);

interface TestCapturedPreviewImage {
  readonly toJPEG: () => Buffer;
  readonly toBitmap?: () => Buffer;
  readonly getSize: () => { readonly width: number; readonly height: number };
}

type TestDisplayMediaHandler = (
  request: { readonly frame: { readonly frameTreeNodeId: number } | null },
  callback: (streams: { video?: unknown }) => void,
) => void;

interface TestHostWebContents {
  readonly id: number;
  readonly mainFrame: {
    readonly frameTreeNodeId: number;
    readonly isDestroyed: () => boolean;
    visibilityState: string;
  };
  readonly send: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => void>>;
  readonly executeJavaScript: ReturnType<typeof vi.fn>;
  readonly isDestroyed: () => boolean;
  readonly session: {
    readonly setDisplayMediaRequestHandler: ReturnType<typeof vi.fn>;
  };
  readonly displayMediaHandler: () => TestDisplayMediaHandler | undefined;
}

type TestPreviewWebContents = Electron.WebContents & {
  readonly setBackgroundThrottling: ReturnType<typeof vi.fn<(enabled: boolean) => void>>;
};

const makeTestHostWebContents = (): TestHostWebContents => {
  let handler: TestDisplayMediaHandler | undefined;
  return {
    id: 7,
    mainFrame: { frameTreeNodeId: 7, isDestroyed: () => false, visibilityState: "visible" },
    executeJavaScript: vi.fn(async () => true),
    isDestroyed: () => false,
    send: vi.fn(),
    session: {
      setDisplayMediaRequestHandler: vi.fn((next: TestDisplayMediaHandler) => {
        handler = next;
      }),
    },
    displayMediaHandler: () => handler,
  };
};

const makeTestPreviewWebContents = (
  capturePage: () => Promise<TestCapturedPreviewImage>,
  id = 42,
  hostWebContents: TestHostWebContents = makeTestHostWebContents(),
) => {
  const setBackgroundThrottling = vi.fn<(enabled: boolean) => void>();
  return {
    id,
    mainFrame: { routingId: id },
    hostWebContents,
    executeJavaScript: vi.fn(async () => ({ width: 1280, height: 720 })),
    isDestroyed: () => false,
    getType: () => "webview",
    getURL: () => "https://example.com",
    getTitle: () => "Example",
    isLoadingMainFrame: () => false,
    getZoomFactor: () => 1,
    setZoomFactor: vi.fn(),
    setAudioMuted: vi.fn(),
    setBackgroundThrottling,
    isCurrentlyAudible: () => false,
    on: vi.fn(),
    off: vi.fn(),
    ipc: { on: vi.fn(), off: vi.fn() },
    send: webviewSend,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: {
      isAttached: () => false,
      attach: vi.fn(),
      sendCommand: vi.fn(async () => undefined),
      on: vi.fn(),
      off: vi.fn(),
    },
    capturePage,
  } as unknown as TestPreviewWebContents;
};

const makeStillImage = (pixels = "fresh-png") => ({
  toPNG: () => Buffer.from(pixels),
  toBitmap: () => Buffer.alloc(0),
  toJPEG: () => Buffer.from(pixels),
  getSize: () => ({ width: 100, height: 80 }),
});

const makeTestStillImageWebContents = (...args: Parameters<typeof makeTestPreviewWebContents>) => {
  const wc = makeTestPreviewWebContents(...args);
  Object.assign(wc, { isDevToolsOpened: () => false });
  holdStillImagePaint(wc, Promise.resolve());
  return wc;
};

const holdStillImagePaint = (
  wc: TestPreviewWebContents,
  paint: Promise<void> | Array<Promise<void>>,
) => {
  vi.mocked(wc.debugger.sendCommand).mockImplementation(async (method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Runtime.evaluate") {
      await (Array.isArray(paint) ? paint.shift() : paint);
      return { result: { value: true } };
    }
    return undefined;
  });
};

const setupStill = (manager: PreviewManager.PreviewManager["Service"], paint = Promise.resolve()) =>
  Effect.gen(function* () {
    const image = makeStillImage();
    const capturePage = vi.fn<() => Promise<typeof image>>().mockResolvedValue(image);
    const wc = makeTestStillImageWebContents(capturePage);
    holdStillImagePaint(wc, paint);
    fromId.mockReturnValue(wc);
    yield* manager.createTab("tab_still");
    yield* manager.registerWebview("tab_still", wc.id);
    yield* manager.setColorScheme("tab_still", "system");
    return { image, capturePage, wc, capture: manager.captureScreenshot("tab_still") };
  });

const setupRecordingRaceTabs = (manager: PreviewManager.PreviewManager["Service"]) =>
  Effect.gen(function* () {
    const capturePage = vi.fn(async () => ({
      toJPEG: () => Buffer.from("unused-recording-frame"),
      getSize: () => ({ width: 1280, height: 720 }),
    }));
    const host = makeTestHostWebContents();
    const destroyedIds = new Set<number>();
    const makeWebContents = (id: number) =>
      Object.assign(makeTestPreviewWebContents(capturePage, id, host), {
        executeJavaScript: vi.fn(async () => ({ width: 1280, height: 720 })),
        isDestroyed: () => destroyedIds.has(id),
      });
    const webContentsById = new Map([
      [41, makeWebContents(41)],
      [42, makeWebContents(42)],
    ]);
    fromId.mockImplementation((id) =>
      id === undefined ? null : (webContentsById.get(id) ?? null),
    );
    yield* manager.createTab("tab_race_a");
    yield* manager.createTab("tab_race_b");
    yield* manager.registerWebview("tab_race_a", 41);
    yield* manager.registerWebview("tab_race_b", 42);
    const grants: Array<{ video?: unknown }> = [];
    return {
      host,
      grants,
      destroy: (id: number) => destroyedIds.add(id),
      takeGrant: (frame: { readonly frameTreeNodeId: number } = host.mainFrame) =>
        host.displayMediaHandler()?.({ frame }, (value) => {
          grants.push(value);
        }),
    };
  });

const TEST_FAVICON = "data:image/png;base64,cG5n";

const makeSourcePng = (width = 1, height = 1): Buffer => {
  const buffer = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buffer);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
};

const makeFaviconWebContents = (options?: {
  readonly changes?: ChangeSignal;
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly id?: number;
  readonly rasterize?: (code: string) => Promise<unknown>;
  readonly url?: string;
}) => {
  const sourcePng = makeSourcePng();
  const listeners = new Map<string, (...args: never[]) => void>();
  let currentUrl = options?.url ?? "http://localhost:3200/";
  let destroyed = false;
  let loading = false;
  const fetchImpl =
    options?.fetch ??
    (async () =>
      new Response(new Uint8Array(sourcePng), {
        headers: { "content-type": "image/png" },
      }));
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    const response = fetchImpl(url, init);
    options?.changes?.notify();
    return response;
  });
  const executeJavaScriptInIsolatedWorld = vi.fn(
    (_worldId: number, scripts: ReadonlyArray<{ readonly code: string }>) => {
      const result = options?.rasterize
        ? options.rasterize(scripts[0]?.code ?? "")
        : Promise.resolve(TEST_FAVICON);
      options?.changes?.notify();
      return result;
    },
  );
  const reload = vi.fn();
  const loadURL = vi.fn(async (url: string) => {
    currentUrl = url;
  });
  const off = vi.fn();
  const debuggerOff = vi.fn();
  const webContents = {
    id: options?.id ?? 42,
    isDestroyed: () => destroyed,
    getType: () => "webview",
    getURL: () => currentUrl,
    getTitle: () => "Preview",
    isLoadingMainFrame: () => loading,
    isDevToolsOpened: () => false,
    getZoomFactor: () => 1,
    setZoomFactor: vi.fn(),
    setAudioMuted: vi.fn(),
    isCurrentlyAudible: () => false,
    reload,
    reloadIgnoringCache: vi.fn(),
    loadURL,
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      listeners.set(event, listener);
    }),
    off,
    ipc: { on: vi.fn(), off: vi.fn() },
    send: webviewSend,
    session: { fetch },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    isFocused: vi.fn(() => true),
    focusedFrame: {} as object | null,
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    executeJavaScriptInIsolatedWorld,
    debugger: {
      isAttached: () => false,
      attach: vi.fn(),
      sendCommand: vi.fn(async () => undefined),
      on: vi.fn(),
      off: debuggerOff,
    },
  };
  return {
    executeJavaScriptInIsolatedWorld,
    fetch,
    debuggerOff,
    listeners,
    loadURL,
    off,
    reload,
    setDestroyed: (value: boolean) => {
      destroyed = value;
    },
    setLoading: (value: boolean) => {
      loading = value;
    },
    setUrl: (url: string) => {
      currentUrl = url;
    },
    webContents: webContents as never,
  };
};

// Electron mocks and state subscribers call `notify`, so a wait re-checks its
// predicate exactly when the state it reads changes.
const makeChangeSignal = () => {
  const waiters = new Set<() => void>();
  return {
    notify: () => {
      for (const wake of waiters) wake();
    },
    until: (predicate: () => boolean) =>
      Effect.callback<void>((resume) => {
        if (predicate()) return resume(Effect.void);
        const wake = () => {
          if (!predicate()) return;
          waiters.delete(wake);
          resume(Effect.void);
        };
        waiters.add(wake);
        return Effect.sync(() => void waiters.delete(wake));
      }),
  };
};
type ChangeSignal = ReturnType<typeof makeChangeSignal>;

const makeTestPictureInPictureWindow = (loadURL: () => Promise<void> = async () => undefined) => {
  const listeners = new Map<string, () => void>();
  const webContentsListeners = new Map<string, () => void>();
  const send = vi.fn();
  let destroyed = false;
  const webContents = {
    on: vi.fn((event: string, listener: () => void) => {
      webContentsListeners.set(event, listener);
    }),
    off: vi.fn((event: string) => {
      webContentsListeners.delete(event);
    }),
    send,
  };
  const pictureInPictureWindow = {
    isDestroyed: vi.fn(() => destroyed),
    once: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, listener);
    }),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setAspectRatio: vi.fn(),
    getContentSize: vi.fn(() => [480, 320]),
    setContentSize: vi.fn(),
    loadURL: vi.fn(loadURL),
    showInactive: vi.fn(() => {
      if (destroyed) throw new Error("Picture-in-picture window is closed.");
    }),
    close: vi.fn(() => {
      if (destroyed) return;
      destroyed = true;
      listeners.get("closed")?.();
    }),
    get webContents() {
      if (destroyed) throw new Error("Picture-in-picture window is closed.");
      return webContents;
    },
  };
  return { pictureInPictureWindow, send, webContentsListeners };
};

describe("PreviewManager", () => {
  beforeEach(() => {
    browserWindowConstructor.mockReset();
    fromId.mockClear();
    getFocusedWebContents.mockReset();
    getFocusedWebContents.mockReturnValue(null);
    mkdir.mockClear();
    previewSession.on.mockClear();
    writeFile.mockClear();
    showItemInFolder.mockClear();
    showMessageBoxSync.mockClear();
    clipboardItemConstructor.mockClear();
    writeClipboard.mockClear();
    createFromPath.mockClear();
    webviewSend.mockClear();
  });

  effectIt.effect.each([
    ["linux", "ctrl+alt+[", "[", "BracketLeft", false],
    ["darwin", "ctrl+alt+[", "[", "BracketLeft", true],
  ] as const)(
    "handles ambiguous preview chords on %s: %s",
    ([platform, chord, key, code, expected]) =>
      withManager(
        (manager) =>
          Effect.gen(function* () {
            const preview = makeFaviconWebContents();
            const send = vi.fn();
            Object.assign(preview.webContents, {
              hostWebContents: { isDestroyed: () => false, send },
            });
            fromId.mockReturnValue(preview.webContents);
            yield* manager.createTab("tab_alt_graph");
            yield* manager.registerWebview("tab_alt_graph", 42);
            yield* manager.setForwardedShortcuts([
              { command: "view.reopenClosed", shortcut: parseKeybindingShortcut(chord)! },
            ]);
            const preventDefault = vi.fn();
            preview.listeners.get("before-input-event")!(
              { preventDefault } as never,
              {
                type: "keyDown",
                key,
                code,
                meta: false,
                control: true,
                shift: false,
                alt: true,
              } as never,
            );
            expect(preventDefault).toHaveBeenCalledTimes(expected ? 1 : 0);
            expect(send).toHaveBeenCalledTimes(expected ? 1 : 0);
          }),
        platform,
      ),
  );

  effectIt.effect.each([
    ["darwin", true, false, "r", "KeyR", true],
    ["linux", false, true, "r", "KeyR", true],
    ["linux", false, true, "к", "KeyR", true],
    ["linux", false, true, "p", "KeyR", false],
    ["linux", false, true, "'", "KeyR", false],
  ] as const)(
    "reloads the preview only on the platform refresh chord: %s meta=%s ctrl=%s key=%s code=%s",
    ([platform, meta, control, key, code, expected]) =>
      withManager(
        (manager) =>
          Effect.gen(function* () {
            const preview = makeFaviconWebContents();
            fromId.mockReturnValue(preview.webContents);
            yield* manager.createTab("tab_refresh");
            yield* manager.registerWebview("tab_refresh", 42);
            const preventDefault = vi.fn();
            preview.listeners.get("before-input-event")!(
              { preventDefault } as never,
              { type: "keyDown", key, code, meta, control, shift: false, alt: false } as never,
            );
            expect(preventDefault).toHaveBeenCalledTimes(expected ? 1 : 0);
            expect(preview.reload).toHaveBeenCalledTimes(expected ? 1 : 0);
          }),
        platform,
      ),
  );

  effectIt.effect("refreshes only a preview that holds the keyboard, once per held chord", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_refresh_focus");
        yield* manager.registerWebview("tab_refresh_focus", 42);
        const preventDefault = vi.fn();
        const press = (isAutoRepeat: boolean) =>
          preview.listeners.get("before-input-event")!(
            { preventDefault } as never,
            { type: "keyDown", key: "r", code: "KeyR", meta: true, isAutoRepeat } as never,
          );

        // As for a key an agent sends to a guest nobody clicked into.
        Object.assign(preview.webContents, { focusedFrame: null });
        press(false);
        expect(preventDefault).not.toHaveBeenCalled();
        expect(preview.reload).not.toHaveBeenCalled();

        Object.assign(preview.webContents, { focusedFrame: {} });
        press(false);
        press(true);
        // The held key stays out of the page without reloading again.
        expect(preventDefault).toHaveBeenCalledTimes(2);
        expect(preview.reload).toHaveBeenCalledOnce();
      }),
    ),
  );

  effectIt.effect.each([
    ["the agent's chord goes to the page", 0],
    ["a viewer's chord reloads once while held", 1],
    ["a local chord reloads while an agent's other key is unanswered", 1],
    ["a local chord does not reload a page the server began closing meanwhile", 0],
    ["the toolbar's refresh does not reload a page the server began closing meanwhile", 0],
  ] as const)("refresh chord in a focused, relayed preview: %s", ([scenario, reloads]) =>
    Effect.gen(function* () {
      const manager = yield* PreviewManager.PreviewManager;
      const host = yield* DesktopBrowserHost.DesktopBrowserHost;
      const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
      const preview = makeFaviconWebContents();
      // The host and the manager both listen for input, as on a real guest.
      const beforeInput: Array<(event: never, input: never) => void> = [];
      const preventDefault = vi.fn();
      const press = (isAutoRepeat: boolean) => {
        for (const listener of beforeInput) {
          listener(
            { preventDefault } as never,
            { type: "keyDown", key: "r", code: "KeyR", meta: true, isAutoRepeat } as never,
          );
        }
      };
      const stuck = yield* Deferred.make<void>();
      const probed = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const reloaded = yield* Deferred.make<void>();
      preview.reload.mockImplementation(() => Deferred.doneUnsafe(reloaded, Effect.void));
      const closing = scenario.includes("closing");
      const previewDebugger = {
        isAttached: () => false,
        attach: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        sendCommand: vi.fn(
          async (method: string, params?: { key?: string; autoRepeat?: boolean }) => {
            if (method === "Target.getTargetInfo") return { targetInfo: { targetId: "GUEST" } };
            if (method === "Input.dispatchKeyEvent" && params?.key === "Enter") {
              // A key whose handler never returns is never answered.
              Deferred.doneUnsafe(stuck, Effect.void);
              await new Promise(() => {});
            }
            // Electron reports a dispatched key before the command answers.
            if (method === "Input.dispatchKeyEvent") press(params?.autoRepeat === true);
            if (method === "Runtime.evaluate" && closing) {
              Deferred.doneUnsafe(probed, Effect.void);
              await new Promise(() => {});
            }
            if (method === "Runtime.terminateExecution") Deferred.doneUnsafe(stopped, Effect.void);
            return {};
          },
        ),
      };
      Object.assign(preview.webContents, {
        getUserAgent: () => "Electron",
        debugger: previewDebugger,
        on: (event: string, listener: (event: never, input: never) => void) => {
          if (event === "before-input-event") beforeInput.push(listener);
        },
      });
      fromId.mockReturnValue(preview.webContents);
      const lines = yield* Queue.unbounded<string>();
      yield* host.events.pipe(
        Stream.runForEach((line) => Queue.offer(lines, new TextDecoder().decode(line))),
        Effect.forkScoped({ startImmediately: true }),
      );
      const nextLine = (text: string) =>
        Queue.take(lines).pipe(Effect.repeat({ until: (line) => line.includes(text) }));
      const post = (message: { readonly id: number } & Record<string, unknown>) =>
        host.handleCommandLine(
          JSON.stringify({ type: "cdp", ...serverTab, message: JSON.stringify(message) }),
        );
      const send = (message: Parameters<typeof post>[0]) =>
        post(message).pipe(Effect.andThen(nextLine(`\\"id\\":${message.id}`)));
      yield* manager.createTab("tab_relayed", { serverTab });
      yield* manager.registerWebview("tab_relayed", 42);
      yield* nextLine('"type":"attached"');
      let sessionId = "t3-preview-page";
      const key = { type: "rawKeyDown", key: "r", code: "KeyR", modifiers: 4 };

      if (scenario.includes("unanswered")) {
        yield* post({
          id: 3,
          method: "Input.dispatchKeyEvent",
          sessionId,
          params: { type: "rawKeyDown", key: "Enter", code: "Enter" },
        });
        yield* Deferred.await(stuck);
        press(false);
        yield* Deferred.await(reloaded);
      } else if (closing) {
        if (scenario.includes("toolbar")) {
          yield* manager.refresh("tab_relayed").pipe(Effect.forkScoped);
        } else {
          press(false);
        }
        yield* Deferred.await(probed);
        yield* send({
          id: 3,
          method: "Runtime.addBinding",
          sessionId,
          params: { name: `${PREVIEW_UNLOAD_BINDING_PREFIX}1` },
        });
        yield* TestClock.adjust(1_000);
        yield* Deferred.await(stopped);
        yield* Effect.yieldNow;
      } else {
        if (scenario.includes("viewer")) {
          // A viewer's session streams the page; the agent's never does.
          yield* send({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
          sessionId = "t3-preview-page-1";
          yield* send({ id: 2, method: "Page.startScreencast", sessionId });
        }
        yield* send({ id: 3, method: "Input.dispatchKeyEvent", sessionId, params: key });
        yield* send({
          id: 4,
          method: "Input.dispatchKeyEvent",
          sessionId,
          params: { ...key, autoRepeat: true },
        });
        yield* Effect.yieldNow;
      }

      expect(preview.reload).toHaveBeenCalledTimes(reloads);
    }).pipe(Effect.provide(managerLayer()), Effect.scoped),
  );

  effectIt.effect("does not reload a guest replaced while the refresh chord probed its page", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const replaced = makeFaviconWebContents({ id: 42 });
        const replacement = makeFaviconWebContents({ id: 43 });
        const probed = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        Object.assign(replaced.webContents, {
          debugger: {
            isAttached: () => false,
            attach: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            sendCommand: async (method: string) => {
              if (method === "Runtime.evaluate") {
                Deferred.doneUnsafe(probed, Effect.void);
                await new Promise(() => {});
              }
              if (method === "Runtime.terminateExecution") {
                Deferred.doneUnsafe(stopped, Effect.void);
              }
            },
          },
        });
        fromId.mockReturnValue(replaced.webContents);
        yield* manager.createTab("tab_replaced");
        yield* manager.registerWebview("tab_replaced", 42);
        // The control session that probes the page attaches after the guest registers.
        yield* Effect.yieldNow;

        replaced.listeners.get("before-input-event")!(
          { preventDefault() {} } as never,
          { type: "keyDown", key: "r", code: "KeyR", meta: true } as never,
        );
        yield* Deferred.await(probed);
        // As when the webview remounts: the tab gets a new guest while the old page is still busy.
        fromId.mockReturnValue(replacement.webContents);
        yield* manager.registerWebview("tab_replaced", 43);
        yield* TestClock.adjust(1_000);
        yield* Deferred.await(stopped);
        yield* Effect.yieldNow;

        expect(replaced.reload).not.toHaveBeenCalled();
        expect(replacement.reload).not.toHaveBeenCalled();
      }),
    ),
  );

  effectIt.effect.each([
    "navigate",
    "reload",
    "goBack",
    "goForward",
    "refresh",
    "hardReload",
    "keyboard refresh",
  ] as const)("%s stops a page script that never yields before it navigates", (operation) =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        // As in Chromium: the hung renderer answers nothing, and a terminate reaches it only
        // while no navigation is pending.
        let stopped = false;
        const probed = yield* Deferred.make<void>();
        const navigationFinished = yield* Deferred.make<void>();
        const navigatedAfterStop: Array<boolean> = [];
        const navigated = () => {
          navigatedAfterStop.push(stopped);
          Deferred.doneUnsafe(navigationFinished, Effect.void);
        };
        const sendCommand = async (method: string) => {
          if (method === "Runtime.evaluate") {
            Deferred.doneUnsafe(probed, Effect.void);
            await new Promise(() => {});
          }
          if (method === "Runtime.terminateExecution") stopped = true;
        };
        Object.assign(preview.webContents, {
          getURL: () => "http://localhost:5173/busy",
          reload: navigated,
          reloadIgnoringCache: navigated,
          loadURL: async () => navigated(),
          navigationHistory: {
            canGoBack: () => true,
            canGoForward: () => true,
            getActiveIndex: () => 1,
            getEntryAtIndex: () => ({ url: "http://localhost:5173/" }),
            goBack: navigated,
            goForward: navigated,
          },
          debugger: {
            isAttached: () => false,
            attach: vi.fn(),
            sendCommand,
            on: vi.fn(),
            off: vi.fn(),
          },
        });
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_busy");
        yield* manager.registerWebview("tab_busy", 42);

        const leaving = yield* (
          operation === "navigate"
            ? manager.navigate("tab_busy", "http://localhost:5173/next")
            : operation === "reload"
              ? manager.navigate("tab_busy", "http://localhost:5173/busy")
              : operation === "keyboard refresh"
                ? Effect.gen(function* () {
                    preview.listeners.get("before-input-event")!(
                      { preventDefault() {} } as never,
                      {
                        type: "keyDown",
                        key: "r",
                        meta: true,
                        control: false,
                        shift: false,
                        alt: false,
                      } as never,
                    );
                    yield* Deferred.await(navigationFinished);
                  })
                : manager[operation]("tab_busy")
        ).pipe(Effect.forkChild);
        const probing = yield* Effect.raceFirst(
          Deferred.await(probed).pipe(Effect.as(true)),
          Fiber.await(leaving).pipe(Effect.as(false)),
        );
        if (probing) yield* TestClock.adjust(1_000);
        yield* Fiber.join(leaving);

        expect(navigatedAfterStop).toEqual([true]);
      }),
    ),
  );

  effectIt.effect("keeps mouse back and forward buttons inside the preview tab", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        const goBack = vi.fn();
        const goForward = vi.fn();
        const send = vi.fn();
        // Electron counts the webview's initial about:blank as a back entry.
        let firstEntryUrl = "about:blank";
        Object.assign(preview.webContents, {
          navigationHistory: {
            canGoBack: () => true,
            canGoForward: () => true,
            getActiveIndex: () => 1,
            getEntryAtIndex: (index: number) => (index === 0 ? { url: firstEntryUrl } : undefined),
            goBack,
            goForward,
          },
          getZoomFactor: () => 2,
          send,
        });
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_mouse_navigation");
        yield* manager.registerWebview("tab_mouse_navigation", 42);

        // Electron reports thumb buttons as "back"/"forward" for every frame of the guest, iframes included.
        const beforeMouse = preview.listeners.get("before-mouse-event");
        expect(beforeMouse, "guest has no before-mouse-event listener").toBeDefined();
        const press = (type: "mouseDown" | "mouseUp", button: string) => {
          const preventDefault = vi.fn();
          beforeMouse!({ preventDefault } as never, { type, button, x: 10, y: 10 } as never);
          return preventDefault;
        };

        // At the start of tab history the press is still swallowed, or the host app goes back instead.
        expect(press("mouseDown", "back")).toHaveBeenCalledOnce();
        expect(press("mouseUp", "back")).toHaveBeenCalledOnce();
        expect(goBack).not.toHaveBeenCalled();

        firstEntryUrl = "http://localhost:5173/";
        expect(press("mouseDown", "back")).toHaveBeenCalledOnce();
        expect(goBack).not.toHaveBeenCalled();
        expect(press("mouseUp", "back")).toHaveBeenCalledOnce();
        expect(goBack).toHaveBeenCalledOnce();
        expect(press("mouseDown", "forward")).toHaveBeenCalledOnce();
        expect(press("mouseUp", "forward")).toHaveBeenCalledOnce();
        expect(goForward).toHaveBeenCalledOnce();
        for (const button of ["left", "right"]) {
          expect(press("mouseDown", button)).not.toHaveBeenCalled();
          expect(press("mouseUp", button)).not.toHaveBeenCalled();
        }
        expect(goBack).toHaveBeenCalledOnce();
        expect(goForward).toHaveBeenCalledOnce();
        // The guest replays dropped presses for human input and recordings, in CSS px.
        expect(send.mock.calls.filter(([channel]) => channel === "preview:thumb-press")).toEqual([
          ["preview:thumb-press", "down", 5, 5, 3],
          ["preview:thumb-press", "up", 5, 5, 3],
          ["preview:thumb-press", "down", 5, 5, 3],
          ["preview:thumb-press", "up", 5, 5, 3],
          ["preview:thumb-press", "down", 5, 5, 4],
          ["preview:thumb-press", "up", 5, 5, 4],
        ]);
      }),
    ),
  );

  effectIt.effect("keeps editing and forwarded shortcuts in whichever tab holds focus", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const send = vi.fn();
        const focus = vi.fn();
        const host = { isDestroyed: () => false, send, focus };
        const older = makeFaviconWebContents({ id: 42 });
        const newer = makeFaviconWebContents({ id: 43 });
        for (const tab of [older, newer]) Object.assign(tab.webContents, { hostWebContents: host });
        getFocusedWebContents.mockReturnValue(newer.webContents as never);
        fromId.mockReturnValue(older.webContents);
        yield* manager.createTab("tab_older");
        yield* manager.registerWebview("tab_older", 42);
        fromId.mockReturnValue(newer.webContents);
        yield* manager.createTab("tab_newer");
        yield* manager.registerWebview("tab_newer", 43);
        const shortcut = parseKeybindingShortcut("mod+shift+t")!;
        yield* manager.setForwardedShortcuts([{ command: "view.reopenClosed", shortcut }]);

        const beforeInput = older.listeners.get("before-input-event")!;
        const key = { type: "keyDown", meta: true, control: false, alt: false };
        beforeInput(
          { preventDefault: vi.fn() } as never,
          { ...key, key: "v", shift: false } as never,
        );
        expect(
          (older.webContents as Electron.WebContents).setIgnoreMenuShortcuts,
        ).toHaveBeenLastCalledWith(false);
        beforeInput(
          { preventDefault: vi.fn() } as never,
          { ...key, key: "V", code: "KeyV", shift: true } as never,
        );
        expect(
          (older.webContents as Electron.WebContents).setIgnoreMenuShortcuts,
        ).toHaveBeenLastCalledWith(false);
        // Dvorak types "," on KeyW: Settings stays live and the tab is not closed as mod+w.
        yield* manager.setForwardedShortcuts([
          { command: "view.reopenClosed", shortcut },
          { command: "rightPanel.close", shortcut: parseKeybindingShortcut("mod+w")! },
        ]);
        beforeInput(
          { preventDefault: vi.fn() } as never,
          { ...key, key: ",", code: "KeyW", shift: false } as never,
        );
        expect(
          (older.webContents as Electron.WebContents).setIgnoreMenuShortcuts,
        ).toHaveBeenLastCalledWith(false);
        expect(send).not.toHaveBeenCalled();
        yield* manager.setForwardedShortcuts([{ command: "view.reopenClosed", shortcut }]);

        const preventDefault = vi.fn();
        beforeInput({ preventDefault } as never, { ...key, key: "T", shift: true } as never);
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledExactlyOnceWith("desktop:menu-action", "view.reopenClosed");

        yield* manager.setForwardedShortcuts([
          { command: "preview.focusUrl", shortcut: parseKeybindingShortcut("mod+l")! },
        ]);
        beforeInput({ preventDefault } as never, { ...key, key: "l", shift: false } as never);
        expect(focus).toHaveBeenCalledOnce();
        expect(send).toHaveBeenLastCalledWith("desktop:menu-action", "preview.focusUrl");
        expect(focus.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[1]!);
        beforeInput(
          { preventDefault } as never,
          { ...key, key: "l", shift: false, isAutoRepeat: true } as never,
        );
        expect(focus).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledTimes(2);
        send.mockClear();
        focus.mockClear();
        yield* manager.setForwardedShortcuts([
          { command: "thread.copyReference", shortcut: parseKeybindingShortcut("mod+shift+c")! },
        ]);
        beforeInput({ preventDefault } as never, { ...key, key: "C", shift: true } as never);
        expect(focus).toHaveBeenCalledOnce();
        expect(send).toHaveBeenLastCalledWith("desktop:menu-action", "thread.copyReference");
        expect(focus.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
        send.mockClear();
        yield* manager.setForwardedShortcuts([{ command: "view.reopenClosed", shortcut }]);

        Object.assign(newer.webContents, { focusedFrame: null });
        const agentInput = newer.listeners.get("before-input-event")!;
        const agentPreventDefault = vi.fn();
        agentInput(
          { preventDefault: agentPreventDefault } as never,
          { ...key, key: "v", shift: false } as never,
        );
        expect(
          (newer.webContents as Electron.WebContents).setIgnoreMenuShortcuts,
        ).toHaveBeenLastCalledWith(true);
        agentInput(
          { preventDefault: agentPreventDefault } as never,
          { ...key, key: "T", shift: true } as never,
        );
        expect(agentPreventDefault).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }),
    ),
  );

  effectIt.effect.each([["darwin", true]] as const)(
    "lets the page and its iframes claim the find and zoom shortcuts before the host acts on %s",
    ([platform, usesMeta]) =>
      withManager(
        (manager) =>
          Effect.gen(function* () {
            const preview = makeFaviconWebContents();
            const send = vi.fn();
            const mainFrame = { processId: 1, routingId: 1 };
            Object.assign(preview.webContents, {
              hostWebContents: { isDestroyed: () => false, send },
              mainFrame,
              focusedFrame: mainFrame,
            });
            fromId.mockReturnValue(preview.webContents);
            yield* manager.createTab("tab_page_find");
            yield* manager.registerWebview("tab_page_find", 42);
            yield* manager.setForwardedShortcuts([
              { command: "preview.find", shortcut: parseKeybindingShortcut("mod+f")! },
              { command: "preview.zoomIn", shortcut: parseKeybindingShortcut("mod+=")! },
            ]);
            const beforeInput = preview.listeners.get("before-input-event")!;
            const keepsZoom = vi.fn();
            beforeInput(
              { preventDefault: keepsZoom } as never,
              {
                type: "keyDown",
                key: "=",
                code: "Equal",
                meta: usesMeta,
                control: !usesMeta,
                shift: false,
                alt: false,
              } as never,
            );
            expect(keepsZoom).not.toHaveBeenCalled();
            const findKey = {
              type: "keyDown",
              key: "f",
              code: "KeyF",
              meta: usesMeta,
              control: !usesMeta,
            };
            const preventDefault = vi.fn();

            beforeInput(
              { preventDefault } as never,
              { ...findKey, shift: false, alt: false } as never,
            );
            expect(preventDefault).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();

            const ipcOn = (preview.webContents as Electron.WebContents).ipc.on as ReturnType<
              typeof vi.fn
            >;
            const pageUnhandledShortcut = ipcOn.mock.calls.find(
              ([channel]) => channel === "preview:page-unhandled-shortcut",
            )![1];
            pageUnhandledShortcut(
              {},
              {
                key: "f",
                code: "KeyF",
                metaKey: usesMeta,
                ctrlKey: !usesMeta,
                shiftKey: false,
                altKey: false,
              },
            );
            expect(send).toHaveBeenCalledExactlyOnceWith("desktop:menu-action", "preview.find");

            Object.assign(preview.webContents, { focusedFrame: { processId: 1, routingId: 2 } });
            beforeInput(
              { preventDefault } as never,
              { ...findKey, shift: false, alt: false } as never,
            );
            expect(preventDefault).not.toHaveBeenCalled();
            expect(send).toHaveBeenCalledOnce();

            Object.assign(preview.webContents, { focusedFrame: mainFrame });
            yield* manager.setForwardedShortcuts([
              { command: "preview.find", shortcut: parseKeybindingShortcut("ctrl+alt+8")! },
            ]);
            pageUnhandledShortcut(
              {},
              {
                key: "[",
                code: "Digit8",
                metaKey: false,
                ctrlKey: true,
                shiftKey: false,
                altKey: true,
              },
            );
            expect(send).toHaveBeenCalledTimes(usesMeta ? 2 : 1);
          }),
        platform,
      ),
  );

  effectIt.effect("searches the guest page and reports its match counts", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        const findInPage = vi.fn();
        const stopFindInPage = vi.fn();
        Object.assign(preview.webContents, { findInPage, stopFindInPage });
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_find");
        yield* manager.registerWebview("tab_find", 42);
        const reported = yield* Deferred.make<DesktopPreviewFindResultEvent>();
        yield* manager.subscribeFindResults((event) => Deferred.succeed(reported, event));

        yield* manager.findInPage("tab_find", "needle", { forward: true, newSession: true });
        expect(findInPage).toHaveBeenCalledExactlyOnceWith("needle", {
          forward: true,
          findNext: true,
        });

        preview.listeners.get("found-in-page")!(
          {} as never,
          {
            requestId: 1,
            activeMatchOrdinal: 2,
            matches: 5,
            finalUpdate: true,
          } as never,
        );
        expect(yield* Deferred.await(reported)).toEqual({
          tabId: "tab_find",
          activeMatchOrdinal: 2,
          matches: 5,
        });

        yield* manager.stopFindInPage("tab_find");
        expect(stopFindInPage).toHaveBeenCalledExactlyOnceWith("clearSelection");
      }),
    ),
  );

  effectIt.effect("queues navigation until the webview registers", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const loadURL = vi.fn(async () => undefined);
        const listeners = new Map<string, (...args: never[]) => void>();
        fromId.mockReturnValue({
          id: 42,
          isDestroyed: () => false,
          getType: () => "webview",
          getURL: () => "about:blank",
          getTitle: () => "",
          isLoadingMainFrame: () => false,
          getZoomFactor: () => 1,
          setZoomFactor: vi.fn(),
          setAudioMuted: vi.fn(),
          isCurrentlyAudible: () => false,
          loadURL,
          on: vi.fn((event: string, listener: (...args: never[]) => void) => {
            listeners.set(event, listener);
          }),
          off: vi.fn(),
          ipc: { on: vi.fn(), off: vi.fn() },
          send: webviewSend,
          navigationHistory: { canGoBack: () => false, canGoForward: () => false },
          setIgnoreMenuShortcuts: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          debugger: {
            isAttached: () => false,
            attach: vi.fn(),
            sendCommand: vi.fn(async () => undefined),
            on: vi.fn(),
            off: vi.fn(),
          },
        } as never);

        yield* manager.navigate("tab_pending", "localhost:3200");

        yield* manager.registerWebview("tab_pending", 42);
        yield* Effect.yieldNow;

        expect(loadURL).toHaveBeenCalledOnce();
        expect(loadURL).toHaveBeenCalledWith("http://localhost:3200/");
      }),
    ),
  );

  effectIt.effect("preserves postBody on in-place window-open navigations", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        const setWindowOpenHandler = vi.fn<Electron.WebContents["setWindowOpenHandler"]>();
        Object.assign(preview.webContents, { setWindowOpenHandler });
        fromId.mockReturnValue(preview.webContents);

        yield* manager.createTab("tab_window_open_post");
        yield* manager.registerWebview("tab_window_open_post", 42);

        const openWindow = setWindowOpenHandler.mock.calls[0]![0];
        const detailsBase = {
          frameName: "",
          features: "",
          referrer: { url: "", policy: "default" as const },
        };
        const multipartData: Electron.PostBody["data"] = [
          { type: "rawData", bytes: Buffer.from("a=1") },
        ];

        expect(
          openWindow({
            ...detailsBase,
            url: "http://localhost:5173/submit",
            disposition: "foreground-tab",
            postBody: {
              contentType: "multipart/form-data",
              boundary: "----x",
              data: multipartData,
            },
          }),
        ).toEqual({ action: "deny" });
        expect(
          openWindow({
            ...detailsBase,
            url: "https://example.com/submit",
            disposition: "background-tab",
            postBody: {
              contentType: "application/x-www-form-urlencoded",
              data: [],
            },
          }),
        ).toEqual({ action: "deny" });
        yield* Effect.yieldNow;

        expect(preview.loadURL.mock.calls).toEqual([
          [
            "http://localhost:5173/submit",
            {
              postData: multipartData,
              extraHeaders: "content-type: multipart/form-data; boundary=----x",
            },
          ],
          [
            "https://example.com/submit",
            {
              postData: [],
              extraHeaders: "content-type: application/x-www-form-urlencoded",
            },
          ],
        ]);
      }),
    ),
  );

  effectIt.effect("treats a load superseded by a page redirect as a successful navigation", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        // Same shape Electron's loadURL rejects with in lib/browser/api/web-contents.ts.
        const loadError = (errno: number, code: string, url: string) =>
          Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { errno, code, url });
        const preview = makeFaviconWebContents();
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_redirect");
        yield* manager.registerWebview("tab_redirect", 42);

        preview.loadURL.mockRejectedValueOnce(
          loadError(-3, "ERR_ABORTED", "https://example.com/target"),
        );
        yield* manager.navigate("tab_redirect", "https://example.com/");

        preview.loadURL.mockRejectedValueOnce(
          loadError(-3, "ERR_ABORTED", "https://example.com/reload"),
        );
        yield* manager.navigate("tab_redirect", "https://example.com/reload");

        // The page blocks the unload and the person chooses Stay: no navigation and no error.
        const stayEvent = { preventDefault: vi.fn() };
        showMessageBoxSync.mockReturnValueOnce(1);
        preview.loadURL.mockImplementationOnce(async () => {
          (preview.listeners.get("will-prevent-unload") as (event: typeof stayEvent) => void)(
            stayEvent,
          );
          throw loadError(-3, "ERR_ABORTED", "https://example.com/blocked");
        });
        yield* manager.navigate("tab_redirect", "https://example.com/blocked");
        expect(showMessageBoxSync).toHaveBeenCalledTimes(1);
        expect(stayEvent.preventDefault).not.toHaveBeenCalled();

        preview.loadURL.mockRejectedValueOnce(
          loadError(-105, "ERR_NAME_NOT_RESOLVED", "https://missing.invalid/"),
        );
        const failed = yield* Effect.exit(
          manager.navigate("tab_redirect", "https://missing.invalid/"),
        );
        expect(Exit.isFailure(failed)).toBe(true);
        if (Exit.isSuccess(failed)) return;
        expect(Option.getOrThrow(Cause.findErrorOption(failed.cause))).toMatchObject({
          _tag: "PreviewOperationError",
          operation: "navigate.loadURL",
          cause: { errno: -105 },
        });
      }),
    ),
  );

  effectIt.effect("does not silently drop a Refresh that the page's beforeunload blocks", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const preview = makeFaviconWebContents();
        fromId.mockReturnValue(preview.webContents);
        yield* manager.createTab("tab_unload");
        yield* manager.registerWebview("tab_unload", 42);

        // Electron cancels the unload unless a `will-prevent-unload` handler calls preventDefault.
        const unloadEvent = { preventDefault: vi.fn() };
        preview.reload.mockImplementationOnce(() => {
          const listener = preview.listeners.get("will-prevent-unload") as
            | ((event: typeof unloadEvent) => void)
            | undefined;
          listener?.(unloadEvent);
        });
        const refreshed = yield* Effect.exit(manager.refresh("tab_unload"));

        expect(preview.reload).toHaveBeenCalledTimes(1);
        // Either the user is offered a way past the guard, or the blocked Refresh is reported.
        expect(unloadEvent.preventDefault.mock.calls.length > 0 || Exit.isFailure(refreshed)).toBe(
          true,
        );
        expect(showMessageBoxSync.mock.calls[0]?.[0]).toMatchObject({
          message: "Leave this page?",
          buttons: ["Leave", "Stay"],
        });

        // An unload the toolbar did not ask for, such as a viewer's or an agent's, shows no box here.
        showMessageBoxSync.mockClear();
        (preview.listeners.get("will-prevent-unload") as (event: typeof unloadEvent) => void)(
          unloadEvent,
        );
        expect(showMessageBoxSync).not.toHaveBeenCalled();

        // The refresh shortcut typed into the page reloads on its own path and asks too.
        const reloaded = Promise.withResolvers<void>();
        preview.reload.mockImplementationOnce(() => reloaded.resolve());
        (preview.listeners.get("before-input-event") as (event: never, input: never) => void)(
          { preventDefault: vi.fn() } as never,
          { type: "keyDown", key: "r", code: "KeyR", meta: true, control: false } as never,
        );
        yield* Effect.promise(() => reloaded.promise);
        (preview.listeners.get("will-prevent-unload") as (event: typeof unloadEvent) => void)(
          unloadEvent,
        );
        expect(showMessageBoxSync).toHaveBeenCalledTimes(1);
      }),
    ),
  );

  const makeAttachingGuest = (id: number) => {
    const listeners = new Map<string, () => void>();
    const attach = vi.fn();
    const detach = vi.fn();
    const sendCommand = vi.fn<(method: string, params?: unknown) => Promise<unknown>>(
      async () => undefined,
    );
    const detachListeners = new Set<(event: unknown, reason?: string) => void>();
    let chromiumDetaches = 0;
    let destroyed = false;
    let devToolsOpened = false;
    const openDevTools = vi.fn(() => {
      devToolsOpened = true;
    });
    const closeDevTools = vi.fn(() => {
      devToolsOpened = false;
      listeners.get("devtools-closed")?.();
    });
    const wc = {
      id,
      isDestroyed: () => destroyed,
      isDevToolsOpened: () => {
        if (destroyed) throw new TypeError("Object has been destroyed");
        return devToolsOpened;
      },
      devToolsWebContents: { focus: vi.fn() },
      openDevTools,
      closeDevTools,
      getType: () => "webview",
      getURL: () => "http://localhost:5173/README.md",
      getTitle: () => "README.md",
      isLoadingMainFrame: () => true,
      getZoomFactor: () => 1,
      setZoomFactor: vi.fn(),
      setAudioMuted: vi.fn(),
      isCurrentlyAudible: () => false,
      on: vi.fn(),
      off: vi.fn(),
      once: (event: string, listener: () => void) => {
        listeners.set(event, listener);
      },
      ipc: { on: vi.fn(), off: vi.fn() },
      send: webviewSend,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      setIgnoreMenuShortcuts: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      debugger: {
        isAttached: () => attach.mock.calls.length > detach.mock.calls.length + chromiumDetaches,
        attach,
        detach,
        sendCommand,
        on: (event: string, listener: (event: unknown, reason?: string) => void) => {
          if (event === "detach") detachListeners.add(listener);
        },
        off: (event: string, listener: (event: unknown, reason?: string) => void) => {
          if (event === "detach") detachListeners.delete(listener);
        },
      },
    };
    /** Chromium dropping the debugger without a detach() call (Electron emits "target closed"). */
    const chromiumDetach = (reason = "target closed") => {
      chromiumDetaches += 1;
      // Snapshot like an EventEmitter, so a listener added during emit waits for the next one.
      for (const listener of Array.from(detachListeners)) listener({}, reason);
    };
    return {
      wc: wc as unknown as Electron.WebContents,
      attach,
      detach,
      sendCommand,
      openDevTools,
      closeDevTools,
      chromiumDetach,
      detachListenerCount: () => detachListeners.size,
      destroy: () => {
        destroyed = true;
        listeners.get("destroyed")?.();
      },
    };
  };

  effectIt.effect("closes open DevTools when DevTools is requested again", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const guest = makeAttachingGuest(49);
        fromId.mockReturnValue(guest.wc);
        yield* manager.createTab("tab_devtools");
        yield* manager.registerWebview("tab_devtools", 49);

        yield* manager.openDevTools("tab_devtools");
        expect(guest.openDevTools).toHaveBeenCalledTimes(1);

        yield* manager.openDevTools("tab_devtools");
        expect(
          guest.closeDevTools,
          "a second request should close the open DevTools",
        ).toHaveBeenCalledTimes(1);
      }),
    ),
  );

  effectIt.effect("closes DevTools when the close arrives before they finish opening", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const guest = makeAttachingGuest(50);
        const events = new NodeEvents.EventEmitter();
        let state = "closed" as "closed" | "opening" | "open";
        // Electron reports DevTools closed until "devtools-opened", but a close cancels the opening.
        Object.assign(guest.wc, {
          on: events.on.bind(events),
          once: events.once.bind(events),
          off: events.off.bind(events),
          isDevToolsOpened: () => state === "open",
          devToolsWebContents: { executeJavaScript: async () => undefined },
          openDevTools: () => {
            state = "opening";
          },
          closeDevTools: () => {
            if (state === "closed") return;
            state = "closed";
            events.emit("devtools-closed");
          },
        });
        fromId.mockReturnValue(guest.wc);
        yield* manager.createTab("tab_devtools_opening");
        yield* manager.registerWebview("tab_devtools_opening", 50);

        yield* manager.openDevTools("tab_devtools_opening");
        yield* manager.closeDevTools("tab_devtools_opening");
        if (state === "opening") {
          state = "open";
          events.emit("devtools-opened");
        }
        yield* Effect.yieldNow;

        expect(state, "DevTools should not stay open after a close").toBe("closed");
      }),
    ),
  );

  effectIt.effect(
    "releases a Chromium-detached debugger session without reattaching before destroy",
    () =>
      withManager((manager) =>
        Effect.gen(function* () {
          const guest = makeAttachingGuest(48);
          fromId.mockReturnValue(guest.wc);
          yield* manager.createTab("tab_detached");
          yield* manager.registerWebview("tab_detached", 48);
          yield* Effect.yieldNow;
          expect(guest.attach).toHaveBeenCalledTimes(1);
          expect(guest.detachListenerCount()).toBe(1);

          guest.chromiumDetach("target closed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(guest.attach).toHaveBeenCalledTimes(1);
          expect(guest.detach).not.toHaveBeenCalled();
          expect(guest.detachListenerCount()).toBe(0);

          guest.destroy();
          yield* Effect.yieldNow;
          expect(guest.attach).toHaveBeenCalledTimes(1);
        }),
      ),
  );

  effectIt.effect("captures final pixels after warmup fails and paint readiness settles", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const paint = Promise.withResolvers<void>();
        const { capturePage, wc, capture } = yield* setupStill(manager, paint.promise);
        capturePage
          .mockRejectedValueOnce(new Error("UnknownVizError"))
          .mockRejectedValueOnce(new Error("UnknownVizError"))
          .mockRejectedValueOnce(new Error("UnknownVizError"))
          .mockResolvedValue(makeStillImage("final-png"));
        const fiber = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(300);
        expect(capturePage).toHaveBeenCalledTimes(3);
        expect(writeFile).not.toHaveBeenCalled();
        expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false]]);
        paint.resolve();
        const artifact = yield* Fiber.join(fiber);
        expect(capturePage).toHaveBeenCalledTimes(4);
        expect(writeFile.mock.calls).toEqual([[artifact.path, Buffer.from("final-png")]]);
        expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
      }),
    ),
  );

  effectIt.effect("preserves both screenshots of the same site in the same millisecond", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const firstPng = Buffer.from("first-preview-png");
        const secondPng = Buffer.from("second-preview-png");
        const pngImage = (png: Buffer) => ({
          toPNG: () => png,
          toBitmap: () => Buffer.alloc(0),
          toJPEG: () => png,
          getSize: () => ({ width: 1280, height: 720 }),
        });
        const capturePage = vi
          .fn<() => Promise<ReturnType<typeof pngImage>>>()
          .mockResolvedValueOnce(pngImage(firstPng))
          .mockResolvedValueOnce(pngImage(firstPng))
          .mockResolvedValueOnce(pngImage(secondPng))
          .mockResolvedValueOnce(pngImage(secondPng));
        fromId.mockReturnValue(makeTestPreviewWebContents(capturePage));
        yield* manager.createTab("tab_1");
        yield* manager.registerWebview("tab_1", 42);
        const first = yield* manager.captureScreenshot("tab_1");
        const second = yield* manager.captureScreenshot("tab_1");

        expect(first.createdAt).toBe(second.createdAt);
        expect(first.id).not.toBe(second.id);
        expect(first.path).not.toBe(second.path);
        expect(first.id).toMatch(/^browser-screenshot-example-com-[a-z0-9]+-[0-9a-f]{8}$/);
        expect(second.id).toMatch(/^browser-screenshot-example-com-[a-z0-9]+-[0-9a-f]{8}$/);
        expect(writeFile.mock.calls).toEqual([
          [first.path, firstPng],
          [second.path, secondPng],
        ]);
      }),
    ),
  );

  effectIt.effect(
    "waits for paint before capturing and restores rendering after overlapping requests",
    () =>
      withManager((manager) =>
        Effect.gen(function* () {
          const paints = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          const pendingPaints = paints.map((paint) => paint.promise);
          const { image, capturePage, wc, capture } = yield* setupStill(manager);
          holdStillImagePaint(wc, pendingPaints);
          const first = Promise.withResolvers<typeof image>();
          const second = Promise.withResolvers<typeof image>();
          capturePage
            .mockResolvedValueOnce(makeStillImage("discarded-warmup"))
            .mockResolvedValueOnce(makeStillImage("discarded-warmup"))
            .mockReturnValueOnce(first.promise)
            .mockReturnValueOnce(second.promise);
          const hostThrottling = vi.fn();
          yield* manager.setMainWindow({
            isDestroyed: () => false,
            once: vi.fn(),
            webContents: Object.assign(makeTestHostWebContents(), {
              setBackgroundThrottling: hostThrottling,
            }),
          } as never);
          const one = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
          const two = yield* capture.pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust(0);
          expect(capturePage).toHaveBeenCalledTimes(2);
          expect(pendingPaints).toHaveLength(0);
          expect(writeFile).not.toHaveBeenCalled();
          expect(hostThrottling.mock.calls).toEqual([[false]]);
          expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false]]);
          paints.forEach((paint) => paint.resolve());
          yield* TestClock.adjust(0);
          expect(capturePage).toHaveBeenCalledTimes(4);
          first.resolve(image);
          yield* Fiber.join(one);
          expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false]]);
          second.resolve(image);
          yield* Fiber.join(two);
          const saved = writeFile.mock.calls.map(([, bytes]) => bytes);
          expect(saved).toEqual([image.toPNG(), image.toPNG()]);
          expect(hostThrottling.mock.calls).toEqual([[false], [true]]);
          expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
        }),
      ),
  );

  effectIt.effect("saves available pixels when paint readiness never settles", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const paint = Promise.withResolvers<void>();
        const { capturePage, wc, capture } = yield* setupStill(manager, paint.promise);
        const first = yield* Effect.exit(capture).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust(1_001);
        expect(Exit.isSuccess(yield* Fiber.join(first))).toBe(true);
        expect(capturePage).toHaveBeenCalledTimes(2);
        expect(writeFile.mock.calls.map((call) => call[1])).toEqual([Buffer.from("fresh-png")]);
        expect(wc.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
      }),
    ),
  );

  effectIt.effect("keeps every recorded guest unthrottled until its frame capture stops", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const setBackgroundThrottling = vi.fn();
        const capturePage = vi.fn(async () => ({
          toJPEG: () => Buffer.from("recording-frame"),
          getSize: () => ({ width: 1280, height: 720 }),
        }));
        const host = makeTestHostWebContents();
        const firstWebContents = makeTestPreviewWebContents(capturePage, 41, host);
        const secondWebContents = makeTestPreviewWebContents(capturePage, 42, host);
        const webContentsById = new Map([
          [41, firstWebContents],
          [42, secondWebContents],
        ]);
        fromId.mockImplementation((id) =>
          id === undefined ? null : (webContentsById.get(id) ?? null),
        );

        yield* manager.createTab("tab_capture_throttling_1");
        yield* manager.createTab("tab_capture_throttling_2");
        yield* manager.registerWebview("tab_capture_throttling_1", 41);
        yield* manager.registerWebview("tab_capture_throttling_2", 42);
        yield* manager.setMainWindow({
          isDestroyed: () => false,
          once: vi.fn(),
          webContents: Object.assign(host, { setBackgroundThrottling }),
        } as never);

        yield* manager.startRecording("tab_capture_throttling_1");
        host.displayMediaHandler()?.({ frame: host.mainFrame }, () => {});
        yield* manager.startRecording("tab_capture_throttling_2");
        expect(setBackgroundThrottling.mock.calls).toEqual([[false]]);
        expect(firstWebContents.setBackgroundThrottling.mock.calls).toEqual([[false]]);
        expect(secondWebContents.setBackgroundThrottling.mock.calls).toEqual([[false]]);

        yield* manager.stopRecording("tab_capture_throttling_1");
        expect(setBackgroundThrottling.mock.calls).toEqual([[false]]);
        expect(firstWebContents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
        expect(secondWebContents.setBackgroundThrottling.mock.calls).toEqual([[false]]);

        yield* manager.stopRecording("tab_capture_throttling_2");
        expect(setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
        expect(secondWebContents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
      }),
    ),
  );

  effectIt.effect("tells the server when a tab it renders natively is recorded and closes", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.DesktopBrowserHost;
      const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
      const lines = yield* Queue.unbounded<string>();
      yield* host.events.pipe(
        Stream.runForEach((line) => Queue.offer(lines, new TextDecoder().decode(line))),
        Effect.forkScoped,
      );
      const nextType = Queue.take(lines).pipe(
        Effect.map((line) => /"type":"(\w+)"/.exec(line)?.[1]),
      );
      const capturePage = vi.fn(async () => ({
        toPNG: () => Buffer.from("png"),
        toBitmap: () => Buffer.alloc(0),
        toJPEG: () => Buffer.from("jpeg"),
        getSize: () => ({ width: 100, height: 80 }),
      }));
      fromId.mockReturnValue(
        Object.assign(makeTestPreviewWebContents(capturePage, 42), {
          isDevToolsOpened: () => false,
          getUserAgent: () => "Electron",
        }),
      );
      const manager = yield* PreviewManager.PreviewManager;
      yield* manager.createTab("tab_1", { serverTab });
      yield* manager.registerWebview("tab_1", 42);
      expect(yield* nextType).toBe("attached");
      yield* manager.startRecording("tab_1");
      expect(yield* Queue.take(lines)).toContain('"recording":true');
      yield* manager.stopRecording("tab_1");
      expect(yield* Queue.take(lines)).toContain('"recording":false');
      yield* manager.closeTab("tab_1");
      expect(yield* nextType).toBe("detached");
    }).pipe(Effect.provide(managerLayer())),
  );

  effectIt.effect(
    "asks the client to paint a navigated server tab while the agent captures it, and to size it for a viewer",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.DesktopBrowserHost;
        const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
        const mainWebContents = makeTestHostWebContents();
        mainWebContents.mainFrame.visibilityState = "hidden";
        const windowThrottling = vi.fn((enabled: boolean) => {
          mainWebContents.mainFrame.visibilityState = enabled ? "hidden" : "visible";
        });
        Object.assign(mainWebContents, { setBackgroundThrottling: windowThrottling });
        const contents = Object.assign(
          makeTestPreviewWebContents(
            async () => {
              throw new Error("unused");
            },
            42,
            mainWebContents,
          ),
          {
            isDevToolsOpened: () => false,
            getUserAgent: () => "Electron",
            loadURL: vi.fn(async () => undefined),
          },
        );
        const screenshot = Promise.withResolvers<unknown>();
        contents.debugger.sendCommand = vi.fn((method: string) =>
          method === "Page.captureScreenshot" ? screenshot.promise : Promise.resolve(undefined),
        ) as unknown as typeof contents.debugger.sendCommand;
        fromId.mockReturnValue(contents);
        const manager = yield* PreviewManager.PreviewManager;
        yield* manager.setMainWindow({
          isDestroyed: () => false,
          once: vi.fn(),
          webContents: mainWebContents,
        } as never);
        const capturing = yield* Queue.unbounded<boolean>();
        const sizes = yield* Queue.unbounded<PreviewManager.PreviewTabState["viewerSize"]>();
        let size: PreviewManager.PreviewTabState["viewerSize"] = null;
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.gen(function* () {
            yield* Queue.offer(capturing, state.capturing);
            if (state.viewerSize !== size) yield* Queue.offer(sizes, (size = state.viewerSize));
          }),
        );
        const viewerSize = (next: PreviewManager.PreviewTabState["viewerSize"]) =>
          host.handleCommandLine(JSON.stringify({ type: "viewerSize", ...serverTab, size: next }));
        const attached = yield* Deferred.make<void>();
        yield* host.events.pipe(
          Stream.runForEach((line) =>
            new TextDecoder().decode(line).includes('"type":"attached"')
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* manager.createTab("tab_1", { serverTab });
        yield* manager.registerWebview("tab_1", 42);
        yield* Deferred.await(attached);
        yield* viewerSize({ width: 1200, height: 900 });
        expect(yield* Queue.take(sizes)).toEqual({ width: 1200, height: 900 });
        // Navigating rebuilds the tab's state, which must keep the server tab it answers for.
        yield* manager.navigate("tab_1", "https://example.com/next");
        yield* Queue.clear(capturing);

        yield* host.handleCommandLine(
          JSON.stringify({
            type: "cdp",
            ...serverTab,
            message: JSON.stringify({
              id: 1,
              method: "Page.captureScreenshot",
              sessionId: "t3-preview-page",
            }),
          }),
        );
        expect(yield* Queue.take(capturing)).toBe(true);
        // A locked or covered window paints a guest it had hidden only while unthrottled.
        expect(windowThrottling.mock.calls).toEqual([[false]]);
        // That makes its page read as visible, so the page hears first that it is still hidden.
        expect(mainWebContents.send.mock.calls).toEqual([["desktop:window-hidden-state", true]]);
        expect(mainWebContents.send).toHaveBeenCalledBefore(windowThrottling);
        expect(contents.setBackgroundThrottling.mock.calls).toEqual([[false]]);
        yield* manager.setCaptureDrawn("tab_1", true);
        screenshot.resolve({ data: "" });
        expect(yield* Queue.take(capturing)).toBe(false);
        expect(windowThrottling.mock.calls).toEqual([[false], [true]]);
        expect(mainWebContents.send).toHaveBeenCalledTimes(1);
        expect(contents.setBackgroundThrottling.mock.calls).toEqual([[false], [true]]);
        // Navigating kept the size, so the next change is the next size.
        yield* viewerSize({ width: 1000, height: 700 });
        expect(yield* Queue.take(sizes)).toEqual({ width: 1000, height: 700 });
        yield* host.handleCommandLine(JSON.stringify({ type: "release", ...serverTab }));
        expect(yield* Queue.take(sizes)).toBeNull();
      }).pipe(Effect.provide(managerLayer())),
  );

  effectIt.effect(
    "opens a new-tab link in the background only when the agent's input led to it",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.DesktopBrowserHost;
        const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
        const contents = Object.assign(
          makeTestPreviewWebContents(async () => {
            throw new Error("unused");
          }, 42),
          {
            isDevToolsOpened: () => false,
            getUserAgent: () => "Electron",
            focusedFrame: null,
          },
        );
        fromId.mockReturnValue(contents);
        const manager = yield* PreviewManager.PreviewManager;
        const openLinks = yield* Queue.unbounded<boolean>();
        yield* manager.subscribeOpenLinks(({ background }) =>
          Queue.offer(openLinks, background).pipe(Effect.asVoid),
        );
        const attached = yield* Deferred.make<void>();
        yield* host.events.pipe(
          Stream.runForEach((line) =>
            new TextDecoder().decode(line).includes('"type":"attached"')
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* manager.createTab("tab_1", { serverTab });
        yield* manager.registerWebview("tab_1", 42);
        yield* Deferred.await(attached);
        const openWindow = vi.mocked(contents.setWindowOpenHandler).mock.calls[0]![0];
        const openBlankLink = Effect.suspend(() => {
          openWindow({
            url: "https://example.com/next",
            disposition: "foreground-tab",
          } as Electron.HandlerDetails);
          return Queue.take(openLinks);
        });

        expect(yield* openBlankLink).toBe(false);

        yield* host.handleCommandLine(
          JSON.stringify({
            type: "cdp",
            ...serverTab,
            message: JSON.stringify({
              id: 1,
              method: "Runtime.evaluate",
              params: { expression: "document.querySelector('a').click()" },
              sessionId: "t3-preview-page",
            }),
          }),
        );
        expect(yield* openBlankLink).toBe(true);

        // A person clicking in the guest itself gives it a focused frame.
        Object.assign(contents, { focusedFrame: {} });
        expect(yield* openBlankLink).toBe(false);
      }).pipe(Effect.provide(managerLayer()), Effect.scoped),
  );

  effectIt.effect("reports early and subsequent load failures for the current guest", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.DesktopBrowserHost;
      const serverTab = { threadId: "thread-1", tabId: "server-tab-1" };
      const lines = yield* Queue.unbounded<string>();
      yield* host.events.pipe(
        Stream.runForEach((line) => Queue.offer(lines, new TextDecoder().decode(line))),
        Effect.forkScoped({ startImmediately: true }),
      );
      const makeGuest = (id: number) => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const wc = Object.assign(
          makeTestPreviewWebContents(
            async () => ({
              toJPEG: () => Buffer.from("jpeg"),
              getSize: () => ({ width: 100, height: 80 }),
            }),
            id,
          ),
          {
            isDevToolsOpened: () => false,
            getUserAgent: () => "Electron",
            once: vi.fn(),
            on: (event: string, listener: (...args: unknown[]) => void) => {
              listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            },
          },
        );
        const emit = (event: string, ...args: unknown[]) => {
          for (const listener of listeners.get(event) ?? []) listener(...args);
        };
        return {
          wc,
          emit,
          fail: (url: string) =>
            emit("did-fail-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", url, true),
        };
      };
      const initial = makeGuest(42);
      const replacement = makeGuest(43);
      const manager = yield* PreviewManager.PreviewManager;
      const statuses: PreviewManager.PreviewNavStatus[] = [];
      yield* manager.subscribeStateChanges((_tabId, state) =>
        Effect.sync(() => {
          statuses.push(state.navStatus);
        }),
      );
      yield* manager.createTab("tab_1", { serverTab });
      yield* manager.prepareWebview(initial.wc);
      yield* manager.prepareWebview(replacement.wc);
      initial.fail("https://first.local/");
      initial.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      initial.emit("did-start-loading");
      replacement.fail("https://second.local/");
      const failure = (url: string) => ({
        type: "loadFailed",
        ...serverTab,
        url,
        code: -202,
        description: "ERR_CERT_AUTHORITY_INVALID",
      });

      fromId.mockReturnValue(initial.wc);
      yield* manager.registerWebview("tab_1", 42);
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "attached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual(failure("https://first.local/"));

      fromId.mockReturnValue(replacement.wc);
      yield* manager.registerWebview("tab_1", 43);
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "detached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "attached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual(failure("https://second.local/"));

      // A callback queued by the old guest must not report a failure for its replacement.
      initial.fail("https://stale.local/");
      replacement.fail("https://current.local/");
      expect(JSON.parse(yield* Queue.take(lines))).toEqual(failure("https://current.local/"));
      expect(statuses).not.toContainEqual(expect.objectContaining({ url: "https://stale.local/" }));

      const retried = makeGuest(44);
      yield* manager.prepareWebview(retried.wc);
      retried.fail("https://retry.local/");
      retried.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      fromId.mockReturnValue(retried.wc);
      yield* manager.registerWebview("tab_1", 44);
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "detached", ...serverTab });
      expect(JSON.parse(yield* Queue.take(lines))).toEqual({ type: "attached", ...serverTab });
      expect(statuses.at(-1)?.kind).toBe("Success");
    }).pipe(Effect.provide(managerLayer())),
  );

  effectIt.effect("grants each concurrent preview recording its own tab frame", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const firstJpeg = Buffer.from("first-recording-frame");
        const secondJpeg = Buffer.from("second-recording-frame");
        const firstCapturePage = vi.fn(async () => ({
          toJPEG: () => firstJpeg,
          getSize: () => ({ width: 800, height: 600 }),
        }));
        const secondCapturePage = vi.fn(async () => ({
          toJPEG: () => secondJpeg,
          getSize: () => ({ width: 390, height: 844 }),
        }));
        const firstSendCommand = vi.fn(async () => undefined);
        const secondSendCommand = vi.fn(async () => undefined);
        const host = makeTestHostWebContents();
        const makeWebContents = (
          id: number,
          capturePage: typeof firstCapturePage,
          sendCommand: typeof firstSendCommand,
        ) =>
          ({
            id,
            mainFrame: { routingId: id },
            hostWebContents: host,
            executeJavaScript: vi.fn(async () =>
              id === 41 ? { width: 800, height: 600 } : { width: 390, height: 844 },
            ),
            isDestroyed: () => false,
            getType: () => "webview",
            getURL: () => `https://example.com/${id}`,
            getTitle: () => `Example ${id}`,
            isLoadingMainFrame: () => false,
            getZoomFactor: () => 1,
            setZoomFactor: vi.fn(),
            setAudioMuted: vi.fn(),
            setBackgroundThrottling: vi.fn(),
            isCurrentlyAudible: () => false,
            on: vi.fn(),
            off: vi.fn(),
            ipc: { on: vi.fn(), off: vi.fn() },
            send: webviewSend,
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setIgnoreMenuShortcuts: vi.fn(),
            setWindowOpenHandler: vi.fn(),
            debugger: {
              isAttached: () => false,
              attach: vi.fn(),
              sendCommand,
              on: vi.fn(),
              off: vi.fn(),
            },
            capturePage,
          }) as never;
        const webContentsById = new Map([
          [41, makeWebContents(41, firstCapturePage, firstSendCommand)],
          [42, makeWebContents(42, secondCapturePage, secondSendCommand)],
        ]);
        fromId.mockImplementation((id) =>
          id === undefined ? null : (webContentsById.get(id) ?? null),
        );
        yield* manager.createTab("tab_1");
        yield* manager.createTab("tab_2");
        yield* manager.registerWebview("tab_1", 41);
        yield* manager.registerWebview("tab_2", 42);

        const grants: Array<{ video?: unknown }> = [];
        const takeGrant = () =>
          host.displayMediaHandler()?.({ frame: host.mainFrame }, (value) => {
            grants.push(value);
          });

        yield* manager.startRecording("tab_1");
        takeGrant();
        yield* manager.startRecording("tab_2");
        takeGrant();
        expect(grants).toEqual([{ video: { routingId: 41 } }, { video: { routingId: 42 } }]);

        expect(firstCapturePage).toHaveBeenCalledOnce();
        expect(secondCapturePage).toHaveBeenCalledOnce();
        expect(firstSendCommand).not.toHaveBeenCalledWith(
          "Page.startScreencast",
          expect.anything(),
        );
        expect(secondSendCommand).not.toHaveBeenCalledWith(
          "Page.startScreencast",
          expect.anything(),
        );

        yield* Effect.all([manager.stopRecording("tab_1"), manager.stopRecording("tab_2")], {
          concurrency: 2,
          discard: true,
        });
      }),
    ),
  );

  effectIt.effect("only lets the host frame that armed a recording claim its stream", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const { grants, takeGrant } = yield* setupRecordingRaceTabs(manager);

        yield* manager.startRecording("tab_race_a");
        takeGrant({ frameTreeNodeId: 999 });
        takeGrant();

        expect(grants).toEqual([{}, { video: { routingId: 41 } }]);
        yield* manager.stopRecording("tab_race_a");
      }),
    ),
  );

  effectIt.effect(
    "publishes human ownership only on transitions while retaining every recording press",
    () =>
      withManager((manager) =>
        Effect.gen(function* () {
          let humanInput: ((input: unknown) => void) | undefined;
          const contents = makeTestPreviewWebContents(async () => ({
            toJPEG: () => Buffer.from("frame"),
            getSize: () => ({ width: 800, height: 600 }),
          }));
          contents.ipc.on = (channel, callback) => {
            if (channel === "preview:human-input")
              humanInput = (input) => callback({} as Electron.IpcMainEvent, input);
            return contents.ipc;
          };
          fromId.mockReturnValue(contents);
          yield* manager.createTab("tab_human");
          yield* manager.registerWebview("tab_human", 42);
          yield* manager.startRecording("tab_human", {
            showKeyPresses: true,
            showMousePresses: true,
          });
          const controllers: string[] = [];
          const feedback = yield* Queue.unbounded<void>();
          webviewSend.mockImplementation((channel) => {
            if (channel === "preview:recording-controller") Queue.offerUnsafe(feedback, undefined);
          });
          yield* manager.subscribeStateChanges((_tabId, state) =>
            Effect.sync(() => {
              controllers.push(state.controller);
            }),
          );
          for (const press of [
            { kind: "pointer", x: 10, y: 20, button: 0 },
            { kind: "pointer", x: 30, y: 40, button: 0 },
            { kind: "key", key: "a", code: "KeyA" },
          ]) {
            humanInput?.(press);
            yield* Queue.take(feedback);
          }
          expect(controllers).toEqual(["human"]);
          expect(
            webviewSend.mock.calls.filter(
              ([channel]) => channel === "preview:recording-controller",
            ),
          ).toEqual([
            ["preview:recording-controller", "human", { x: 10, y: 20 }],
            ["preview:recording-controller", "human", { x: 30, y: 40 }],
            ["preview:recording-controller", "human", undefined],
          ]);
          yield* TestClock.adjust(750);
          expect(controllers).toEqual(["human", "none"]);
        }),
      ),
  );

  effectIt.effect("keeps human ownership until the last input's idle deadline", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        let humanInput: ((input: unknown) => void) | undefined;
        const contents = makeTestPreviewWebContents(async () => ({
          toJPEG: () => Buffer.from("frame"),
          getSize: () => ({ width: 800, height: 600 }),
        }));
        contents.ipc.on = (channel, callback) => {
          if (channel === "preview:human-input")
            humanInput = (input) => callback({} as Electron.IpcMainEvent, input);
          return contents.ipc;
        };
        fromId.mockReturnValue(contents);
        yield* manager.createTab("tab_idle");
        yield* manager.registerWebview("tab_idle", 42);
        const controllers: string[] = [];
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.sync(() => {
            controllers.push(state.controller);
          }),
        );
        const press = () => humanInput?.({ kind: "key", key: "a", code: "KeyA" });
        press();
        yield* TestClock.adjust(500);
        press();
        yield* TestClock.adjust(749);
        expect(controllers).toEqual(["human"]);
        yield* TestClock.adjust(1);
        expect(controllers).toEqual(["human", "none"]);

        press();
        yield* TestClock.adjust(500);
        const staleInput = humanInput;
        const replacement = makeTestPreviewWebContents(
          async () => ({
            toJPEG: () => Buffer.from("frame"),
            getSize: () => ({ width: 800, height: 600 }),
          }),
          43,
        );
        replacement.ipc.on = contents.ipc.on;
        contents.isDestroyed = () => true;
        fromId.mockImplementation((id) => (id === 43 ? replacement : null));
        yield* manager.registerWebview("tab_idle", 43);
        expect(controllers.at(-1)).toBe("none");
        const count = controllers.length;
        staleInput?.({ kind: "key", key: "b", code: "KeyB" });
        yield* TestClock.adjust(750);
        expect(controllers).toHaveLength(count);
      }),
    ),
  );

  effectIt.effect("gates recording decorations and isolates failed subscribers", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const callbacks = new Map<
          string,
          (event: unknown, input: unknown) => Fiber.Fiber<void, never> | undefined
        >();
        const contents = Object.assign(
          makeTestPreviewWebContents(async () => ({
            toJPEG: () => Buffer.from("frame"),
            getSize: () => ({ width: 800, height: 600 }),
          })),
          {
            ipc: {
              on: (
                channel: string,
                callback: (event: unknown, input: unknown) => Fiber.Fiber<void, never> | undefined,
              ) => callbacks.set(channel, callback),
              off: vi.fn(),
            },
          },
        );
        fromId.mockReturnValue(contents as never);
        yield* manager.createTab("tab_recording_input");
        yield* manager.registerWebview("tab_recording_input", 42);
        const received: DesktopPreviewRecordingInputEvent[] = [];
        yield* manager.subscribeRecordingInputs(() => Effect.die("renderer unavailable"));
        yield* manager.subscribeRecordingInputs((event) =>
          Effect.sync(() => {
            received.push(event);
          }),
        );
        const send = (input: unknown) =>
          Effect.gen(function* () {
            const fiber = callbacks.get("preview:recording-input")?.(null, input);
            if (fiber) yield* Fiber.join(fiber);
          });
        const key = { type: "key", label: "⌘C", held: true, width: 800 };
        const pointer = {
          type: "pointer",
          phase: "down",
          x: 120,
          y: 80,
          width: 800,
          height: 600,
        };
        yield* send(key);
        expect(received).toEqual([]);
        yield* manager.startRecording("tab_recording_input", {
          showKeyPresses: true,
          showMousePresses: false,
        });
        yield* send(key);
        yield* send(pointer);
        yield* send({ ...key, width: 0 });
        expect(received).toEqual([{ tabId: "tab_recording_input", input: key }]);
        yield* manager.stopRecording("tab_recording_input");
        yield* send(key);
        expect(received).toHaveLength(1);
        yield* manager.startRecording("tab_recording_input", {
          showKeyPresses: false,
          showMousePresses: true,
        });
        yield* send(key);
        yield* send(pointer);
        expect(received.at(-1)).toEqual({ tabId: "tab_recording_input", input: pointer });
        expect(received).toHaveLength(2);
      }),
    ),
  );

  effectIt.effect("closes an initializing picture-in-picture without blocking later opens", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const capturePage = vi.fn(async () => ({
          toJPEG: () => Buffer.from("serialized-preview-frame"),
          getSize: () => ({ width: 1280, height: 720 }),
        }));
        fromId.mockReturnValue(makeTestPreviewWebContents(capturePage));
        const { pictureInPictureWindow: initializingWindow } = makeTestPictureInPictureWindow(
          () => new Promise<void>(() => {}),
        );
        const { pictureInPictureWindow: reopenedWindow } = makeTestPictureInPictureWindow();
        browserWindowConstructor
          .mockImplementationOnce(function () {
            return initializingWindow;
          })
          .mockImplementationOnce(function () {
            return reopenedWindow;
          });
        const states: PreviewManager.PreviewTabState[] = [];
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.sync(() => {
            states.push(state);
          }),
        );
        yield* manager.createTab("tab_concurrent_pip");
        yield* manager.registerWebview("tab_concurrent_pip", 42);

        const firstOpen = yield* manager
          .openPictureInPicture("tab_concurrent_pip")
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const secondOpen = yield* manager
          .openPictureInPicture("tab_concurrent_pip")
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const close = yield* manager
          .closePictureInPicture("tab_concurrent_pip")
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        expect(browserWindowConstructor).toHaveBeenCalledOnce();
        expect(initializingWindow.loadURL).toHaveBeenCalledOnce();
        expect(initializingWindow.close).toHaveBeenCalledOnce();
        const [firstOpenExit, secondOpenExit] = yield* Effect.all([
          Fiber.await(firstOpen),
          Fiber.await(secondOpen),
        ]);
        yield* Fiber.join(close);

        expect(Exit.hasInterrupts(firstOpenExit)).toBe(true);
        expect(Exit.hasInterrupts(secondOpenExit)).toBe(true);
        expect(initializingWindow.showInactive).not.toHaveBeenCalled();
        expect(capturePage).not.toHaveBeenCalled();
        expect(states.at(-1)?.pictureInPicture).toBe(false);

        yield* manager.openPictureInPicture("tab_concurrent_pip");

        expect(browserWindowConstructor).toHaveBeenCalledTimes(2);
        expect(reopenedWindow.showInactive).toHaveBeenCalledOnce();
        expect(capturePage).toHaveBeenCalledOnce();
        expect(states.at(-1)?.pictureInPicture).toBe(true);

        yield* manager.closePictureInPicture("tab_concurrent_pip");

        expect(browserWindowConstructor).toHaveBeenCalledTimes(2);
        expect(reopenedWindow.close).toHaveBeenCalledOnce();
        expect(states.at(-1)?.pictureInPicture).toBe(false);
        const capturesAfterClose = capturePage.mock.calls.length;
        yield* TestClock.adjust(200);
        expect(capturePage).toHaveBeenCalledTimes(capturesAfterClose);
      }),
    ),
  );

  effectIt.effect("keeps element picking active during subframe navigation", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const listeners = new Map<string, (...args: unknown[]) => void>();
        fromId.mockReturnValue({
          id: 42,
          isDestroyed: () => false,
          getType: () => "webview",
          getURL: () => "https://example.com",
          getTitle: () => "Example",
          isLoadingMainFrame: () => false,
          isFocused: () => true,
          getZoomFactor: () => 1,
          setZoomFactor: vi.fn(),
          setAudioMuted: vi.fn(),
          isCurrentlyAudible: () => false,
          on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
            listeners.set(event, listener);
          }),
          once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
            listeners.set(event, (...args) => {
              listeners.delete(event);
              listener(...args);
            });
          }),
          off: vi.fn(),
          ipc: { on: vi.fn(), off: vi.fn(), removeListener: vi.fn() },
          send: webviewSend,
          navigationHistory: { canGoBack: () => false, canGoForward: () => false },
          setIgnoreMenuShortcuts: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          debugger: {
            isAttached: () => false,
            attach: vi.fn(),
            sendCommand: vi.fn(async () => undefined),
            on: vi.fn(),
            off: vi.fn(),
          },
        } as never);

        yield* manager.createTab("tab_1");
        yield* manager.registerWebview("tab_1", 42);
        const pick = yield* manager.pickElement("tab_1").pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        listeners.get("did-start-navigation")?.({
          url: "about:blank",
          isSameDocument: false,
          isMainFrame: false,
          frame: null,
        });
        yield* Effect.yieldNow;
        expect(pick.pollUnsafe()).toBeUndefined();

        listeners.get("did-start-navigation")?.({
          url: "https://example.com/next",
          isSameDocument: false,
          isMainFrame: true,
          frame: null,
        });
        yield* Effect.yieldNow;
        expect(pick.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(pick)).toBeNull();
      }),
    ),
  );

  effectIt.effect("keeps an annotation open across a same-document navigation", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const guest = new NodeEvents.EventEmitter();
        const ipc = new NodeEvents.EventEmitter();
        const started = yield* Deferred.make<void>();
        const capturePage = async () => ({
          ...makeStillImage(),
          getSize: () => ({ width: 0, height: 0 }),
        });
        fromId.mockReturnValue(
          Object.assign(makeTestPreviewWebContents(capturePage), {
            on: guest.on.bind(guest),
            once: guest.once.bind(guest),
            off: guest.off.bind(guest),
            ipc,
            isFocused: () => true,
            send: (channel: string) => {
              if (channel === START_PICK_CHANNEL) Deferred.doneUnsafe(started, Effect.void);
            },
          }),
        );
        yield* manager.createTab("tab_1");
        yield* manager.registerWebview("tab_1", 42);
        const pick = yield* manager.pickElement("tab_1").pipe(Effect.forkChild);
        yield* Deferred.await(started);

        const url = "https://example.com/#details";
        guest.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: true });
        yield* Effect.yieldNow;
        expect(pick.pollUnsafe()).toBeUndefined();

        const rect = { x: 10, y: 10, width: 100, height: 80 };
        ipc.emit(
          ELEMENT_PICKED_CHANNEL,
          {},
          {
            id: "annotation_1",
            pageUrl: url,
            pageTitle: "Example",
            comment: "Check this section",
            elements: [],
            regions: [{ id: "region_1", rect }],
            strokes: [],
            styleChanges: [],
            screenshot: null,
            createdAt: "2026-09-05T00:00:00.000Z",
          } satisfies PreviewAnnotationPayload,
          rect,
          "attach",
        );
        expect((yield* Fiber.join(pick))?.annotation.comment).toBe("Check this section");
      }),
    ),
  );

  effectIt.effect("keeps annotation send grants isolated and updates an active pick", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        const picked = new Map<number, (event: unknown, ...args: unknown[]) => void>();
        const capturePage = vi.fn(async () => ({
          toBitmap: () => Buffer.alloc(0),
          toJPEG: () => Buffer.from("annotation"),
          toDataURL: () => "data:image/png;base64,YW5ub3RhdGlvbg==",
          getSize: () => ({ width: 10, height: 10 }),
        }));
        const guests = new Map(
          [42, 43, 44].map(
            (id) =>
              [
                id,
                Object.assign(makeTestPreviewWebContents(capturePage, id), {
                  isFocused: () => true,
                  once: vi.fn(),
                  ipc: {
                    on: vi.fn(
                      (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
                        if (channel === "preview:element-picked") picked.set(id, listener);
                      },
                    ),
                    off: vi.fn(),
                    removeListener: vi.fn(),
                  },
                }),
              ] as const,
          ),
        );
        fromId.mockImplementation((id) => (id === undefined ? null : (guests.get(id) ?? null)));
        yield* manager.createTab("tab_a");
        yield* manager.createTab("tab_b");
        yield* manager.registerWebview("tab_a", 42);
        yield* manager.registerWebview("tab_b", 43);
        yield* manager.setAnnotationSendEnabled("tab_a", true);
        const annotation = {
          id: "annotation-scopes",
          pageUrl: "https://example.com",
          pageTitle: "Example",
          comment: "Tighten this spacing",
          elements: [],
          regions: [],
          strokes: [],
          styleChanges: [],
          screenshot: null,
          createdAt: "2026-09-05T00:00:00.000Z",
        };
        for (const [tabId, id, nextGrant, expected] of [
          ["tab_b", 43, undefined, "attach"],
          ["tab_a", 42, false, "attach"],
          ["tab_a", 42, true, "send"],
        ] as const) {
          const pick = yield* manager.pickElement(tabId).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          if (nextGrant !== undefined) {
            yield* manager.setAnnotationSendEnabled(tabId, nextGrant);
          }
          picked.get(id)?.({}, annotation, null, "send");
          const result = yield* Fiber.join(pick);
          expect(result?.annotation.id).toBe(annotation.id);
          expect(result?.submission).toBe(expected);
        }
        yield* manager.registerWebview("tab_a", 44);
        const replacementPick = yield* manager.pickElement("tab_a").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        picked.get(44)?.({}, annotation, null, "send");
        expect((yield* Fiber.join(replacementPick))?.submission).toBe("send");
        yield* manager.closeTab("tab_a");
        yield* manager.createTab("tab_a");
        yield* manager.registerWebview("tab_a", 44);
        const reopenedPick = yield* manager.pickElement("tab_a").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        picked.get(44)?.({}, annotation, null, "send");
        expect((yield* Fiber.join(reopenedPick))?.submission).toBe("attach");
      }),
    ),
  );

  describe("annotation screenshots", () => {
    const captureAnnotation = (
      cropRect: PreviewAnnotationRect | null,
      targets: Partial<Pick<PreviewAnnotationPayload, "elements" | "regions" | "strokes">> = {},
      emptyImage?: "viewport" | "crop",
    ) =>
      withManager((manager) =>
        Effect.gen(function* () {
          let onPicked: ((event: unknown, ...args: unknown[]) => void) | undefined;
          const crop = vi.fn((rect: Electron.Rectangle) => ({
            isEmpty: () => emptyImage === "crop",
            getSize: () =>
              emptyImage === "crop"
                ? { width: 0, height: 0 }
                : { width: rect.width, height: rect.height },
            toDataURL: () => (emptyImage === "crop" ? "data:," : "data:image/png;base64,cropped"),
          }));
          const capturePage = vi.fn(async () => ({
            isEmpty: () => emptyImage === "viewport",
            getSize: () =>
              emptyImage === "viewport" ? { width: 0, height: 0 } : { width: 2000, height: 1200 },
            toBitmap: () => Buffer.alloc(0),
            toJPEG: () => Buffer.from("unused"),
            toDataURL: () => (emptyImage === "viewport" ? "data:," : "data:image/png;base64,full"),
            crop,
          }));
          fromId.mockReturnValue(
            Object.assign(makeTestPreviewWebContents(capturePage), {
              isFocused: () => true,
              once: vi.fn(),
              ipc: {
                on: vi.fn((channel: string, listener: typeof onPicked) => {
                  if (channel === "preview:element-picked") onPicked = listener;
                }),
                off: vi.fn(),
                removeListener: vi.fn(),
              },
            }),
          );

          yield* manager.createTab("tab_1");
          yield* manager.registerWebview("tab_1", 42);
          const pick = yield* manager.pickElement("tab_1").pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          onPicked?.(
            {},
            {
              id: "annotation_1",
              pageUrl: "https://example.com",
              pageTitle: "Example",
              comment: "Tighten this spacing",
              elements: [],
              regions: [],
              strokes: [],
              ...targets,
              styleChanges: [],
              screenshot: null,
              createdAt: "2026-06-11T00:00:00.000Z",
            },
            cropRect,
            "attach",
            2,
          );

          const result = yield* Fiber.join(pick);
          expect(capturePage).toHaveBeenLastCalledWith();
          expect(result?.annotation.comment).toBe("Tighten this spacing");
          expect(result?.submission).toBe("attach");
          return { result, crop };
        }),
      );

    effectIt.effect("clips a partially visible selection to the captured viewport", () =>
      Effect.gen(function* () {
        const { result, crop } = yield* captureAnnotation(
          { x: -40, y: 570, width: 240, height: 110 },
          { regions: [{ id: "region_1", rect: { x: -20, y: 590, width: 200, height: 70 } }] },
        );
        expect(crop).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 1140, width: 400, height: 60 });
        expect(result?.screenshotFailed).toBeUndefined();
        expect(result?.annotation.screenshot).toMatchObject({
          dataUrl: "data:image/png;base64,cropped",
          width: 400,
          height: 60,
        });
      }),
    );

    effectIt.effect.each([
      {
        name: "an offscreen crop without individual target bounds",
        cropRect: { x: 1010, y: 40, width: 100, height: 70 },
        regions: [],
      },
      {
        name: "padding overlapping the viewport while its target is offscreen",
        cropRect: { x: 40, y: -100, width: 240, height: 110 },
        regions: [{ id: "region_1", rect: { x: 60, y: -80, width: 200, height: 70 } }],
      },
    ])("does not attach $name", ({ cropRect, regions }) =>
      Effect.gen(function* () {
        const { result, crop } = yield* captureAnnotation(cropRect, { regions });
        expect(crop).not.toHaveBeenCalled();
        expect(result?.annotation.screenshot).toBeNull();
        expect(result?.screenshotFailed).toBe(true);
      }),
    );

    effectIt.effect("attaches the crop when a throttled guest draws no frames", () =>
      withManager((manager) =>
        Effect.gen(function* () {
          let onPicked: ((event: unknown, ...args: unknown[]) => void) | undefined;
          let throttled = true;
          const image = {
            isEmpty: () => false,
            getSize: () => ({ width: 2000, height: 1200 }),
            toBitmap: () => Buffer.alloc(0),
            toPNG: () => Buffer.from("unused"),
            toJPEG: () => Buffer.from("unused"),
            toDataURL: () => "data:image/png;base64,full",
            crop: (rect: Electron.Rectangle) => ({
              isEmpty: () => false,
              getSize: () => ({ width: rect.width, height: rect.height }),
              toDataURL: () => "data:image/png;base64,cropped",
            }),
          };
          const capturePage = vi.fn(() =>
            throttled ? new Promise<typeof image>(() => {}) : Promise.resolve(image),
          );
          const wc = Object.assign(makeTestStillImageWebContents(capturePage), {
            isFocused: () => true,
            once: vi.fn(),
            ipc: {
              on: vi.fn((channel: string, listener: typeof onPicked) => {
                if (channel === "preview:element-picked") onPicked = listener;
              }),
              off: vi.fn(),
              removeListener: vi.fn(),
            },
          });
          wc.setBackgroundThrottling.mockImplementation((enabled) => {
            throttled = enabled;
          });
          fromId.mockReturnValue(wc);

          yield* manager.createTab("tab_1");
          yield* manager.registerWebview("tab_1", 42);
          const pick = yield* manager
            .pickElement("tab_1")
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          onPicked?.(
            {},
            {
              id: "annotation_1",
              pageUrl: "https://example.com",
              pageTitle: "Example",
              comment: "Name this button",
              elements: [],
              regions: [{ id: "region_1", rect: { x: 20, y: 20, width: 100, height: 40 } }],
              strokes: [],
              styleChanges: [],
              screenshot: null,
              createdAt: "2026-06-11T00:00:00.000Z",
            },
            { x: 10, y: 10, width: 120, height: 60 },
            "attach",
            2,
          );
          yield* TestClock.adjust(10_000);

          const result = yield* Fiber.join(pick);
          expect(result?.screenshotFailed).toBeUndefined();
          expect(result?.annotation.screenshot?.dataUrl).toBe("data:image/png;base64,cropped");
          expect(throttled).toBe(true);
        }),
      ),
    );
  });

  describe("readArtifact", () => {
    const withArtifactManager = <A, E>(
      use: (
        manager: PreviewManager.PreviewManager["Service"],
        dir: string,
        fs: FileSystem.FileSystem,
      ) => Effect.Effect<A, E, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>,
      wrapFileSystem: (fs: FileSystem.FileSystem) => FileSystem.FileSystem = (fs) => fs,
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preview-artifacts-test-" });
        return yield* Effect.gen(function* () {
          const manager = yield* PreviewManager.PreviewManager;
          return yield* use(manager, dir, fs);
        }).pipe(
          Effect.provide(
            managerLayer("darwin", {
              directory: `${dir}/artifacts`,
              fileSystem: wrapFileSystem(fs),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

    const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.exit(effect).pipe(
        Effect.map((exit) => {
          expect(Exit.isFailure(exit)).toBe(true);
          return Exit.isFailure(exit)
            ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
            : undefined;
        }),
      );

    effectIt.effect("reads saved screenshots and recordings back by id, repeatedly", () =>
      withArtifactManager((manager) =>
        Effect.gen(function* () {
          const recording = yield* manager.saveRecording(
            "tab_recording",
            "video/webm",
            new Uint8Array([1, 2, 3]),
          );
          const still = yield* setupStill(manager);
          const screenshot = yield* still.capture;

          expect(yield* manager.readArtifact(recording.id, 1024)).toEqual(
            new Uint8Array([1, 2, 3]),
          );
          expect(yield* manager.readArtifact(recording.id, 1024)).toEqual(
            new Uint8Array([1, 2, 3]),
          );
          expect(Buffer.from(yield* manager.readArtifact(screenshot.id, 1024)).toString()).toBe(
            "fresh-png",
          );
          expect(yield* failureOf(manager.readArtifact(recording.path, 1024))).toMatchObject({
            _tag: "PreviewArtifactUnavailableError",
          });
        }),
      ),
    );

    effectIt.effect("refuses a saved capture replaced by a symlink or another file", () =>
      withArtifactManager((manager, dir, fs) =>
        Effect.gen(function* () {
          const outside = `${dir}/outside`;
          yield* fs.makeDirectory(outside);
          // The link points at the saved file itself, so only refusing the link can reject it.
          const linked = yield* manager.saveRecording("tab_a", "video/webm", new Uint8Array([1]));
          yield* fs.rename(linked.path, `${dir}/saved-capture`);
          yield* fs.symlink(`${dir}/saved-capture`, linked.path);
          expect(yield* failureOf(manager.readArtifact(linked.id, 1024))).toMatchObject({
            _tag: "PreviewArtifactUnavailableError",
          });

          const moved = yield* manager.saveRecording("tab_b", "video/webm", new Uint8Array([2]));
          const name = moved.path.slice(moved.path.lastIndexOf("/") + 1);
          yield* fs.writeFileString(`${outside}/${name}`, "secret");
          yield* fs.rename(`${dir}/artifacts`, `${dir}/artifacts-old`);
          yield* fs.symlink(outside, `${dir}/artifacts`);
          expect(yield* failureOf(manager.readArtifact(moved.id, 1024))).toMatchObject({
            _tag: "PreviewArtifactUnavailableError",
          });
        }),
      ),
    );

    effectIt.effect(
      "rejects captures over the requested limit or the app ceiling before reading",
      () =>
        withArtifactManager((manager, _dir, fs) =>
          Effect.gen(function* () {
            const recording = yield* manager.saveRecording(
              "tab_recording",
              "video/webm",
              new Uint8Array(10),
            );
            expect(yield* failureOf(manager.readArtifact(recording.id, 5))).toMatchObject({
              _tag: "PreviewArtifactTooLargeError",
              sizeBytes: 10,
              maxBytes: 5,
            });
            expect(yield* manager.readArtifact(recording.id, 10)).toHaveLength(10);

            yield* fs.truncate(recording.path, 50 * 1024 * 1024 + 1);
            expect(
              yield* failureOf(manager.readArtifact(recording.id, Number.MAX_SAFE_INTEGER)),
            ).toMatchObject({
              _tag: "PreviewArtifactTooLargeError",
              maxBytes: 50 * 1024 * 1024,
            });
          }),
        ),
    );
  });

  effectIt.effect("reveals only files inside the configured browser artifact directory", () =>
    withManager((manager) =>
      Effect.gen(function* () {
        yield* manager.revealArtifact("/tmp/t3/dev/browser-artifacts/browser-screenshot-test.png");

        expect(showItemInFolder).toHaveBeenCalledWith(
          "/tmp/t3/dev/browser-artifacts/browser-screenshot-test.png",
        );
        const exit = yield* Effect.exit(manager.revealArtifact("/tmp/t3/dev/settings.json"));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) return;
        const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
        expect(error).toMatchObject({
          _tag: "PreviewArtifactPathOutsideDirectoryError",
          artifactPath: "/tmp/t3/dev/settings.json",
          artifactDirectory: "/tmp/t3/dev/browser-artifacts",
        });
        expect("cause" in error).toBe(false);
      }),
    ),
  );
});
