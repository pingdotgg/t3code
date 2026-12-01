import * as NodeEvents from "node:events";
import * as NodeVM from "node:vm";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Playwright download mocks perform real file operations outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import {
  type BrowserRecordingFrameRate,
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationLoadError,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
  type PreviewViewportSetting,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import { SessionControl } from "./SessionControl.ts";
import { testChromiumLaunchOptions } from "./testChromium.testkit.ts";

vi.mock("./ServerBrowserContexts.ts", async (importOriginal) => ({
  pagePainting: (await importOriginal<typeof import("./ServerBrowserContexts.ts")>()).pagePainting,
  grantPreviewPermissions: async () => {},
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      if (realContextOverride) return realContextOverride;
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      await contextGate?.promise;
      const context = makeContext(this.onClose);
      const setupFailure = pageSetupFailure;
      if (setupFailure) {
        context.newCDPSession = async () => {
          throw setupFailure;
        };
      }
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async scratchPage() {
      return encoderPageOverride ?? (makeEncoderPage() as unknown as Page);
    }
    async connectDesktopPage(endpoint: string) {
      const context = makeContext(undefined, desktopPageUrl);
      context.page.viewportSize.mockReturnValue(null);
      const browser = { close: vi.fn(async () => {}) };
      desktopConnections.push({ endpoint, context, browser });
      desktopConnectionStarted?.resolve();
      await desktopConnectionGate?.promise;
      return { browser, page: context.page as unknown as Page };
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

function makeFrame() {
  const frame = {
    copy: "",
    detached: false,
    isDetached: () => frame.detached,
    recording: Promise.withResolvers<void>(),
  };
  return frame;
}

const PNG_HEADER = (() => {
  const header = Buffer.alloc(24);
  header.write("IHDR", 12);
  header.writeUInt32BE(1280, 16);
  header.writeUInt32BE(800, 20);
  return header.toString("base64");
})();

const makeJpeg = (width: number, height: number) => {
  const bytes = Buffer.alloc(17);
  bytes.writeUInt16BE(0xffd8, 0);
  bytes.writeUInt16BE(0xffc0, 2);
  bytes.writeUInt16BE(11, 4);
  bytes[6] = 8;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  bytes[11] = 1;
  bytes.writeUInt16BE(0xffd9, 15);
  return bytes.toString("base64");
};

function makeSession(
  frame: ReturnType<typeof makeFrame> | undefined,
  viewport: { width: number; height: number },
) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, callback: (...args: unknown[]) => void) => events.on(name, callback)),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Fetch.enable" && initialAuthChallenge) {
        events.emit("Fetch.authRequired", initialAuthChallenge);
      }
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        if ((input as { format: string }).format === "jpeg" && heldStill) await heldStill();
        // A snapshot sizes its screenshot from the PNG header; viewers get JPEG frames as-is.
        return { data: (input as { format: string }).format === "png" ? PNG_HEADER : "ZnJhbWU=" };
      }
      // Snapshots shrink their screenshot in the page; the header stands in for the result.
      if (method === "Runtime.callFunctionOn") return { result: { value: PNG_HEADER } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const worldContexts: Record<string, number> = {
          "t3-preview-viewport": 9,
          "t3-preview-title": 11,
          "t3-preview": 1,
        };
        return {
          executionContextId: worldContexts[(input as { worldName: string }).worldName] ?? 7,
        };
      }
      // A title watch answers at once and reports a change through its binding.
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return { result: { type: "undefined" } };
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 1) {
        return { result: { value: [] } };
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") frame?.recording.resolve();
      // The recorder drops its last copy on every copy or cut key it sees.
      if (
        method === "Input.dispatchKeyEvent" &&
        ["copy", "cut"].includes((input as { commands?: Array<string> }).commands?.[0] ?? "")
      ) {
        if (focusedFrame) focusedFrame.copy = keyCopy;
        else pageCopy = keyCopy;
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
        const value = frame ? frame.copy : pageCopy;
        if (frame) frame.copy = "";
        else pageCopy = "";
        return { result: { value } };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 9)
        return desktopSizeAnswer?.() ?? { result: { value: { ...viewport } } };
      return { result: { value: "evaluated" } };
    }),
  };
}

function fileChooserElement(accept: string) {
  return {
    getAttribute: async () => accept,
    evaluate: (probe: (element: { ownerDocument: unknown }) => boolean) =>
      Promise.resolve(
        probe({
          ownerDocument: (globalThis as typeof globalThis & { document?: unknown }).document,
        }),
      ),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void, initialUrl = "about:blank") {
  const events = new NodeEvents.EventEmitter();
  const nativeFileChooser = vi.fn();
  const setChooserFiles = vi.fn(async (_files: unknown) => {});
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = initialUrl;
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  const cssViewport = { width: 1920, height: 1080 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    nativeFileChooser,
    setChooserFiles,
    openFileChooser: () => {
      if (
        !events.emit("filechooser", {
          isMultiple: () => false,
          element: () => fileChooserElement(".csv"),
          setFiles: setChooserFiles,
        })
      ) {
        nativeFileChooser();
      }
    },
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    commit: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => "test page"),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string, _options?: { timeout?: number; waitUntil?: string }) => {
      const pending = initialNavigation;
      initialNavigation = null;
      await pending?.();
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async (_state?: string, _options?: { timeout?: number }) => {}),
    evaluate: vi.fn(async () => ({
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn((): unknown => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    // Models Playwright: unload handlers always run, but `beforeunload` only with
    // `runBeforeUnload`, and a guarding page stays open behind a `beforeunload` dialog.
    beforeUnload: "none" as "none" | "listen" | "guard",
    unloadEvents: [] as string[],
    beforeUnloadDialog: null as null | {
      accept: ReturnType<typeof vi.fn>;
      dismiss: ReturnType<typeof vi.fn>;
    },
    // Set to hold the page open after `beforeunload` until resolved, as Playwright's
    // `runBeforeUnload` close resolves before the page actually closes.
    unloadGate: null as PromiseWithResolvers<void> | null,
    removed: false,
    pagehideBinding: null as (() => void) | null,
    pagehideWatched: Promise.withResolvers<void>(),
    close: vi.fn(async (options?: { runBeforeUnload?: boolean }) => {
      if (closed) return;
      const finish = () => {
        if (closed || page.removed) return;
        page.unloadEvents.push("pagehide");
        page.pagehideBinding?.();
        page.unloadEvents.push("visibilitychange");
        closed = true;
        events.emit("close");
      };
      if (!options?.runBeforeUnload || page.beforeUnload === "none") return finish();
      page.unloadEvents.push("beforeunload");
      if (page.beforeUnload === "listen" && page.unloadGate) {
        void page.unloadGate.promise.then(finish);
        return;
      }
      if (page.beforeUnload === "listen") return finish();
      const dialog = {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: vi.fn(async () => finish()),
        dismiss: vi.fn(async () => {}),
      };
      page.beforeUnloadDialog = dialog;
      events.emit("dialog", dialog);
    }),
  };
  const context = {
    page,
    sessions,
    cssViewport,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async (target: unknown) => {
      const session = makeSession(
        target === page ? undefined : (target as ReturnType<typeof makeFrame>),
        cssViewport,
      );
      const send = session.send.getMockImplementation()!;
      // A desktop close listens for `pagehide` through a binding on this session.
      session.send.mockImplementation(async (method, input) => {
        const binding = (input as { expression?: string } | undefined)?.expression?.match(
          /pagehide", \(\) => (\w+)\(/,
        )?.[1];
        if (method !== "Runtime.evaluate" || !binding) return send(method, input);
        page.pagehideBinding = () => session.emit("Runtime.bindingCalled", { name: binding });
        page.pagehideWatched.resolve();
        return { result: { type: "undefined" } };
      });
      sessions.push(session);
      return session;
    },
    closing: Promise.withResolvers<void>(),
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      context.closing.resolve();
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

// Runs the real encoder script against fake canvas and MediaRecorder globals.
function makeEncoderPage() {
  let paintedFrame = "";
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage(bitmap: { pixels: string }) {
        paintedFrame = bitmap.pixels;
      },
      fillRect() {},
    }),
    captureStream: (frameRate?: number) => ({
      frameRate,
      getTracks: () => [],
      getVideoTracks: () => [{ requestFrame() {} }],
    }),
  };
  const video = {
    play: async () => {},
    pause() {},
    requestVideoFrameCallback: (callback: () => void) => queueMicrotask(callback),
  };
  class FakeMediaRecorder {
    static isTypeSupported = (type: string) => type === "video/webm";
    mimeType = "video/webm";
    state = "inactive";
    onstart: (() => void) | null = null;
    onstop: (() => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    readonly stream: { frameRate?: number };
    constructor(stream: { frameRate?: number }, options: { videoBitsPerSecond: number }) {
      this.stream = stream;
      encoderStreams.push({
        frameRate: stream.frameRate,
        bitsPerSecond: options.videoBitsPerSecond,
      });
    }
    start() {
      this.state = "recording";
      this.onstart?.();
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([paintedFrame]) });
      this.onstop?.();
    }
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => (tag === "video" ? video : canvas) },
    Path2D: function Path2D() {},
    MediaRecorder: FakeMediaRecorder,
    createImageBitmap: async (blob: Blob) => {
      await decodeGate?.promise;
      return { width: 1280, height: 800, pixels: await blob.text(), close() {} };
    },
    atob,
    btoa,
    Blob,
    performance,
    setInterval,
    clearInterval,
  };
  sandbox.window = sandbox;
  const context = NodeVM.createContext(sandbox);
  return {
    ...makeContext().page,
    evaluate: vi.fn(async (script: string | ((arg: unknown) => unknown), arg?: unknown) =>
      typeof script === "string"
        ? NodeVM.runInContext(script, context)
        : NodeVM.runInContext(`(${script.toString()})`, context)(arg),
    ),
  };
}

const contexts: ReturnType<typeof makeContext>[] = [];
let encoderPageOverride: Page | undefined;
let realContextOverride: BrowserContext | undefined;
const encoderStreams: Array<{ frameRate: number | undefined; bitsPerSecond: number }> = [];
let decodeGate: PromiseWithResolvers<void> | null = null;
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let contextGate: PromiseWithResolvers<void> | null = null;
let heldStill: (() => Promise<void>) | null = null;
let pageCopy = "";
let keyCopy = "";
let focusedFrame: ReturnType<typeof makeFrame> | null = null;
let contextFailure: Error | null = null;
let pageSetupFailure: Error | null = null;
let initialNavigation: (() => Promise<void>) | null = null;
let initialAuthChallenge: typeof basicChallenge | null = null;
let desktopRendersNext = false;
let desktopPageUrl = "about:blank";
let desktopConnectionGate: PromiseWithResolvers<void> | null = null;
let desktopConnectionStarted: PromiseWithResolvers<void> | null = null;
/** Replaces the answer to the desktop page's size reads. */
let desktopSizeAnswer: (() => Promise<Record<string, unknown>>) | null = null;
const desktopDetaches = new NodeEvents.EventEmitter();
let desktopDetachReady = Promise.withResolvers<void>();
let desktopReleased = Promise.withResolvers<void>();
const desktopTabs = new Set<string>();
const desktopRenders = (tabId: string) => {
  if (desktopRendersNext) {
    desktopRendersNext = false;
    desktopTabs.add(tabId);
  }
  return desktopTabs.has(tabId);
};
/** When set, a desktop that has not attached a tab waits for it the way the real channel does. */
let desktopAttachesLate = false;
let desktopAttachWaiting = Promise.withResolvers<void>();
const shownDesktopTabs = new (class extends Set<string> {
  override add(tabId: string) {
    super.add(tabId);
    desktopDetaches.emit("shown", tabId);
    return this;
  }
})();
const releasedDesktopTabs: Array<string> = [];
const desktopViewerSizes: Array<string | null> = [];
const desktopViewerSizeOffers = new NodeEvents.EventEmitter();
const desktopLoadFailures = new Map<string, PreviewAutomationLoadError>();
const desktopTurns = new NodeEvents.EventEmitter();
const desktopConnections: Array<{
  endpoint: string;
  context: ReturnType<typeof makeContext>;
  browser: { close: ReturnType<typeof vi.fn> };
}> = [];
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const dependencies = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
  Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
    available: true,
    awaitAttached: (key, timeout) =>
      !desktopAttachesLate || desktopRenders(key.tabId)
        ? Effect.sync(() => desktopRenders(key.tabId))
        : Effect.raceFirst(
            Stream.callback<string>((queue) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const onAttach = (attached: { tabId: string }) =>
                    Queue.offerUnsafe(queue, attached.tabId);
                  desktopDetaches.on("attach", onAttach);
                  return onAttach;
                }),
                (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
              ),
            ).pipe(
              Stream.filter((tabId) => tabId === key.tabId),
              Stream.runHead,
              Effect.as(true),
            ),
            Effect.sync(() => desktopAttachWaiting.resolve()).pipe(
              Effect.andThen(Effect.sleep(timeout)),
              Effect.as(false),
            ),
          ),
    detached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onDetach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("detach", onDetach);
          desktopDetachReady.resolve();
          return onDetach;
        }),
        (onDetach) => Effect.sync(() => desktopDetaches.off("detach", onDetach)),
      ),
    ),
    attached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onAttach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("attach", onAttach);
          return onAttach;
        }),
        (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
      ),
    ),
    isAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    isShown: (key) => shownDesktopTabs.has(key.tabId),
    isRecording: () => false,
    awaitShown: (key, timeout) =>
      shownDesktopTabs.has(key.tabId)
        ? Effect.succeed(true)
        : Effect.callback<boolean>((resume) => {
            const onShown = (tabId: string) => {
              if (tabId === key.tabId) resume(Effect.succeed(true));
            };
            desktopDetaches.on("shown", onShown);
            return Effect.sync(() => desktopDetaches.off("shown", onShown));
          }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) })),
    loadFailure: (key) => desktopLoadFailures.get(key.tabId),
    endpoint: (key) =>
      Effect.acquireRelease(Effect.succeed(`ws://desktop/${key.tabId}`), () =>
        Effect.sync(() => {
          releasedDesktopTabs.push(key.tabId);
          desktopDetaches.emit("release", key.tabId);
          desktopReleased.resolve();
        }),
      ),
    pointer: () => Effect.void,
    viewerSize: (_key, size) =>
      Effect.sync(() => {
        desktopViewerSizes.push(size && `${size.width}x${size.height}`);
        desktopViewerSizeOffers.emit("offer");
      }),
    turn: (threadId, active) => Effect.sync(() => desktopTurns.emit("turn", threadId, active)),
  }),
  PreviewAgentActivity.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId };
});
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});
/** Fills a viewer's output with frames; resolves once every one of them is acknowledged. */
const stallViewer = (viewer: ServerBrowser.ServerBrowserViewer) => {
  const output = viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
  const acked = Promise.withResolvers<void>();
  let unacked = 0;
  const ack = Effect.sync(() => {
    if (--unacked === 0) acked.resolve();
  });
  while (Queue.offerUnsafe(output, { _tag: "frame", data: Buffer.alloc(0), ack })) unacked++;
  return Effect.promise(() => acked.promise);
};
const viewportSizes = (items: ReadonlyArray<ServerBrowser.ServerBrowserViewerOutput>) =>
  items.flatMap((item) => (item._tag === "viewport" ? [`${item.width}x${item.height}`] : []));
const openDesktopViewer = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const manager = yield* Manager.PreviewManager;
  desktopRendersNext = true;
  const { tabId } = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
  const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
  const context = desktopConnections[0]!.context;
  const cdp = context.sessions[0]!;
  const resize = (width: number, height: number) => {
    Object.assign(context.cssViewport, { width, height });
    return Effect.promise(() => cdp.emitAsync("Page.frameResized"));
  };
  return { tabId, viewer, context, cdp, resize };
});

beforeEach(() => {
  contexts.length = 0;
  encoderPageOverride = undefined;
  realContextOverride = undefined;
  encoderStreams.length = 0;
  decodeGate = null;
  contextRequests.length = 0;
  contextGate = null;
  heldStill = null;
  contextFailure = null;
  pageSetupFailure = null;
  initialNavigation = null;
  initialAuthChallenge = null;
  pageCopy = "";
  keyCopy = "";
  focusedFrame = null;
  desktopTabs.clear();
  shownDesktopTabs.clear();
  desktopLoadFailures.clear();
  desktopRendersNext = false;
  desktopAttachesLate = false;
  desktopAttachWaiting = Promise.withResolvers<void>();
  desktopPageUrl = "about:blank";
  desktopConnectionGate = null;
  desktopConnectionStarted = null;
  desktopSizeAnswer = null;
  desktopDetachReady = Promise.withResolvers<void>();
  desktopReleased = Promise.withResolvers<void>();
  releasedDesktopTabs.length = 0;
  desktopViewerSizes.length = 0;
  desktopConnections.length = 0;
});

it.effect("tells the desktop once per thread when its agent turns start and end", () =>
  Effect.gen(function* () {
    yield* ServerBrowser.ServerBrowser;
    const activity = yield* PreviewAgentActivity.PreviewAgentActivity;
    const threadId = scope.thread.threadId;
    const turns = yield* Queue.unbounded<readonly [string, boolean]>();
    const record = (id: string, active: boolean) => Queue.offerUnsafe(turns, [id, active]);
    desktopTurns.on("turn", record);
    yield* Effect.addFinalizer(() => Effect.sync(() => desktopTurns.off("turn", record)));
    const endFirst = yield* activity.begin(threadId);
    // An overlapping turn on the same thread neither starts nor ends focus on its own.
    const endSecond = yield* activity.begin(threadId);
    expect(yield* Queue.take(turns)).toEqual([threadId, true]);
    yield* endFirst;
    yield* endFirst;
    expect(yield* activity.active(threadId)).toBe(true);
    yield* endSecond;
    expect(yield* Queue.take(turns)).toEqual([threadId, false]);
    expect(yield* Queue.size(turns)).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("preview_open reports its navigation timeout instead of the request budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      initialNavigation = async () => {
        throw Object.assign(new Error("page.goto: Timeout 15000ms exceeded."), {
          name: "TimeoutError",
        });
      };

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: {
            url: "http://localhost:1337/",
            reuseExistingTab: false,
            show: false,
          },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
        timeoutMs: 15_000,
      });
      expect(error.message).toBe("Preview automation open timed out after 15000ms.");
      // The failed open returned no tabId, so its tab must not linger and block later opens.
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
      expect(contexts[1]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "an initial download stays available after preview_open reports the navigation error",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const released = Promise.withResolvers<void>();
        initialNavigation = async () => {
          contexts[1]!.page.emit("download", {
            failure: async () => null,
            delete: async () => released.resolve(),
            saveAs: (path: string) => NodeFSP.writeFile(path, "a,b"),
            suggestedFilename: () => "report.csv",
            url: () => "http://localhost:1337/report.csv",
          });
          throw new Error("page.goto: Download is starting");
        };
        const error = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              url: "http://localhost:1337/report.csv",
              reuseExistingTab: false,
              open: false,
            },
          })
          .pipe(Effect.flip);
        expect(error.message).toContain("Download is starting");
        yield* Effect.promise(() => released.promise);
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        expect(sessions).toHaveLength(2);
        const downloadTabId = PreviewTabId.make(sessions.find((tab) => tab.tabId !== tabId)!.tabId);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: downloadTabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([
          expect.objectContaining({ fileName: "report.csv", sizeBytes: 3 }),
        ]);
        expect(
          yield* (yield* FileSystem.FileSystem).readFileString(status.downloads![0]!.path),
        ).toBe("a,b");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { renderer: "idle", title: "Heavy page" },
  { renderer: "busy", title: null },
])(
  "navigate returns the committed page while its load event is still pending ($renderer renderer)",
  ({ renderer, title }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const titleRequested = Promise.withResolvers<void>();
        // A busy main thread never answers title(); drive its native deadline explicitly.
        page.title.mockImplementation(() => {
          titleRequested.resolve();
          return renderer === "busy"
            ? new Promise<string>(() => {})
            : Promise.resolve("Heavy page");
        });
        const heavy = "http://localhost:5173/heavy";
        const timedOut = (method: string, timeout: number | undefined) =>
          Object.assign(new Error(`${method}: Timeout ${timeout}ms exceeded.`), {
            name: "TimeoutError",
          });
        // The document commits and parses, but a stalled subresource holds back `load`.
        page.goto.mockImplementation(async (next, options) => {
          page.commit(next);
          page.emit("request", {
            url: () => next,
            isNavigationRequest: () => true,
            frame: () => page,
          });
          if (options?.waitUntil === "load") throw timedOut("page.goto", options.timeout);
        });
        page.waitForLoadState.mockImplementation(async (state, options) => {
          if (state === undefined || state === "load") {
            throw timedOut("page.waitForLoadState", options?.timeout);
          }
        });

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: heavy, timeoutMs: 4_000 },
          })
          .pipe(Effect.forkScoped);
        const titleRead = yield* Effect.raceFirst(
          Effect.promise(() => titleRequested.promise).pipe(Effect.as(true)),
          Fiber.await(result).pipe(Effect.as(false)),
        );
        if (titleRead && renderer === "busy") {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
        }
        const status = yield* Fiber.join(result);

        expect(status).toMatchObject({ url: heavy, title, loading: true });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.effect("a desktop status answers with the last viewport while the renderer cannot measure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/", reuseExistingTab: false, show: false },
      });
      const measuring = Promise.withResolvers<void>();
      desktopSizeAnswer = () => {
        measuring.resolve();
        return new Promise(() => {});
      };
      // A resize makes the next status measure again.
      yield* Effect.promise(() =>
        desktopConnections[0]!.context.sessions[0]!.emitAsync("Page.frameResized"),
      );

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId: opened.tabId!,
          operation: "status",
          input: {},
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => measuring.promise);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
      const status = yield* Fiber.join(result);

      expect(status.viewport).toEqual({ width: 1920, height: 1080 });
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.effect.each([
  { name: "an agent navigate", message: null },
  { name: "a viewer navigate", message: { type: "navigate", url: "http://localhost:5173/next" } },
  { name: "a viewer Back", message: { type: "history", delta: -1 } },
  { name: "a viewer Forward", message: { type: "history", delta: 1 } },
  { name: "a viewer Reload", message: { type: "reload" } },
  { name: "a viewer hard reload", message: { type: "reload", ignoreCache: true } },
])("$name stops a page script that never yields before it navigates", ({ message }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = message ? yield* browser.attachViewer(viewerInput(tabId, true)) : null;
      if (viewer) yield* viewer.input({ type: "takeControl" });
      const { page, sessions } = contexts[0]!;
      // As in Chrome: the hung renderer answers nothing, and a terminate reaches it only while
      // no navigation is pending.
      let stopped = false;
      const probed = Promise.withResolvers<void>();
      const navigatedAfterStop: Array<boolean> = [];
      for (const cdp of sessions) {
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (
            method === "Runtime.evaluate" &&
            (input as { expression: string }).expression === "0"
          ) {
            probed.resolve();
            return new Promise(() => {});
          }
          if (method === "Page.getNavigationHistory") {
            return Promise.resolve({
              currentIndex: 1,
              entries: [{ url: "http://localhost:5173/prev" }, { url: "http://localhost:5173/" }],
            });
          }
          if (method === "Runtime.terminateExecution") stopped = true;
          if (method === "Page.reload") navigatedAfterStop.push(stopped);
          return send(method, input);
        });
      }
      const goto = page.goto.getMockImplementation()!;
      page.goto.mockImplementation(async (next, options) => {
        navigatedAfterStop.push(stopped);
        return goto(next, options);
      });
      for (const method of ["goBack", "goForward", "reload"] as const) {
        page[method].mockImplementation(async () => {
          navigatedAfterStop.push(stopped);
        });
      }

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = yield* (
        viewer
          ? viewer.input(message)
          : broker.invoke<PreviewAutomationStatus>({
              scope,
              tabId,
              operation: "navigate",
              input: { url: "http://localhost:5173/next", timeoutMs: 5_000 },
            })
      ).pipe(Effect.forkScoped);
      const probing = yield* Effect.raceFirst(
        Effect.promise(() => probed.promise).pipe(Effect.as(true)),
        Fiber.await(result).pipe(Effect.as(false)),
      );
      if (probing) yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_000));
      yield* Fiber.join(result);

      expect(navigatedAfterStop).toEqual([true]);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.live("navigate fails when the page never commits within its timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.goto.mockImplementation(async () => {
        throw Object.assign(new Error("page.goto: Timeout 4000ms exceeded."), {
          name: "TimeoutError",
        });
      });

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://10.255.255.1/", timeoutMs: 4_000 },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "PreviewAutomationTimeoutError", timeoutMs: 4_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["desktop" as const, undefined])(
  "explicit desktop targets ($0 runtime) fail without creating a server tab",
  (runtime) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const desktop = yield* manager.open({
          threadId: scope.thread.threadId,
          url: "https://example.com/original",
          ...(runtime === undefined ? {} : { runtime }),
        });
        const before = yield* manager.list({ threadId: scope.thread.threadId });
        const error = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId: PreviewTabId.make(desktop.tabId),
            operation: "open",
            input: { url: "https://example.com/replacement", open: true },
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PreviewAutomationExecutionError" });
        expect(error.message).toContain("desktop runtime");
        expect(error.message).toContain("cannot control");
        expect(yield* manager.list({ threadId: scope.thread.threadId })).toEqual(before);
        expect(contexts).toHaveLength(1);
        const reused = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { open: false },
        });
        expect(reused.tabId).toBe(tabId);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a tab the desktop does not draw is marked headless, so the desktop streams it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      desktopRendersNext = true;
      const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const headlessOf = (id: string | null) =>
        sessions.find((session) => session.tabId === id)?.headless;

      expect(headlessOf(tabId)).toBe(true);
      expect(headlessOf(desktopTab.tabId)).toBeUndefined();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a tab the connected desktop never attaches warns that it lacks the desktop profile",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        desktopRendersNext = true;
        const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const headlessTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });

        expect(headlessTab.profileWarning).toContain("no AgentVela window");
        expect(desktopTab.profileWarning).toBeUndefined();

        const events = yield* (yield* Manager.PreviewManager).subscribeEvents;
        contexts[0]!.page.emit("popup", makeContext().page);
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        const popup = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: event.snapshot.tabId,
          operation: "status",
          input: {},
        });
        expect(popup.profileWarning).toContain("no AgentVela window");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a server started without the desktop browser channel marks its tabs headless", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });

      expect(sessions.find((session) => session.tabId === tabId)?.headless).toBe(true);
      expect(status.profileWarning).toBeUndefined();
    }),
  ).pipe(
    // A WSL-only desktop starts its backend without the browser fds.
    Effect.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(DesktopChannel.layer),
        Layer.provideMerge(dependencies),
      ),
    ),
  ),
);

it.effect("an agent's tab the reloaded desktop dropped goes back to the desktop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const threadId = scope.thread.threadId;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: "https://example.com/?t=1", reuseExistingTab: false, open: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      // The renderer reloads on another thread: its webview goes, and it only mounts this
      // thread's tabs again once a preview event for the thread reaches it.
      yield* Effect.promise(() => desktopDetachReady.promise);
      desktopAttachesLate = true;
      desktopTabs.delete(tabId);
      desktopDetaches.emit("detach", { threadId, tabId });
      yield* Effect.promise(() => desktopReleased.promise);
      // It is still reloading when the agent's call arrives, so it misses the first event.
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => desktopAttachWaiting.promise);
        const events = yield* manager.subscribeEvents;
        const nextForThread = Effect.gen(function* () {
          let event = yield* PubSub.take(events);
          while (event.threadId !== threadId) event = yield* PubSub.take(events);
        });
        yield* nextForThread;
        yield* nextForThread;
        desktopTabs.add(tabId);
        desktopDetaches.emit("attach", { threadId, tabId });
      }).pipe(Effect.forkScoped);

      const evaluating = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: "navigator.userAgent" },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.raceFirst(
        Fiber.join(evaluating),
        Effect.promise(() => desktopAttachWaiting.promise).pipe(
          Effect.andThen(TestClock.adjust("10 seconds")),
          Effect.andThen(Fiber.join(evaluating)),
        ),
      );
      const { sessions } = yield* manager.list({ threadId });

      expect(sessions.find((session) => session.tabId === tabId)?.headless).toBeUndefined();
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

// Playwright emulates a light color scheme on every page it attaches to.
it.effect("a desktop tab left on the system appearance clears Playwright's light emulation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { context } = yield* openDesktopViewer;

      expect(context.page.emulateMedia).toHaveBeenCalledWith({ colorScheme: null });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a desktop page that loaded before the server attached reports its loaded title", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      desktopRendersNext = true;
      desktopPageUrl = "https://example.com/loaded";
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { url: desktopPageUrl, reuseExistingTab: false, show: false },
      });
      let event = yield* PubSub.take(events);
      while (event.type !== "navigated" || event.tabId !== opened.tabId) {
        event = yield* PubSub.take(events);
      }

      expect(event.snapshot.navStatus).toEqual({
        _tag: "Success",
        url: "https://example.com/loaded",
        title: "test page",
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["none", "during", "after-fragment", "same-url"])(
  "Stop settles an initial navigation with its request event $0",
  (requestTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const started = Promise.withResolvers<void>();
        const committed = Promise.withResolvers<void>();
        initialNavigation = () => {
          started.resolve();
          return committed.promise;
        };
        yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
        const { tabId } = yield* manager.open({
          threadId: scope.thread.threadId,
          runtime: "server",
          url:
            requestTiming === "after-fragment"
              ? "https://example.com/pending#section"
              : "https://example.com/pending",
        });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* Effect.promise(() => started.promise);
        const page = contexts.at(-1)!.page;
        const request = {
          url: () => "https://example.com/pending",
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_ABORTED" }),
        };
        const cdp = contexts.at(-1)!.sessions.at(-1)!;
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (operation, input) => {
          if (operation === "Page.stopLoading") {
            committed.reject(new Error("net::ERR_ABORTED"));
            if (requestTiming === "during") page.emit("request", request);
          }
          return send(operation, input);
        });
        yield* viewer.input({ type: "stopLoading" });
        const stopped = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(stopped.loading).toBe(false);
        let settled = yield* PubSub.take(events);
        while (
          settled.type !== "navigated" ||
          settled.tabId !== tabId ||
          settled.snapshot.navStatus._tag !== "Idle"
        ) {
          settled = yield* PubSub.take(events);
        }
        const corrected = requestTiming === "same-url";
        using timeout = vi.spyOn(globalThis, "setTimeout");
        if (corrected) {
          page.goto.mockImplementationOnce(async () => {
            page.emit("request", request);
          });
          yield* viewer.input({ type: "navigate", url: request.url() });
        } else if (requestTiming !== "none") {
          if (requestTiming === "after-fragment") page.emit("request", request);
          page.emit("requestfailed", request);
        }
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.loading).toBe(corrected);
        expect(timeout).not.toHaveBeenCalledWith(expect.any(Function), 5_000);
        if (!corrected) {
          const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
          expect(sessions.find((session) => session.tabId === tabId)?.navStatus).toEqual({
            _tag: "Idle",
          });
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    method: "goto" as const,
    message: { type: "navigate", url: "http://10.255.255.1/" },
    abortEvent: "before",
  },
  { method: "goBack" as const, message: { type: "history", delta: -1 }, abortEvent: "before" },
  { method: "goForward" as const, message: { type: "history", delta: 1 }, abortEvent: "before" },
  { method: "reload" as const, message: { type: "reload" }, abortEvent: "after" },
  { method: "reload" as const, message: { type: "reload" }, abortEvent: "none" },
  ...["before", "after", "none"].map((abortEvent) => ({
    method: "goto" as const,
    message: { type: "navigate", url: "http://10.255.255.1/" },
    abortEvent,
    blank: true,
  })),
])("viewer $method Stop settles ($abortEvent, blank=$blank)", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { method, message, abortEvent } = testCase;
      const blank = "blank" in testCase;
      const { browser, broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const started = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const page = contexts[0]!.page;
      if (method === "goBack") {
        for (const cdp of contexts[0]!.sessions) {
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (operation, input) =>
            operation === "Page.getNavigationHistory"
              ? {
                  currentIndex: 1,
                  entries: [
                    { url: "http://localhost:5173/prev" },
                    { url: "http://localhost:5173/" },
                  ],
                }
              : baseSend(operation, input),
          );
        }
      }
      page[method].mockImplementationOnce(() => {
        started.resolve();
        return committed.promise;
      });
      const navigation = yield* viewer.input(message).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      const cdp = contexts[0]!.sessions.at(-1)!;
      const send = cdp.send.getMockImplementation()!;
      const request = {
        url: () => "https://example.com/pending",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      const typed = Promise.withResolvers<void>();
      let cancelled = false;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Input.insertText") typed.resolve();
        if (operation === "Page.stopLoading") {
          cancelled = true;
          committed.reject(new Error("net::ERR_ABORTED"));
          if (abortEvent === "before") page.emit("requestfailed", request);
        }
        return send(operation, input);
      });
      const correction = yield* Effect.gen(function* () {
        if (!blank) yield* viewer.input({ type: "navigate", url: "http://localhost:5173/fixed" });
        yield* viewer.input({ type: "text", text: "hello" });
      }).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      // The text reaches the page while the first navigation is still uncommitted.
      yield* Effect.promise(() => typed.promise);
      expect(page.goto).toHaveBeenLastCalledWith(
        blank ? "http://10.255.255.1/" : "http://localhost:5173/fixed",
        expect.objectContaining({ waitUntil: "commit" }),
      );
      expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
        text: "hello",
      });
      page.emit("request", request);
      let loadingEvent = yield* PubSub.take(events);
      while (
        loadingEvent.type !== "navigated" ||
        loadingEvent.snapshot.navStatus._tag !== "Loading"
      ) {
        loadingEvent = yield* PubSub.take(events);
      }
      const reader = yield* browser.attachViewer(viewerInput(tabId, false));
      yield* reader.input({ type: "stopLoading" });
      expect(cancelled).toBe(false);
      if (abortEvent === "none" && !blank) committed.resolve();
      yield* viewer.input({ type: "stopLoading" });
      expect(cancelled).toBe(true);
      using timeout = vi.spyOn(globalThis, "setTimeout");
      if (abortEvent === "after") page.emit("requestfailed", request);
      expect(timeout).not.toHaveBeenCalledWith(expect.any(Function), 5_000);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
      const expectedStatus = blank ? "Idle" : "Success";
      let settled = yield* PubSub.take(events);
      while (settled.type !== "navigated" || settled.snapshot.navStatus._tag !== expectedStatus) {
        settled = yield* PubSub.take(events);
      }
      if (blank) {
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        expect(sessions.find((session) => session.tabId === tabId)?.navStatus).toEqual({
          _tag: "Idle",
        });
      }
      if (settled.snapshot.navStatus._tag === "Success")
        expect(settled.snapshot.navStatus.url).toBe("http://localhost:5173/fixed");
      expect(page[method]).toHaveBeenCalledTimes(method === "goto" && !blank ? 2 : 1);
      yield* viewer.input({ type: "releaseControl" });
      yield* Fiber.join(navigation);
      yield* Fiber.join(correction);
    }),
  ).pipe(Effect.provide(layer)),
);

// The fake encoder decodes every frame at 1280x800, so 30 fps hits the bitrate floor.
it.effect.each([
  { reports: [], frameRate: 30, bitsPerSecond: 2.5e6 },
  { reports: [30], frameRate: 30, bitsPerSecond: 2.5e6 },
  { reports: [60], frameRate: 60, bitsPerSecond: 1280 * 800 * 60 * 0.05 },
  { reports: [60, undefined], frameRate: 60, bitsPerSecond: 1280 * 800 * 60 * 0.05 },
  { reports: [60, 30], frameRate: 30, bitsPerSecond: 2.5e6 },
] satisfies ReadonlyArray<{
  reports: ReadonlyArray<BrowserRecordingFrameRate | undefined>;
  frameRate: number;
  bitsPerSecond: number;
}>)(
  "agent recordings encode at the last reported frame rate ($reports)",
  ({ reports, frameRate, bitsPerSecond }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const reportProfiles = yield* browser.profileReporter;
        for (const recordingFrameRate of reports) {
          yield* reportProfiles({
            profiles: [],
            defaultProfileId: "default",
            ...(recordingFrameRate === undefined ? {} : { recordingFrameRate }),
          });
        }
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
        expect(encoderStreams).toEqual([{ frameRate, bitsPerSecond }]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("viewer Back does not return to the tab's initial about:blank", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const { page, sessions } = contexts[0]!;
      let firstEntryUrl = "about:blank";
      for (const cdp of sessions) {
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) =>
          method === "Page.getNavigationHistory"
            ? {
                currentIndex: 1,
                entries: [{ url: firstEntryUrl }, { url: "http://localhost:5173/" }],
              }
            : send(method, input),
        );
      }

      yield* viewer.input({ type: "history", delta: -1 });
      expect(page.goBack).not.toHaveBeenCalled();

      firstEntryUrl = "http://localhost:5173/start";
      yield* viewer.input({ type: "history", delta: -1 });
      expect(page.goBack).toHaveBeenCalledOnce();
      yield* viewer.input({ type: "releaseControl" });
    }),
  ).pipe(Effect.provide(layer)),
);

// Chrome stops sending screencast frames while too many are unacked.
it.effect("recordings ack screencast frames without waiting for the encoder to decode them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
      const session = contexts[0]!.sessions.find((candidate) =>
        candidate.send.mock.calls.some(([method]) => method === "Page.startScreencast"),
      )!;
      const gate = Promise.withResolvers<void>();
      decodeGate = gate;
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
      for (const sessionId of [1, 2, 3]) {
        session.emit("Page.screencastFrame", {
          data: Buffer.from(`frame ${sessionId}`).toString("base64"),
          sessionId,
          metadata: { deviceWidth: 1280 },
        });
      }
      expect(
        session.send.mock.calls.filter(([method]) => method === "Page.screencastFrameAck"),
      ).toHaveLength(3);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([{ truncated: false }, { truncated: true }])(
  "saves a large recording as a binary download and removes its staged file (truncated: $truncated)",
  ({ truncated }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        const bytes = 8 * 1024 * 1024;
        const payload = Buffer.alloc(bytes, 0x5a);
        let stagedPath: string | undefined;
        const download = Promise.withResolvers<{ saveAs: (path: string) => Promise<void> }>();
        const sandbox = NodeVM.createContext({
          __t3Recorder: {
            frame: async () => true,
            stop: async () => ({ mimeType: "video/webm", count: 1, bytes }),
            chunk: async () => {
              throw new Error("Large recording used Base64 export");
            },
            download: () =>
              download.resolve({
                saveAs: async (path) => {
                  stagedPath = path;
                  await NodeFSP.writeFile(path, truncated ? payload.subarray(1) : payload);
                },
              }),
          },
        });
        encoderPageOverride = {
          ...makeContext().page,
          evaluate: async (script: string | ((arg: unknown) => unknown), arg?: unknown) =>
            typeof script === "function"
              ? NodeVM.runInContext(`(${script.toString()})`, sandbox)(arg)
              : undefined,
          waitForEvent: () => download.promise,
        } as unknown as Page;

        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
        const stop = broker.invoke<{ path: string; sizeBytes: number }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        });
        if (truncated) {
          expect(yield* stop.pipe(Effect.flip)).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
          });
        } else {
          const artifact = yield* stop;
          expect(artifact.sizeBytes).toBe(bytes);
          expect(Buffer.from(yield* fs.readFile(artifact.path)).equals(payload)).toBe(true);
        }
        expect(stagedPath).toBeDefined();
        expect(yield* fs.exists(stagedPath!)).toBe(false);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { refreshFails: false, expected: "final frame" },
  { refreshFails: true, expected: "frame" },
])(
  "saves the last page state when stopping a recording ($refreshFails)",
  ({ refreshFails, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });

        const cdp = contexts[0]!.sessions[0]!;
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (method !== "Page.captureScreenshot") return send(method, input);
          return refreshFails
            ? Promise.reject(new Error("Page cannot capture a frame"))
            : Promise.resolve({ data: Buffer.from("final frame").toString("base64") });
        });
        const artifact = yield* broker.invoke<{ path: string }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        });
        expect(yield* fs.readFileString(artifact.path)).toBe(expected);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("enforces provider ownership and explicit targets when a session has multiple tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/foreign" },
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(contexts[0]!.page.goto).not.toHaveBeenCalledWith(
        "http://localhost:5173/foreign",
        expect.anything(),
      );
      yield* broker.invoke<PreviewAutomationSnapshot>({
        scope: asSession("agent-b"),
        tabId,
        operation: "snapshot",
        input: {},
      });
      const foreignEvaluate = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "evaluate",
          input: { expression: "read()" },
        })
        .pipe(Effect.flip);
      expect(foreignEvaluate).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const ambiguous = yield* broker
        .invoke<void>({ scope, operation: "evaluate", input: { expression: "ambiguous()" } })
        .pipe(Effect.flip);
      expect(ambiguous).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const ambiguousStop = yield* broker
        .invoke<void>({ scope, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(ambiguousStop).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const explicitStop = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(explicitStop).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
      const result = yield* broker.invoke({
        scope,
        tabId,
        operation: "evaluate",
        input: { expression: "owned()" },
      });
      expect(result).toBe("evaluated");
      expect(contexts).toHaveLength(2);

      const manager = yield* Manager.PreviewManager;
      const unclaimed = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
      });
      const closeUnclaimed = yield* broker
        .invoke<void>({
          scope,
          tabId: PreviewTabId.make(unclaimed.tabId),
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(closeUnclaimed).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "unclaimedTab",
      });
      expect(closeUnclaimed.message).toBe(
        "This tab has no agent owner. Ask the user to close it in the browser panel.",
      );
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toContainEqual(
        expect.objectContaining({ tabId: unclaimed.tabId }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a first still that never returns does not stall the tab's later captures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const capturing = Promise.withResolvers<void>();
      const stuck = Promise.withResolvers<void>();
      heldStill = () => {
        heldStill = null;
        capturing.resolve();
        return stuck.promise;
      };
      yield* Effect.addFinalizer(() => Effect.sync(() => stuck.resolve()));
      yield* browser.attachViewer(viewerInput(tabId, true));
      yield* Effect.promise(() => capturing.promise);
      const snapshotting = yield* broker
        .invoke<PreviewAutomationSnapshot>({ scope, tabId, operation: "snapshot", input: {} })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      const snapshot = yield* Fiber.join(snapshotting);
      expect(snapshot.accessibilityTree).toContain("delete");
      const second = yield* browser.attachViewer(viewerInput(tabId, false));
      const frame = yield* Stream.fromQueue(second.output).pipe(
        Stream.filter((output) => output._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

// A desktop host leaves one frame unacked, so a hold per frame would be the whole frame interval.
it.effect("acks a viewer's screencast frames at an even pace instead of holding each one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      for (const sessionId of [1, 2, 3]) {
        session.emit("Page.screencastFrame", { data: "", sessionId, metadata: {} });
      }
      // The viewer's first still is a frame too; the emitted ones carry no image.
      const frames = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((output) => output._tag === "frame"),
        Stream.filter((frame) => frame.data.byteLength === 0),
        Stream.take(3),
        Stream.runCollect,
      );
      for (const frame of frames) yield* Effect.forkScoped(frame.ack);
      const acks = () =>
        session.send.mock.calls.filter(([method]) => method === "Page.screencastFrameAck").length;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(acks()).toBe(1);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(33));
      expect(acks()).toBe(2);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(33));
      expect(acks()).toBe(3);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("keeps a tab's zoom when its viewer resizes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const { tabId } = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        zoomFactor: 1.5,
      });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const cdp = contexts[0]!.sessions[0]!;
      cdp.send.mockClear();
      // Resizing the page resets Chromium's device metrics, so zoom must be applied again.
      yield* viewer.input({ type: "resize", width: 390, height: 844 });
      expect(cdp.send).toHaveBeenCalledWith(
        "Emulation.setDeviceMetricsOverride",
        expect.objectContaining({ deviceScaleFactor: 3 }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("drops duplicate screencast frames while still acking Chromium", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const frameA = Buffer.from("frame-A").toString("base64");
      const frameB = Buffer.from("frame-B").toString("base64");
      session.emit("Page.screencastFrame", { data: frameA, sessionId: 1, metadata: {} });
      session.emit("Page.screencastFrame", { data: frameA, sessionId: 2, metadata: {} });
      session.emit("Page.screencastFrame", { data: frameB, sessionId: 3, metadata: {} });

      const delivered = (yield* Queue.takeAll(viewer.output)).filter(
        (item) => item._tag === "frame",
      );
      expect(delivered.map((item) => item.data.toString())).toEqual(["frame-A", "frame-B"]);
      for (const item of delivered) yield* Effect.forkScoped(item.ack);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
      const ackedIds = session.send.mock.calls
        .filter(([method]) => method === "Page.screencastFrameAck")
        .map(([, payload]) => (payload as { sessionId: number }).sessionId);
      expect(ackedIds.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("sends a settle still when a duplicate frame overlaps an in-flight frame", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      // Frame 1 stays unacked, so Chromium may drop the changed frame after the duplicate.
      const green = Buffer.from("green").toString("base64");
      session.emit("Page.screencastFrame", { data: green, sessionId: 1, metadata: {} });
      session.emit("Page.screencastFrame", { data: green, sessionId: 2, metadata: {} });
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));

      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        true,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("refuses a press aimed at a picture of another page size until a new one arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* viewer.input({ type: "takeControl" });
      const receiveFrame = Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
        Effect.map((frame) => Option.getOrThrow(frame).onReceived?.()),
      );
      const resize = (width: number, height: number) =>
        viewer.input({ type: "viewport", setting: { _tag: "freeform", width, height } });
      const mouse = (action: "down" | "up" | "move") =>
        viewer.input({ type: "mouse", action, button: "left", x: 5, y: 5, buttons: 1 });
      const sentMouse = () =>
        session.send.mock.calls.flatMap(([method, input]) =>
          method === "Input.dispatchMouseEvent" ? [(input as { type: string }).type] : [],
        );
      yield* receiveFrame;
      yield* resize(768, 1024);
      session.emit("Page.screencastFrame", {
        data: makeJpeg(512, 683),
        sessionId: 1,
        metadata: { deviceWidth: 768, deviceHeight: 1024 },
      });
      yield* receiveFrame;
      yield* mouse("down");
      expect(sentMouse()).toEqual(["mousePressed"]);

      // The same shape, and Chromium draws nothing: only the refused press asks for a picture.
      yield* resize(540, 720);
      yield* mouse("up");
      yield* mouse("down");
      yield* mouse("move");
      yield* mouse("up");
      expect(sentMouse()).toEqual(["mousePressed", "mouseReleased", "mouseMoved"]);

      yield* receiveFrame;
      yield* mouse("down");
      expect(sentMouse().at(-1)).toBe("mousePressed");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("caps oversized viewer stills to the viewer's negotiated bounds without clip scale", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const shrunk = makeJpeg(1280, 800);
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return { result: { value: shrunk } };
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(shrunk, "base64"))).toBe(true);
      }
      expect(viewerCdp).toBeDefined();
      const captureCall = viewerCdp!.send.mock.calls.find(
        ([method]) => method === "Page.captureScreenshot",
      );
      expect(captureCall?.[1]).not.toHaveProperty("clip");
      expect(viewerCdp!.send).toHaveBeenCalledWith(
        "Runtime.callFunctionOn",
        expect.objectContaining({
          arguments: [
            { value: oversized },
            { value: "image/jpeg" },
            { value: 1280 },
            { value: 800 },
            { value: 0.7 },
          ],
        }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "downscales sustained non-scroll high-FPS motion and restores crisp quality on settle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        const session = contexts[0]!.sessions.at(-1)!;
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        session.send.mockClear();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        for (const sessionId of [1, 2, 3, 4]) {
          session.emit("Page.screencastFrame", {
            data: Buffer.from(`anim-${sessionId}`).toString("base64"),
            sessionId,
            metadata: {},
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(33));
        }

        const screencastCalls = () =>
          session.send.mock.calls
            .filter(([method]) => method === "Page.startScreencast")
            .map(([, params]) => params);
        expect(screencastCalls()).toContainEqual({
          format: "jpeg",
          quality: 50,
          maxWidth: 640,
          maxHeight: 400,
        });

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        expect(screencastCalls().at(-1)).toEqual({
          format: "jpeg",
          quality: 70,
          maxWidth: 1280,
          maxHeight: 800,
        });
        expect(
          session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot"),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("pushes a crisp still when motion exits on slowdown and the page goes idle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const emitAndAck = Effect.fnUntraced(function* (sessionId: number, advanceMs: number) {
        session.emit("Page.screencastFrame", {
          data: Buffer.from(`slowdown-${sessionId}`).toString("base64"),
          sessionId,
          metadata: {},
        });
        const item = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((entry) => entry._tag === "frame"),
          Stream.runHead,
        );
        if (Option.isSome(item)) yield* Effect.forkScoped(item.value.ack);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(advanceMs));
      });

      // Enter downscaled motion with zero frames in flight so mayHaveDropped stays false.
      yield* emitAndAck(1, 35);
      yield* emitAndAck(2, 35);
      yield* emitAndAck(3, 190);
      yield* emitAndAck(4, 190);
      const screencastCalls = () =>
        session.send.mock.calls
          .filter(([method]) => method === "Page.startScreencast")
          .map(([, params]) => params);
      expect(screencastCalls()).toContainEqual({
        format: "jpeg",
        quality: 50,
        maxWidth: 640,
        maxHeight: 400,
      });

      // Frame 5 arrives as motion slows (<= 2 frames in window), restoring scale=1 while still delivering a 0.5x frame.
      yield* emitAndAck(5, 1);
      expect(screencastCalls().at(-1)).toEqual({
        format: "jpeg",
        quality: 70,
        maxWidth: 1280,
        maxHeight: 800,
      });
      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        false,
      );

      // Page goes idle after frame 5: settle must still capture a crisp still.
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        true,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("falls back to the unshrunk still when isolated-world shrinking stalls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return await new Promise<never>(() => {});
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frameFiber = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(505));
      const frame = yield* Fiber.join(frameFiber);
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("skips isolated-world still shrinking while a JavaScript dialog is open", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const context = contexts[0]!;
      context.page.emit("dialog", {
        type: () => "alert",
        message: () => "blocked",
        defaultValue: () => "",
        accept: vi.fn(async () => {}),
        dismiss: vi.fn(async () => {}),
      });
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return await new Promise<never>(() => {});
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
      }
      expect(
        viewerCdp?.send.mock.calls.some(([method]) => method === "Runtime.callFunctionOn"),
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);
it.effect(
  "bounds still shrink wait to the remaining viewer deadline so a slow capture is not dropped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized = makeJpeg(2560, 1600);
        const captureEntered = Promise.withResolvers<void>();
        const finishCapture = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => finishCapture.resolve()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              captureEntered.resolve();
              await finishCapture.promise;
              return { data: oversized };
            }
            if (method === "Runtime.callFunctionOn") {
              return await new Promise<never>(() => {});
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        vi.setSystemTime(100_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        const frameFiber = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Effect.promise(() => captureEntered.promise);
        // Capture completes at 1700ms; only 300ms remain before the 2000ms viewer deadline.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_700));
        // A backward wall-clock step must not inflate the remaining monotonic shrink budget.
        vi.setSystemTime(95_000);
        finishCapture.resolve();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(299));
        expect(frameFiber.pollUnsafe()).toBeUndefined();
        // At 2000ms the shrink fallback resolves with the original JPEG instead of dropping the frame.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        const frame = yield* Fiber.join(frameFiber);
        expect(Option.isSome(frame)).toBe(true);
        if (Option.isSome(frame)) {
          expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("discards a stale initial still that finishes after a newer live screencast frame", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const staleStill = makeJpeg(1280, 800);
      const liveFrame = Buffer.from("newer-live-frame").toString("base64");
      const shrinkEntered = Promise.withResolvers<void>();
      const finishShrink = Promise.withResolvers<{ result: { value: string } }>();
      const stillCaptureCompleted = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => finishShrink.resolve({ result: { value: staleStill } })),
      );
      const originalCaptureViewport = ServerBrowserPage.captureViewport;
      const captureSpy = vi
        .spyOn(ServerBrowserPage, "captureViewport")
        .mockImplementation((...args) => {
          const promise = originalCaptureViewport(...args);
          if (args[1].format === "jpeg") {
            return promise.finally(() => {
              Deferred.doneUnsafe(stillCaptureCompleted, Exit.void);
            });
          }
          return promise;
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            shrinkEntered.resolve();
            return await finishShrink.promise;
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      yield* Effect.promise(() => shrinkEntered.promise);

      viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
      const firstFrame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(firstFrame)).toBe(true);
      if (Option.isSome(firstFrame)) {
        expect(firstFrame.value.data.toString()).toBe("newer-live-frame");
      }

      // Let the older still finish shrinking, then wait for its capture path and the tab capture
      // lock to drain before inspecting the queue.
      finishShrink.resolve({ result: { value: staleStill } });
      yield* Deferred.await(stillCaptureCompleted);
      yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
      const extraFrames = (yield* Queue.clear(viewer.output)).filter(
        (item) => item._tag === "frame",
      );
      expect(extraFrames).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["offer-failure", "compaction"] as const)(
  "recovers with a current still when the first live frame is dropped during initial still capture (%s)",
  (dropMode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized = makeJpeg(2560, 1600);
        const staleStill = makeJpeg(1280, 800);
        const recoveredStill = makeJpeg(1278, 800);
        const liveFrame = Buffer.from("dropped-first-live-frame").toString("base64");
        const shrinkEntered = Promise.withResolvers<void>();
        const finishShrink = Promise.withResolvers<{ result: { value: string } }>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishShrink.resolve({ result: { value: staleStill } })),
        );
        let captures = 0;
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              captures += 1;
              return { data: captures === 1 ? oversized : recoveredStill };
            }
            if (method === "Runtime.callFunctionOn") {
              shrinkEntered.resolve();
              return await finishShrink.promise;
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, true),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Effect.promise(() => shrinkEntered.promise);
        yield* Queue.clear(viewer.output);
        const output = viewer.output as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;

        if (dropMode === "offer-failure") {
          let idx = 0;
          while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `fill-${idx}` })) idx += 1;
          viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
          const drained = (yield* Queue.clear(viewer.output)).filter(
            (item) => item._tag === "frame",
          );
          expect(drained).toEqual([]);
        } else {
          viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
          let idx = 0;
          while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `fill-${idx}` })) idx += 1;
          // Trigger synchronous queue compaction on the full backlog, dropping the queued live frame.
          yield* viewer.input({ type: "takeControl" });
          const drained = (yield* Queue.clear(viewer.output)).filter(
            (item) => item._tag === "frame",
          );
          expect(drained).toEqual([]);
        }

        // The stale initial still finishes and is discarded; settle must deliver a recovery still.
        finishShrink.resolve({ result: { value: staleStill } });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        const recovered = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(captures).toBe(2);
        expect(Option.isSome(recovered)).toBe(true);
        if (Option.isSome(recovered)) {
          expect(
            Buffer.from(recovered.value.data).equals(Buffer.from(recoveredStill, "base64")),
          ).toBe(true);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "pauses screencast frames while keeping an idle headless agent tab protected from idle sweep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const { browser, broker, tabId } = yield* ready;
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const viewer = yield* browser
          .attachViewer({ ...viewerInput(tabId, false), paused: true })
          .pipe(Scope.provide(viewerScope));
        const viewerCdp = contexts[0]!.sessions.at(-1)!;
        expect(viewerCdp.send).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Late CDP screencast frames while paused are acked without queueing frames to the viewer.
        viewerCdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused-frame").toString("base64"),
          sessionId: 1,
          metadata: {},
        });
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 1 });
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Snapshots must not resume screencast for a paused viewer.
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        expect(viewerCdp.send).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());

        // Even well past the 30-minute idle cutoff, the paused viewer protects the headless tab.
        now.mockReturnValue(31 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        const alive = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(alive.available).toBe(true);
        expect(alive.tabId).toBe(tabId);

        // Resuming restarts screencast and delivers a fresh still frame.
        yield* viewer.setPaused(false);
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.startScreencast", expect.anything());
        const resumedFrame = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(Option.isSome(resumedFrame)).toBe(true);

        // Pausing again stops screencast and suppresses subsequent frames.
        viewerCdp.send.mockClear();
        yield* viewer.setPaused(true);
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.stopScreencast");
        viewerCdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused-again").toString("base64"),
          sessionId: 2,
          metadata: {},
        });
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Once the viewer actually detaches, the next idle sweep drops the idle headless tab.
        yield* Scope.close(viewerScope, Exit.void);
        now.mockReturnValue(62 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        expect(
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Effect.flip),
        ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a new frame cap restarts the screencast for the same viewer, which keeps control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const viewerCdp = contexts[0]!.sessions.at(-1)!;
      yield* Queue.clear(viewer.output);
      viewerCdp.send.mockClear();

      yield* viewer.setFrameCap(1920, 1200);
      expect(viewerCdp.send).toHaveBeenCalledWith(
        "Page.startScreencast",
        expect.objectContaining({ maxWidth: 1920, maxHeight: 1200 }),
      );
      expect(
        (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "control" && item.controller !== "you",
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "pausing a controlling viewer releases held keys and mouse buttons in order while keeping control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* viewer.input({ type: "resize", width: 1000, height: 700 });
        yield* Queue.clear(viewer.output);

        const session = contexts[0]!.sessions.at(-1)!;
        const send = session.send.getMockImplementation()!;
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()));
        session.send.mockClear();
        let holdFirstMove = true;
        session.send.mockImplementation(async (method, input) => {
          if (
            holdFirstMove &&
            method === "Input.dispatchMouseEvent" &&
            (input as { type?: string } | undefined)?.type === "mouseMoved"
          ) {
            holdFirstMove = false;
            started.resolve();
            await finish.promise;
          }
          return send(method, input);
        });

        const running = yield* viewer
          .input({ type: "mouse", action: "move", x: 10, y: 20, button: "none", buttons: 0 })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.promise(() => started.promise);

        const mouseDown = yield* viewer
          .input({ type: "mouse", action: "down", x: 40, y: 50, button: "left", buttons: 1 })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const keyDown = yield* viewer
          .input({ type: "key", action: "down", key: "Shift", code: "ShiftLeft" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const pausing = yield* viewer
          .setPaused(true)
          .pipe(Effect.forkScoped({ startImmediately: true }));

        finish.resolve();
        yield* Effect.forEach([running, mouseDown, keyDown, pausing], Fiber.join);

        const dispatched = session.send.mock.calls.flatMap(([method, input]) =>
          method.startsWith("Input.") ? [input] : [],
        );
        expect(dispatched).toEqual([
          expect.objectContaining({ type: "mouseMoved", x: 10, y: 20 }),
          expect.objectContaining({
            type: "mousePressed",
            button: "left",
            x: 40,
            y: 50,
            buttons: 1,
          }),
          expect.objectContaining({ type: "rawKeyDown", key: "Shift", code: "ShiftLeft" }),
          { type: "keyUp", key: "Shift", code: "ShiftLeft" },
          {
            type: "mouseReleased",
            button: "left",
            x: 40,
            y: 50,
            buttons: 0,
            clickCount: 1,
          },
        ]);
        expect(session.send).toHaveBeenCalledWith("Page.stopScreencast");

        // Pausing keeps the viewer attached and preserves its control ownership.
        const controlEvents = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "control",
        );
        expect(controlEvents).toEqual([]);
        const blocked = yield* broker
          .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
          .pipe(Effect.flip);
        expect(blocked).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });

        // Resuming keeps control and requested viewport size; pausing after explicit release is idempotent.
        yield* viewer.setPaused(false);
        yield* viewer.input({
          type: "viewport",
          setting: { _tag: "freeform", width: 390, height: 844 },
        });
        yield* viewer.input({ type: "viewport", setting: { _tag: "fill" } });
        expect(contexts[0]!.page.viewportSize()).toEqual({ width: 1000, height: 700 });

        yield* viewer.input({ type: "key", action: "down", key: "Control", code: "ControlLeft" });
        yield* viewer.input({ type: "key", action: "up", key: "Control", code: "ControlLeft" });
        yield* viewer.input({
          type: "mouse",
          action: "down",
          x: 60,
          y: 70,
          button: "right",
          buttons: 2,
        });
        yield* viewer.input({
          type: "mouse",
          action: "up",
          x: 60,
          y: 70,
          button: "right",
          buttons: 0,
        });

        session.send.mockClear();
        yield* viewer.setPaused(true);
        expect(session.send.mock.calls.filter(([method]) => method.startsWith("Input."))).toEqual(
          [],
        );

        // Releasing control later must not re-emit already released keys or buttons.
        yield* viewer.input({ type: "releaseControl" });
        expect(session.send.mock.calls.filter(([method]) => method.startsWith("Input."))).toEqual(
          [],
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each(["before-settle", "after-settle"] as const)(
  "discards a stale settle still after a newer live frame and requests a fresh crisp still (%s)",
  (completionTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized1 = makeJpeg(2560, 1600);
        const oversized2 = makeJpeg(2560, 1602);
        const staleCrisp = makeJpeg(1280, 800);
        const freshCrisp = makeJpeg(1280, 801);
        const firstShrinkEntered = Promise.withResolvers<void>();
        const finishFirstShrink = Promise.withResolvers<{ result: { value: string } }>();
        const firstCaptureCompleted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishFirstShrink.resolve({ result: { value: staleCrisp } })),
        );
        let settleCaptures = 0;
        let interceptSettle = false;
        const originalCaptureViewport = ServerBrowserPage.captureViewport;
        const captureSpy = vi
          .spyOn(ServerBrowserPage, "captureViewport")
          .mockImplementation((...args) => {
            const promise = originalCaptureViewport(...args);
            if (interceptSettle && settleCaptures === 1) {
              return promise.finally(() => {
                Deferred.doneUnsafe(firstCaptureCompleted, Exit.void);
              });
            }
            return promise;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              interceptSettle &&
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              settleCaptures += 1;
              return { data: settleCaptures === 1 ? oversized1 : oversized2 };
            }
            if (interceptSettle && method === "Runtime.callFunctionOn") {
              if (settleCaptures === 1) {
                firstShrinkEntered.resolve();
                return await finishFirstShrink.promise;
              }
              return { result: { value: freshCrisp } };
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        interceptSettle = true;

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const emitAndAck = Effect.fnUntraced(function* (id: number, label: string) {
          viewerCdp!.emit("Page.screencastFrame", {
            data: Buffer.from(label).toString("base64"),
            sessionId: id,
            metadata: {},
          });
          const item = yield* Stream.fromQueue(viewer.output).pipe(
            Stream.filter((entry) => entry._tag === "frame"),
            Stream.runHead,
          );
          if (Option.isSome(item)) yield* Effect.forkScoped(item.value.ack);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(40));
          return item;
        });

        // 4 rapid frames enter motion mode so settle will capture a crisp still.
        for (let id = 1; id <= 4; id += 1) {
          yield* emitAndAck(id, `motion-${id}`);
        }
        // Settle timer fires and begins the first crisp-recovery capture (blocked in shrink).
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => firstShrinkEntered.promise);
        expect(settleCaptures).toBe(1);

        // A newer live frame arrives while the settle still is still shrinking.
        const newerLive = yield* emitAndAck(5, "newer-live-after-settle");
        expect(Option.isSome(newerLive)).toBe(true);

        if (completionTiming === "after-settle") {
          // Settle timer after newerLive fires early while the stale capture is still running.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
          expect(settleCaptures).toBe(1);
        }

        // The older settle still completes now and must be discarded (not overwrite newerLive).
        finishFirstShrink.resolve({ result: { value: staleCrisp } });
        yield* Deferred.await(firstCaptureCompleted);

        if (completionTiming === "before-settle") {
          expect(settleCaptures).toBe(1);
          // Once the settle window after newerLive elapses, a fresh crisp still is captured and pushed.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        }

        const recovered = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(settleCaptures).toBe(2);
        expect(Option.isSome(recovered)).toBe(true);
        if (Option.isSome(recovered)) {
          expect(Buffer.from(recovered.value.data).equals(Buffer.from(freshCrisp, "base64"))).toBe(
            true,
          );
        }
      }),
    ).pipe(Effect.provide(layer)),
);
it.effect(
  "discards an in-flight settle still when a duplicate live frame arrives before capture finishes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const firstLive = makeJpeg(1276, 800);
        const queuedLive = makeJpeg(1280, 800);
        const staleStill = makeJpeg(1278, 800);
        const firstCaptureEntered = Promise.withResolvers<void>();
        const finishFirstCapture = Promise.withResolvers<{ data: string }>();
        const firstCaptureCompleted = yield* Deferred.make<void>();
        const secondCaptureCompleted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishFirstCapture.resolve({ data: staleStill })),
        );
        let settleCaptures = 0;
        let interceptSettle = false;
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        const originalCaptureViewport = ServerBrowserPage.captureViewport;
        const captureSpy = vi
          .spyOn(ServerBrowserPage, "captureViewport")
          .mockImplementation((...args) => {
            const previousCaptures = settleCaptures;
            const promise = originalCaptureViewport(...args);
            if (interceptSettle && settleCaptures > previousCaptures) {
              const captureNumber = settleCaptures;
              return promise.finally(() => {
                if (captureNumber === 1) {
                  Deferred.doneUnsafe(firstCaptureCompleted, Exit.void);
                } else if (captureNumber === 2) {
                  Deferred.doneUnsafe(secondCaptureCompleted, Exit.void);
                }
              });
            }
            return promise;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              interceptSettle &&
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              settleCaptures += 1;
              if (settleCaptures === 1) {
                firstCaptureEntered.resolve();
                return await finishFirstCapture.promise;
              }
              return { data: queuedLive };
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        interceptSettle = true;

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        // Overlapping frames set mayHaveDropped so settle runs a recovery still after queuedLive.
        viewerCdp!.emit("Page.screencastFrame", { data: firstLive, sessionId: 1, metadata: {} });
        viewerCdp!.emit("Page.screencastFrame", { data: queuedLive, sessionId: 2, metadata: {} });
        const delivered = (yield* Queue.takeAll(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(delivered).toHaveLength(2);
        for (const item of delivered) yield* Effect.forkScoped(item.ack);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => firstCaptureEntered.promise);
        expect(settleCaptures).toBe(1);

        // The page returns to queuedLive while the older settle capture is still in flight.
        viewerCdp!.emit("Page.screencastFrame", { data: queuedLive, sessionId: 3, metadata: {} });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
        expect(viewerCdp!.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 3 });

        finishFirstCapture.resolve({ data: staleStill });
        yield* Deferred.await(firstCaptureCompleted);
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        const framesAfterFirst = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(framesAfterFirst).toEqual([]);
        expect(settleCaptures).toBe(1);

        // Additional duplicate frames stay debounced behind the settle timer instead of spinning capture retries.
        for (let sessionId = 4; sessionId <= 13; sessionId += 1) {
          viewerCdp!.emit("Page.screencastFrame", {
            data: queuedLive,
            sessionId,
            metadata: {},
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(50));
        }
        expect(settleCaptures).toBe(1);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Deferred.await(secondCaptureCompleted);
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        expect(settleCaptures).toBe(2);
        const framesAfterSecond = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(framesAfterSecond).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "streams to a read-only viewer without allowing takeover, input, or viewport changes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        const page = contexts[0]!.page;
        page.setViewportSize.mockClear();
        const session = contexts[0]!.sessions.at(-1)!;
        session.send.mockClear();
        for (const message of [
          { type: "takeControl" },
          { type: "key", action: "down", key: "a", text: "a" },
          { type: "resize", width: 390, height: 844 },
          { type: "viewport", setting: { _tag: "freeform", width: 390, height: 844 } },
        ])
          yield* viewer.input(message);
        expect(page.setViewportSize).not.toHaveBeenCalled();
        expect(session.send.mock.calls.some(([method]) => method.startsWith("Input."))).toBe(false);
        const outputs = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.takeUntil((output) => output._tag === "frame"),
          Stream.runCollect,
        );
        expect(outputs).toContainEqual(
          expect.objectContaining({ _tag: "frame", data: Buffer.from("frame") }),
        );
        expect(outputs).toContainEqual(expect.objectContaining({ _tag: "viewport" }));
        expect(outputs).toContainEqual(
          expect.objectContaining({ _tag: "control", canOperate: false, controller: "agent" }),
        );
        const operator = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* operator.input({ type: "takeControl" });
        yield* operator.input({ type: "text", text: "typed" });
        yield* operator.input({ type: "resize", width: 390, height: 844 });
        expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
          text: "typed",
        });
        expect(page.setViewportSize).toHaveBeenCalledWith({ width: 390, height: 844 });
        yield* operator.input({ type: "releaseControl" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { kind: "viewer", lateAnswer: false },
  { kind: "viewer", lateAnswer: true },
  { kind: "recording", lateAnswer: true },
  { kind: "recording", lateAnswer: false },
] as const)(
  "a $kind does not block snapshots after a stalled stop, with late answer: $lateAnswer",
  ({ kind, lateAnswer }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const encoder = makeEncoderPage();
        if (kind === "viewer") {
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(viewerScope));
        } else {
          encoderPageOverride = encoder as unknown as Page;
          yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
          encoderPageOverride = undefined;
        }
        const session = contexts[0]!.sessions.at(-1)!;
        // Keep the stop unanswered through both handoff deadlines. It either
        // answers while still attached or stays stalled until after detach.
        const stalled = Promise.withResolvers<Record<string, unknown>>();
        yield* Effect.addFinalizer(() => Effect.sync(() => stalled.resolve({})));
        const stops = yield* Queue.unbounded<void>();
        const resumes = yield* Queue.unbounded<void>();
        const send = session.send.getMockImplementation()!;
        let stalling = true;
        let stopPending = false;
        let startsBeforeStop = 0;
        session.send.mockImplementation((method, input) => {
          if (method === "Page.stopScreencast" && stalling) {
            stalling = false;
            stopPending = true;
            Queue.offerUnsafe(stops, undefined);
            return stalled.promise.finally(() => {
              stopPending = false;
            });
          }
          if (method === "Page.startScreencast") {
            if (stopPending) startsBeforeStop++;
            Queue.offerUnsafe(resumes, undefined);
          }
          return send(method, input);
        });
        const captures = () =>
          contexts[0]!.sessions.flatMap((item) =>
            item.send.mock.calls.filter(
              ([method, input]) =>
                method === "Page.captureScreenshot" &&
                (input as { format: string }).format === "png",
            ),
          ).length;
        const snapshot = broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const first = yield* snapshot.pipe(Effect.forkScoped);
        yield* Queue.take(stops);
        expect(captures()).toBe(0);
        // The pause gives up on the stalled session and the snapshot captures without it.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect(captures()).toBe(1);
        // Its resume waits behind the stalled stop and gives up too, releasing the tab.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect((yield* Fiber.join(first)).accessibilityTree).toEqual(expect.any(String));
        expect(startsBeforeStop).toBe(0);
        expect(yield* Queue.size(resumes)).toBe(0);
        if (lateAnswer) {
          stalled.resolve({});
          yield* Queue.take(resumes);
          // Recovery needs no additional clock advance, and the next snapshot
          // leaves the same session streaming again.
          expect((yield* snapshot).accessibilityTree).toEqual(expect.any(String));
          expect(
            session.send.mock.calls
              .filter(
                ([method]) => method === "Page.stopScreencast" || method === "Page.startScreencast",
              )
              .at(-1)?.[0],
          ).toBe("Page.startScreencast");
          expect(startsBeforeStop).toBe(0);
        } else if (kind === "recording") {
          // Even cleanup acknowledgements may stall. Retiring the recording
          // must release the capture lock before any of these promises answer.
          // Let the pre-fix path finish cleanly if a failed assertion releases the stop.
          encoder.evaluate.mockResolvedValue({ mimeType: null, count: 0, bytes: 0 });
          session.detach.mockImplementation(() => stalled.promise.then(() => {}));
          encoder.close.mockImplementation(() => stalled.promise.then(() => {}));
          const started = yield* Queue.unbounded<void>();
          const agent = SessionControl.prototype.agent;
          using _started = vi.spyOn(SessionControl.prototype, "agent").mockImplementation(function <
            A,
          >(this: SessionControl, agentId: string, run: () => Promise<A>, deadlineMs?: number) {
            const invoke = agent.bind(this);
            return invoke(
              agentId,
              () => {
                const result = run();
                Queue.offerUnsafe(started, undefined);
                return result;
              },
              deadlineMs,
            );
          });
          const stopping = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "recordingStop",
              input: {},
            })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Queue.take(started);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
          expect(session.detach).toHaveBeenCalledTimes(1);
          expect(encoder.close).toHaveBeenCalledTimes(1);
          const queued = yield* snapshot.pipe(Effect.forkScoped);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
          expect(yield* Fiber.join(stopping)).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
            cause: {
              _tag: "PreviewAutomationExecutionError",
              message: "The recording's screencast stop timed out; the recording was discarded.",
            },
          });
          expect((yield* Fiber.join(queued)).accessibilityTree).toEqual(expect.any(String));
          expect(captures()).toBe(2);
          const retry = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "recordingStop",
              input: {},
            })
            .pipe(Effect.flip);
          expect(retry).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
            cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
          });
          stalled.resolve({});
          yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
          // Late answers from the retired recording cannot restart its session.
          expect(yield* Queue.size(resumes)).toBe(0);
          return;
        }
        yield* Scope.close(viewerScope, Exit.void);
        expect((yield* snapshot).accessibilityTree).toEqual(expect.any(String));
        expect(captures()).toBe(lateAnswer ? 3 : 2);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "takeover waits for the running agent and revokes snapshot refs before returning control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const ref = /\[ref=([^\]]+)\]/.exec(String(snapshot.accessibilityTree))![1]!;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<Record<string, unknown>>();
        const session = contexts[0]!.sessions[0]!;
        session.send.mockImplementationOnce(async () => {
          started.resolve();
          return finish.promise;
        });
        const running = yield* broker
          .invoke({ scope, tabId, operation: "evaluate", input: { expression: "pending()" } })
          .pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finish.resolve({ result: { value: "finished" } })),
        );
        yield* Effect.promise(() => started.promise);
        const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
        let control = yield* Queue.take(viewer.output);
        while (control._tag !== "control" || control.controller !== "you") {
          control = yield* Queue.take(viewer.output);
        }
        const rejected = yield* broker
          .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "racing()" } })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        finish.resolve({ result: { value: "finished" } });
        expect(yield* Fiber.join(running)).toBe("finished");
        yield* Fiber.join(takeover);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.control).toMatchObject({ owner: "human", ownedByCaller: true });
        const observed = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const observedRef = /\[ref=([^\]]+)\]/.exec(String(observed.accessibilityTree))![1]!;
        yield* viewer.input({ type: "releaseControl" });
        for (const staleRef of [ref, observedRef]) {
          const stale = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "click",
              input: { locator: `aria-ref=${staleRef}` },
            })
            .pipe(Effect.flip);
          expect(stale._tag).toBe("PreviewAutomationInvalidSelectorError");
        }
        expect(contexts[0]!.page.locator).not.toHaveBeenCalled();
        expect(
          yield* broker.invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: "resumed()" },
          }),
        ).toBe("evaluated");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "reports a valid CSS selector that matches several elements as ambiguous, not invalid",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const strict = new Error(
          "locator.scrollIntoViewIfNeeded: Error: strict mode violation: locator('button[aria-label=\\'Permissions: Full access\\']') resolved to 2 elements:",
        );
        contexts[0]!.page.locator.mockImplementation(
          () =>
            new Proxy(
              {},
              {
                get: () => async () => {
                  throw strict;
                },
              },
            ),
        );
        const failure = yield* broker
          .invoke<void>({
            scope,
            tabId,
            operation: "click",
            input: { selector: "button[aria-label='Permissions: Full access']", timeoutMs: 1_000 },
          })
          .pipe(Effect.flip);
        expect(failure.message).not.toMatch(/invalid selector/);
        expect(failure.message).toMatch(/2 elements/);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("stops typing long text at the request's deadline and says how far it got", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      let now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      // Each key takes 10 seconds here: over the request's 5, under the 15-second default.
      const type = vi.fn(async (_text: string) => void (now += 10_000));
      const guard = {
        evaluate: async (
          fn: (g: {
            readonly lost: Promise<void>;
            readonly ready: () => boolean;
            readonly stop: () => boolean;
          }) => unknown,
        ) =>
          fn({
            lost: new Promise<void>(() => {}),
            ready: () => true,
            stop: () => false,
          }),
        [Symbol.asyncDispose]: async () => {},
      };
      Object.assign(page, {
        evaluateHandle: async () => ({
          asElement: () => ({ fill: vi.fn(async () => {}) }),
          evaluateHandle: async () => guard,
          [Symbol.asyncDispose]: async () => {},
        }),
        keyboard: { type },
      });
      const failure = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "type",
          input: { text: "a".repeat(200) },
          timeoutMs: 5_000,
        })
        .pipe(Effect.flip);
      expect(failure._tag).toBe("PreviewAutomationTimeoutError");
      expect(failure.message).toMatch(/Sent 1 of 200 UTF-16 code units/);
      expect(type.mock.calls).toEqual([["a"]]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("reports a pending dialog without evaluating the page and resolves it explicitly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173" },
      });
      const started = Promise.withResolvers<void>();
      const resolvedEvaluation = Promise.withResolvers<Record<string, unknown>>();
      const session = contexts[0]!.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method !== "Runtime.evaluate") return send(method, input);
        started.resolve();
        return resolvedEvaluation.promise;
      });
      const blockedAction = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete row?")' },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => resolvedEvaluation.resolve({ result: { value: true } })),
      );
      yield* Effect.promise(() => started.promise);
      const dialog = {
        type: () => "confirm",
        message: () => "Delete row?",
        defaultValue: () => "",
        accept: vi.fn(async () => {
          resolvedEvaluation.resolve({ result: { value: true } });
        }),
        dismiss: vi.fn(async () => {}),
      };
      page.emit("dialog", dialog);
      expect(yield* Fiber.join(blockedAction)).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      page.title.mockClear();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.dialog).toMatchObject({ type: "confirm", message: "Delete row?" });
      expect(page.title).not.toHaveBeenCalled();
      expect(dialog.dismiss).not.toHaveBeenCalled();
      const reuse = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://localhost:5173/other" },
        })
        .pipe(Effect.flip);
      expect(reuse).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      expect(page.goto).toHaveBeenCalledTimes(1);
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      expect(dialog.accept).toHaveBeenCalledTimes(1);
      const resolved = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(resolved.dialog).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "assigns a stable dialogId across reconnects for a pending JS prompt and a new dialogId for the next prompt",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const openPrompt = () => ({
          type: () => "prompt",
          message: () => "Enter token",
          defaultValue: () => "initial",
          accept: vi.fn(async () => {}),
          dismiss: vi.fn(async () => {}),
        });
        const firstDialog = openPrompt();
        page.emit("dialog", firstDialog);

        const readControlDialogId = Effect.fnUntraced(function* () {
          const viewerScope = yield* Scope.fork(yield* Effect.scope);
          const viewer = yield* browser
            .attachViewer(viewerInput(tabId, false))
            .pipe(Scope.provide(viewerScope));
          const control = yield* Stream.fromQueue(viewer.output).pipe(
            Stream.filter((item) => item._tag === "control"),
            Stream.runHead,
          );
          yield* Scope.close(viewerScope, Exit.void);
          expect(Option.isSome(control)).toBe(true);
          return Option.isSome(control) ? control.value.dialog?.dialogId : undefined;
        });

        const firstId = yield* readControlDialogId();
        const reconnectedId = yield* readControlDialogId();
        expect(firstId).toBeTypeOf("string");
        expect(reconnectedId).toBe(firstId);

        yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: false } });
        page.emit("dialog", openPrompt());

        const secondId = yield* readControlDialogId();
        expect(secondId).toBeTypeOf("string");
        expect(secondId).not.toBe(firstId);
      }),
    ).pipe(Effect.provide(layer)),
);

const basicChallenge = {
  requestId: "auth-1",
  frameId: "main",
  resourceType: "Document",
  request: { url: "http://localhost:18914/", method: "GET", headers: {} },
  authChallenge: {
    source: "Server",
    origin: "http://localhost:18914",
    scheme: "basic",
    realm: "test",
  },
};

it.effect("an HTTP Basic challenge asks for credentials and sends them to Chromium", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const session = contexts[0]!.sessions[0]!;
      // Without handleAuthRequests, Chromium renders the 401 body and never asks.
      expect(session.send).toHaveBeenCalledWith(
        "Fetch.enable",
        expect.objectContaining({ handleAuthRequests: true }),
      );
      const signedIn = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => signedIn.resolve()));
      // Chromium holds the navigation until the challenge is answered.
      page.goto.mockImplementationOnce(async () => {
        session.emit("Fetch.authRequired", basicChallenge);
        await signedIn.promise;
      });
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:18914/" },
      });
      const pending = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(pending.dialog).toMatchObject({
        type: "auth",
        message: "http://localhost:18914 asks you to sign in. It says: test",
      });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      expect(pending.dialog?.authChallengeId).toBeTypeOf("string");
      yield* viewer.input({ type: "dialog", accept: false, authChallengeId: "stale" });
      expect(session.send).not.toHaveBeenCalledWith("Fetch.continueWithAuth", expect.anything());
      yield* viewer.input({
        type: "dialog",
        accept: true,
        authChallengeId: pending.dialog?.authChallengeId,
        username: "tester",
        password: "hunter2",
      });
      expect(session.send).toHaveBeenCalledWith("Fetch.continueWithAuth", {
        requestId: "auth-1",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "tester",
          password: "hunter2",
        },
      });
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({ _tag: "control", dialog: null }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("an HTTP Basic challenge received during tab setup can be dismissed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      initialAuthChallenge = basicChallenge;
      const { broker, tabId } = yield* ready;
      const session = contexts[0]!.sessions[0]!;
      const pending = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      const authChallengeId = pending.dialog?.authChallengeId;
      expect(authChallengeId).toBeTypeOf("string");
      const accept = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "dialog",
          input: { accept: true, authChallengeId },
        })
        .pipe(Effect.flip);
      expect(accept).toMatchObject({ reason: "dialogPending" });
      expect(session.send).not.toHaveBeenCalledWith("Fetch.continueWithAuth", expect.anything());
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "dialog",
        input: { accept: false, authChallengeId },
      });
      expect(session.send).toHaveBeenCalledWith("Fetch.continueWithAuth", {
        requestId: "auth-1",
        authChallengeResponse: { response: "CancelAuth" },
      });
      expect(status.dialog).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing an isolated tab closes its context only after the page closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const context = contexts[0]!;
      const page = context.page;
      page.beforeUnload = "listen";
      page.unloadGate = Promise.withResolvers<void>();
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(context.close).not.toHaveBeenCalled();
      expect(page.isClosed()).toBe(false);
      page.unloadGate.resolve();
      yield* Effect.promise(() => context.closing.promise);
      expect(page.isClosed()).toBe(true);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing a tab force-closes a page that never finishes unloading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const context = contexts[0]!;
      const page = context.page;
      page.beforeUnload = "listen";
      page.unloadGate = Promise.withResolvers<void>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      vi.advanceTimersByTime(4_999);
      expect(page.isClosed()).toBe(false);
      expect(context.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(page.isClosed()).toBe(true);
      yield* Effect.promise(() => context.closing.promise);
      expect(vi.getTimerCount()).toBe(0);
    }).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing a desktop tab during setup unloads its page before disconnecting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      desktopRendersNext = true;
      const gate = (desktopConnectionGate = Promise.withResolvers<void>());
      const started = (desktopConnectionStarted = Promise.withResolvers<void>());
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
      const opening = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, open: false },
        })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      const { context, browser } = desktopConnections[0]!;
      const page = context.page;
      page.beforeUnload = "listen";
      page.unloadGate = Promise.withResolvers<void>();
      const { sessions } = yield* manager.list({ threadId: testThread.threadId });
      const session = sessions.find((candidate) => !candidate.headless)!;
      const closing = yield* manager
        .close({ threadId: testThread.threadId, tabId: session.tabId })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(page.isClosed()).toBe(false);
      gate.resolve();
      yield* Effect.promise(() =>
        Promise.race([page.pagehideWatched.promise, desktopReleased.promise]),
      );
      expect((yield* manager.list({ threadId: testThread.threadId })).sessions).toEqual(
        expect.arrayContaining([expect.objectContaining({ tabId: session.tabId })]),
      );
      page.unloadGate.resolve();
      yield* Fiber.join(closing);
      expect(yield* Fiber.join(opening)).toMatchObject({ _tag: "Failure" });
      yield* Effect.promise(() => desktopReleased.promise);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
      expect(page.isClosed()).toBe(true);
      expect(browser.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["agent", "client", "all", "concurrent"] as const)(
  "closing a desktop tab waits for unload before removal (%s)",
  (source) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        desktopRendersNext = true;
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, open: false },
        });
        const tabId = PreviewTabId.make(opened.tabId!);
        const { context, browser } = desktopConnections[0]!;
        const page = context.page;
        // The desktop removes the webview once the session closes, dropping an unload in progress.
        const events = yield* manager.subscribeEvents;
        const sessionClosed = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          while ((yield* PubSub.take(events)).type !== "closed");
          page.removed = true;
          sessionClosed.resolve();
        }).pipe(Effect.forkScoped);
        page.beforeUnload = "listen";
        page.unloadGate = Promise.withResolvers<void>();
        const close = () => manager.close({ threadId: testThread.threadId, tabId });
        const closing = yield* (
          source === "agent"
            ? broker.invoke({ scope, tabId, operation: "close", input: {} })
            : source === "all"
              ? manager.close({ threadId: testThread.threadId })
              : source === "concurrent"
                ? Effect.all([close(), close()], { concurrency: "unbounded", discard: true })
                : close()
        ).pipe(Effect.forkScoped);
        // The page finishes unloading once the server listens for it, or too late if it never does.
        yield* Effect.promise(() =>
          Promise.race([page.pagehideWatched.promise, sessionClosed.promise]),
        );
        expect(browser.close).not.toHaveBeenCalled();
        const openedDuringClose =
          source === "all"
            ? yield* manager.open({ threadId: testThread.threadId, runtime: "server" })
            : undefined;
        page.unloadGate.resolve();
        yield* Fiber.join(closing);
        yield* Effect.promise(() => desktopReleased.promise);
        expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
        expect(browser.close).toHaveBeenCalledTimes(1);
        if (openedDuringClose) {
          const remaining = yield* manager.list({ threadId: testThread.threadId });
          expect(remaining.sessions.map((session) => session.tabId)).toContain(
            openedDuringClose.tabId,
          );
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("closing a tab with an unsaved-changes guard still closes it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      // A profile context is shared, so closing the tab cannot fall back to closing its context.
      const reportProfiles = yield* browser.profileReporter;
      yield* reportProfiles({
        profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
        defaultProfileId: "profile-work",
      });
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId: "profile-work" },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      expect(contextRequests).toEqual([{ profileId: "profile-work", isolated: false }]);
      const page = contexts[0]!.page;
      page.beforeUnload = "guard";
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      // The mock raises the dialog inside `close`, so an unanswered guard leaves the page open here.
      expect(page.beforeUnloadDialog).not.toBeNull();
      expect(page.beforeUnloadDialog!.accept).toHaveBeenCalledTimes(1);
      expect(page.isClosed()).toBe(true);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab whose renderer crashes stays open instead of vanishing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const url = `https://example.com/app?${"a".repeat(3000)}`;
      contexts[0]!.page.commit(url);
      yield* Effect.promise(() => contexts[0]!.page.emitAsync("crash"));
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.loadError).toEqual({
        url: url.slice(0, 2048),
        code: -2,
        description: "Page crashed",
      });
      // The crashed page cannot load anything again, so Reload goes to the page that replaced it.
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "reload" });
      expect(contexts[1]!.page.goto).toHaveBeenCalledWith(url, expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab opened to a file the browser cannot show reports the file to download", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const request = { url: () => pdf, method: () => "GET", isNavigationRequest: () => true };
      page.emit("requestfailed", {
        ...request,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        delete: async () => {
          // A new navigation during cleanup must not erase the settled download status.
          page.emit("request", {
            url: () => "https://example.com/next",
            method: () => "GET",
            isNavigationRequest: () => true,
            frame: () => page,
          });
        },
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      written.resolve();
      const received = [];
      let status;
      do {
        status = yield* PubSub.take(events);
        received.push(status);
      } while (
        status.type !== "navigated" ||
        status.snapshot.navStatus._tag !== "Loading" ||
        status.snapshot.navStatus.url !== "https://example.com/next"
      );
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "failed",
          url: pdf,
          download: { id: expect.any(String), fileName: "paper.pdf" },
        }),
      );
      expect((yield* Queue.clear(viewer.output)).some((item) => item._tag === "download")).toBe(
        false,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a late failure from a request that predates tracking leaves a newer navigation loading",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const navigation = (url: string) => ({
          url: () => url,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        });
        page.emit("request", navigation("https://example.com/next"));
        // A popup's first request can start before the tab listens for requests.
        page.emit("requestfailed", navigation("https://example.com/first"));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.loading).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a request whose frame is not available yet is not a main navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const frameless = {
        url: () => "https://example.com/early",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => {
          throw new Error("Frame for this navigation request is not available");
        },
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      expect(() => page.emit("request", frameless)).not.toThrow();
      const statusAfterRequest = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(statusAfterRequest.loading).toBe(false);
      expect(() => page.emit("requestfailed", frameless)).not.toThrow();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("an app link's aborted request leaves the page it was clicked on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const navigation = (url: string, redirectedFrom: unknown = null) => ({
        url: () => url,
        method: () => "GET",
        isNavigationRequest: () => true,
        redirectedFrom: () => redirectedFrom,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      const loading = Effect.map(
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} }),
        (status) => status.loading,
      );
      // Chromium hands the link to the OS, aborts the request and keeps the current page.
      const direct = navigation("obsidian://open?vault=notes");
      page.emit("request", direct);
      page.emit("requestfailed", direct);
      expect(yield* loading).toBe(false);

      // A page that redirects to an app link ends its navigation there; the redirect itself finished.
      const open = navigation("https://example.com/open");
      page.emit("request", open);
      expect(yield* loading).toBe(true);
      const redirected = navigation("obsidian://open?vault=notes", open);
      page.emit("request", redirected);
      page.emit("requestfailed", redirected);
      expect(yield* loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["before", "during"] as const)(
  "a navigation that fails while a load reads its title keeps its failure (request %s read)",
  (requestTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const page = contexts[0]!.page;
        const heldTitle = Promise.withResolvers<string>();
        page.title.mockImplementationOnce(() => heldTitle.promise);
        const failing = {
          url: () => "https://example.com/missing",
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }),
        };
        if (requestTiming === "before") page.emit("request", failing);
        yield* Effect.promise(() => page.goto("https://example.com/first"));
        if (requestTiming === "during") page.emit("request", failing);
        page.emit("requestfailed", failing);
        heldTitle.resolve("Held");
        // A load at the same await depth reports after the held one, so its Success marks the end.
        page.emit("load");

        const statuses: Array<string> = [];
        while (!statuses.at(-1)?.startsWith("Success")) {
          const event = yield* PubSub.take(events);
          if (event.type === "failed" && event.tabId === tabId) {
            statuses.push(`LoadFailed ${event.url}`);
          } else if (event.type === "navigated" && event.tabId === tabId) {
            const status = event.snapshot.navStatus;
            if (status._tag === "Success") statuses.push(`Success ${status.title}`);
            else if (status._tag === "Loading") statuses.push(`Loading ${status.url}`);
          }
        }
        expect(statuses).toEqual([
          "Loading https://example.com/missing",
          "LoadFailed https://example.com/missing",
          "Success test page",
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    name: "hover burst before a click",
    inputs: [
      ...Array.from({ length: 120 }, (_, x) => ({
        type: "mouse",
        action: "move",
        x,
        buttons: 0,
        button: "none",
      })),
      { type: "mouse", action: "down", x: 119, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 119, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 119 },
      { type: "mousePressed", x: 119 },
      { type: "mouseReleased", x: 119 },
    ],
  },
  {
    name: "wheel burst before a click",
    inputs: [
      ...Array.from({ length: 120 }, () => ({
        type: "wheel",
        x: 100,
        y: 200,
        deltaX: 0,
        deltaY: 12,
      })),
      { type: "mouse", action: "down", x: 100, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 100, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseWheel", x: 100, y: 200, deltaX: 0, deltaY: 1440 },
      { type: "mousePressed", x: 100 },
      { type: "mouseReleased", x: 100 },
    ],
  },
  {
    name: "modifier changes and drag points",
    inputs: [
      { type: "mouse", action: "move", x: 1, buttons: 0, button: "none" },
      { type: "mouse", action: "move", x: 2, buttons: 0, button: "none", modifiers: 2 },
      { type: "mouse", action: "move", x: 3, buttons: 0, button: "none", modifiers: 2 },
      { type: "mouse", action: "down", x: 3, buttons: 1, button: "left" },
      { type: "mouse", action: "move", x: 4, buttons: 1, button: "left" },
      { type: "mouse", action: "move", x: 5, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 5, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 1, modifiers: 0 },
      { type: "mouseMoved", x: 3, modifiers: 2 },
      { type: "mousePressed", x: 3 },
      { type: "mouseMoved", x: 4 },
      { type: "mouseMoved", x: 5 },
      { type: "mouseReleased", x: 5 },
    ],
  },
  {
    name: "wheel and keyboard boundaries",
    inputs: [
      { type: "mouse", action: "move", x: 1, buttons: 0, button: "none" },
      { type: "wheel", x: 1, deltaY: 20 },
      { type: "wheel", x: 1, deltaY: 30 },
      { type: "mouse", action: "move", x: 2, buttons: 0, button: "none" },
      { type: "key", action: "down", key: "a", code: "KeyA", text: "a" },
      { type: "mouse", action: "move", x: 3, buttons: 0, button: "none" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 1 },
      { type: "mouseWheel", deltaY: 50 },
      { type: "mouseMoved", x: 2 },
      { type: "keyDown", key: "a" },
      { type: "mouseMoved", x: 3 },
    ],
  },
  {
    name: "wheel position, modifier and direction boundaries",
    inputs: [
      { type: "wheel", x: 1, deltaX: 5, deltaY: 10 },
      { type: "wheel", x: 1, deltaX: 5, deltaY: 10 },
      { type: "wheel", x: 2, deltaY: 10 },
      { type: "wheel", x: 2, deltaY: 10, modifiers: 2 },
      { type: "wheel", x: 2, deltaY: -10, modifiers: 2 },
      { type: "wheel", x: 2, deltaY: -10, modifiers: 2 },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseWheel", x: 1, deltaX: 10, deltaY: 20, modifiers: 0 },
      { type: "mouseWheel", x: 2, deltaX: 0, deltaY: 10, modifiers: 0 },
      { type: "mouseWheel", x: 2, deltaY: 10, modifiers: 2 },
      { type: "mouseWheel", x: 2, deltaY: -20, modifiers: 2 },
    ],
  },
  {
    name: "text, navigation and resize boundaries",
    inputs: [
      { type: "mouse", action: "move", x: 1, buttons: 0, button: "none" },
      { type: "text", text: "typed" },
      { type: "mouse", action: "move", x: 2, buttons: 0, button: "none" },
      { type: "navigate", url: "http://localhost:5173/next" },
      { type: "mouse", action: "move", x: 3, buttons: 0, button: "none" },
      { type: "resize", width: 640, height: 480 },
      { type: "mouse", action: "move", x: 4, buttons: 0, button: "none" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 1 },
      { text: "typed" },
      { type: "mouseMoved", x: 2 },
      { type: "mouseMoved", x: 3 },
      { type: "mouseMoved", x: 4 },
    ],
  },
  {
    name: "ambiguous button fields",
    inputs: [
      { type: "mouse", action: "move", x: 1, button: "none" },
      { type: "mouse", action: "move", x: 2, button: "none" },
      { type: "mouse", action: "move", x: 3, buttons: 0 },
      { type: "mouse", action: "move", x: 4, buttons: 0 },
    ],
    expected: [-1, 1, 2, 3, 4].map((x) => ({ type: "mouseMoved", x })),
  },
])("orders streamed input correctly for $name", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const session = contexts[0]!.sessions.at(-1)!;
      const send = session.send.getMockImplementation()!;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()));
      session.send.mockClear();
      session.send.mockImplementationOnce(async (method, input) => {
        started.resolve();
        await finish.promise;
        return send(method, input);
      });
      const running = yield* viewer
        .input({ type: "mouse", action: "move", x: -1, button: "none", buttons: 0 })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.promise(() => started.promise);
      const waiting = yield* Effect.forEach(testCase.inputs, (input) =>
        viewer.input(input).pipe(Effect.forkScoped({ startImmediately: true })),
      );
      finish.resolve();
      yield* Effect.forEach([running, ...waiting], Fiber.join);
      const dispatched = session.send.mock.calls.flatMap(([method, input]) =>
        method.startsWith("Input.") ? [input] : [],
      );
      expect(dispatched).toHaveLength(testCase.expected.length);
      expect(dispatched).toMatchObject(testCase.expected);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("only the controlling viewer's copy and cut keys reach its clipboard", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const clipboard = (queue: typeof viewer.output) =>
        Queue.clear(queue).pipe(
          Effect.map((items) => items.filter((item) => item._tag === "clipboard")),
        );
      pageCopy = "unprompted";
      yield* viewer.input({ type: "mouse", action: "move", x: 10, y: 10 });
      yield* viewer.input({ type: "wheel", x: 10, y: 10, deltaY: 40 });
      yield* viewer.input({ type: "key", action: "down", key: "v", code: "KeyV", modifiers: 4 });
      yield* viewer.input({ type: "unknown" });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      keyCopy = "copied";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      const cdp = contexts[0]!.sessions.at(-1)!;
      expect(cdp.send).toHaveBeenCalledWith(
        "Input.dispatchKeyEvent",
        expect.objectContaining({ key: "c", commands: ["copy"] }),
      );
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "copied" }]);
      keyCopy = "cut";
      yield* viewer.input({ type: "key", action: "down", key: "x", code: "KeyX", modifiers: 2 });
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "cut" }]);
      pageCopy = "left over";
      keyCopy = "";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      expect(yield* clipboard(watcher.output)).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a busy embedded frame does not hold a copy key back from the page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const context = contexts[0]!;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const pageSession = context.sessions.at(-1)!;
      const frame = makeFrame();
      context.page.emit("framenavigated", frame);
      yield* Effect.promise(() => frame.recording.promise);

      // The frame answers its copy read only once the page has the key and the
      // input after it, like a frame busy for longer than the user waits.
      const keyReached = Promise.withResolvers<void>();
      const pageSend = pageSession.send.getMockImplementation()!;
      pageSession.send.mockImplementation(async (method, input) => {
        if (method === "Input.dispatchKeyEvent" && (input as { type?: string }).type === "keyUp")
          keyReached.resolve();
        return pageSend(method, input);
      });
      const frameSession = context.sessions.at(-1)!;
      const frameSend = frameSession.send.getMockImplementation()!;
      frameSession.send.mockImplementation(async (method, input) => {
        if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
          await keyReached.promise;
        }
        return frameSend(method, input);
      });

      keyCopy = "copied";
      const copying = yield* viewer
        .input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* viewer.input({ type: "key", action: "up", key: "c", code: "KeyC", modifiers: 4 });
      yield* Fiber.join(copying);
      expect(pageSession.send).toHaveBeenCalledWith(
        "Input.dispatchKeyEvent",
        expect.objectContaining({ key: "c", commands: ["copy"] }),
      );
      const clipboard = yield* Queue.clear(viewer.output);
      expect(clipboard.filter((item) => item._tag === "clipboard")).toEqual([
        { _tag: "clipboard", text: "copied" },
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([false, true])(
  "a page download is saved, offered to the controller, and listed for the agent (delete fails: %s)",
  (deleteFails) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* Queue.clear(viewer.output);
        const fs = yield* FileSystem.FileSystem;
        const original = `${yield* fs.makeTempDirectoryScoped()}/chromium-download`;
        yield* fs.writeFileString(original, "a,b");
        const released = Promise.withResolvers<void>();
        page.emit("download", {
          failure: async () => null,
          delete: async () => {
            try {
              if (deleteFails) throw new Error("context closed");
              await NodeFSP.rm(original);
            } finally {
              released.resolve();
            }
          },
          saveAs: (path: string) => NodeFSP.copyFile(original, path),
          suggestedFilename: () => "report.csv",
          url: () => 'data:text/csv;charset="a,b",a b\'c',
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
        expect(offered).toMatchObject({ _tag: "download", fileName: "report.csv", sizeBytes: 3 });
        yield* Effect.promise(() => released.promise);
        expect(yield* fs.exists(original)).toBe(deleteFails);
        const file = yield* browser.openDownload({
          threadId: scope.thread.threadId,
          tabId,
          downloadId: offered.id,
        });
        expect(Option.isSome(file) && file.value.fileName).toBe("report.csv");
        expect(yield* fs.readFileString(Option.getOrThrow(file).path)).toBe("a,b");
        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(Option.getOrThrow(file).path)).mode & 0o777).toBe(0o600);
        }
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([
          expect.objectContaining({
            fileName: "report.csv",
            sizeBytes: 3,
            url: "data:text/csv,…",
          }),
        ]);
        expect(
          Option.isNone(
            yield* browser.openDownload({
              threadId: scope.thread.threadId,
              tabId,
              downloadId: "guess",
            }),
          ),
        ).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          const folder = (yield* Path.Path).dirname(Option.getOrThrow(file).path);
          yield* fs.chmod(folder, 0o755);
          page.emit("download", {
            failure: async () => null,
            delete: async () => {},
            saveAs: (path: string) => NodeFSP.writeFile(path, "c"),
            suggestedFilename: () => "again.csv",
            url: () => "https://example.test/again.csv",
          });
          let again = yield* Queue.take(viewer.output);
          while (again._tag !== "download") again = yield* Queue.take(viewer.output);
          expect((yield* fs.stat(folder)).mode & 0o777).toBe(0o700);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a saved download keeps its file extension so clients can open its path", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* Queue.clear(viewer.output);
      page.emit("download", {
        failure: async () => null,
        delete: async () => {},
        saveAs: (path: string) => NodeFSP.writeFile(path, "%PDF-1.4"),
        suggestedFilename: () => "document.pdf",
        url: () => "https://example.test/document.pdf",
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      const saved = status.downloads?.find((entry) => entry.fileName === "document.pdf");
      expect(saved?.path).toMatch(/\.pdf$/);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab showing a data: page reports its URL without the content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const sibling = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      yield* Effect.promise(() => contexts[1]!.page.goto("data:text/html,<p>SIBLING-SECRET</p>"));
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.promise(() => contexts[0]!.page.goto("data:text/html,<p>SECRET-KEY</p>"));
      let event = yield* PubSub.take(events);
      while (
        event.type !== "navigated" ||
        event.tabId !== tabId ||
        event.snapshot.navStatus._tag !== "Success"
      ) {
        event = yield* PubSub.take(events);
      }
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(event.snapshot.navStatus).toMatchObject({ url: "data:text/html,…" });
      expect(status.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === tabId)?.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === sibling.tabId)?.url).toBe(
        "data:text/html,…",
      );
      expect(JSON.stringify([event, status])).not.toContain("SECRET-KEY");
      expect(JSON.stringify([event, status])).not.toContain("SIBLING-SECRET");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["save failed", "oversized"])(
  "a rejected download releases the original and keeps no saved copy (%s)",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        const original = `${yield* fs.makeTempDirectoryScoped()}/chromium-download`;
        yield* fs.writeFileString(original, "a,b");
        let savedPath: string | undefined;
        const released = Promise.withResolvers<void>();
        contexts[0]!.page.emit("download", {
          failure: async () => null,
          delete: async () => {
            await NodeFSP.rm(original);
            released.resolve();
          },
          saveAs: async (path: string) => {
            savedPath = path;
            await NodeFSP.copyFile(original, path);
            if (outcome === "save failed") throw new Error("save interrupted");
            // A sparse file exercises the size limit without writing a GiB of data.
            await NodeFSP.truncate(path, 1024 ** 3 + 1);
          },
          suggestedFilename: () => "report.csv",
          url: () => "blob:http://localhost:5173/1",
        });
        yield* Effect.promise(() => released.promise);
        expect(yield* fs.exists(original)).toBe(false);
        if (savedPath !== undefined) expect(yield* fs.exists(savedPath)).toBe(false);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a restarted server removes the previous run's downloads and keeps its profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const previousTab = path.join(stateDir, "server-browser", "downloads", "previous-tab");
      const profile = path.join(stateDir, "server-browser", "profiles", "default");
      yield* fs.makeDirectory(previousTab, { recursive: true });
      yield* fs.makeDirectory(profile, { recursive: true });
      yield* fs.writeFileString(path.join(previousTab, "report.csv"), "a,b");
      yield* fs.writeFileString(path.join(profile, "Preferences"), "{}");

      yield* Layer.build(ServerBrowser.layer);

      expect(yield* fs.exists(previousTab)).toBe(false);
      expect(yield* fs.readFileString(path.join(profile, "Preferences"))).toBe("{}");
    }),
  ).pipe(Effect.provide(dependencies)),
);

it.effect("a page's file picker goes to the controller and takes its uploaded files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const setFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles,
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ multiple: false, accept: ".csv" });
      const file = (name: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(name) });
      const answer = (chooserId: string) =>
        browser.answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId,
          files: [file("a.csv"), file("b.csv")],
        });
      expect(yield* answer("other")).toBe(false);
      expect(yield* answer(offered.id)).toBe(true);
      expect(setFiles).toHaveBeenCalledExactlyOnceWith([file("a.csv")]);
      let closed = yield* Queue.take(viewer.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(viewer.output);
      expect(closed.id).toBe(offered.id);
      expect(yield* answer(offered.id)).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

/** A controlling viewer on a real Chromium page; `click` presses and releases at a point. */
const realSelectPage = (html: string) =>
  Effect.gen(function* () {
    const chromiumBrowser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ ...testChromiumLaunchOptions(), headless: true })),
      (launched) => Effect.promise(() => launched.close()),
    );
    const context = yield* Effect.promise(() => chromiumBrowser.newContext());
    realContextOverride = context;
    const { browser, tabId } = yield* ready;
    const page = context.pages()[0]!;
    yield* Effect.promise(() => page.setContent(html));
    const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
    yield* viewer.input({ type: "takeControl" });
    yield* Queue.clear(viewer.output);
    const click = (x: number, y: number, modifiers = 0) =>
      Effect.gen(function* () {
        const press = { type: "mouse", button: "left", x, y, clickCount: 1, modifiers };
        yield* viewer.input({ ...press, action: "down", buttons: 1 });
        yield* viewer.input({ ...press, action: "up", buttons: 0 });
      });
    const output = (tag: string) =>
      Queue.clear(viewer.output).pipe(
        Effect.map((items) => items.filter((item) => (item as { _tag: string })._tag === tag)),
      ) as Effect.Effect<Array<{ _tag: string; id: string; options?: unknown }>>;
    const evaluate = (expression: string) => Effect.promise(() => page.evaluate(expression));
    return { page, viewer, click, output, evaluate };
  });

it.live("a click on a native select offers its options to the viewer and takes its choice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Chromium draws the select popup outside the page, so the screencast never shows it.
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 60px; width: 200px; height: 30px">
          <option>One</option><option disabled>Two</option><option selected>Three</option>
        </select>
        <script>
          for (const type of ["input", "change"])
            document.querySelector("select").addEventListener(type, () => {
              document.body.dataset.events = (document.body.dataset.events ?? "") + type + " ";
            });
        </script>`,
      );
      yield* click(140, 75);
      const offers = yield* output("selectMenu");
      expect(offers, "the viewer is offered the select's options").toEqual([
        {
          _tag: "selectMenu",
          id: expect.any(String),
          options: [
            { label: "One", disabled: false },
            { label: "Two", disabled: true },
            { label: "Three", disabled: false },
          ],
          selectedIndex: 2,
          x: 40,
          y: 60,
          width: 200,
          height: 30,
        },
      ]);
      expect(
        yield* evaluate(`document.querySelector("select").matches(":open")`),
        "the native picker stays closed",
      ).toBe(false);
      const chosen = () =>
        evaluate(
          `({ value: document.querySelector("select").value, events: document.body.dataset.events ?? "" })`,
        );
      yield* viewer.input({ type: "selectMenu", id: "unknown", index: 0 });
      expect(yield* chosen()).toEqual({ value: "Three", events: "" });
      yield* viewer.input({ type: "selectMenu", id: offers[0]!.id, index: 0 });
      expect(yield* chosen()).toEqual({ value: "One", events: "input change " });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a select in a same-origin frame is offered where the viewer sees it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const frame = `<body style='margin: 0'><select style='position: absolute; left: 10px; top: 20px; width: 100px; height: 20px'><option>One</option><option selected>Two</option></select>`;
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<iframe style="position: absolute; left: 20px; top: 30px; width: 300px; height: 200px; border: 5px solid; padding: 0; transform: scale(2); transform-origin: 0 0" srcdoc="${frame}"></iframe>
        <iframe sandbox style="position: absolute; left: 20px; top: 500px; width: 300px; height: 200px; border: 0" srcdoc="${frame}"></iframe>`,
      );
      yield* click(100, 100);
      const offers = yield* output("selectMenu");
      expect(offers, "the frame's select is mapped into the streamed viewport").toEqual([
        expect.objectContaining({ selectedIndex: 1, x: 50, y: 80, width: 200, height: 40 }),
      ]);
      yield* viewer.input({ type: "selectMenu", id: offers[0]!.id, index: 0 });
      expect(
        yield* evaluate(
          `document.querySelector("iframe").contentDocument.querySelector("select").value`,
        ),
      ).toBe("One");
      yield* click(80, 535);
      expect(yield* output("selectMenu"), "an opaque-origin frame keeps the native press").toEqual(
        [],
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a relayed select press reaches page handlers, and a page can keep its own press", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { page, viewer, click, output, evaluate } = yield* realSelectPage(
        `<style>
          select { position: absolute; left: 40px; width: 200px; height: 30px }
          #custom, #custom::picker(select) { appearance: base-select }
          #half { appearance: base-select }
          iframe { position: absolute; left: 300px; top: 20px; width: 400px; height: 200px; border: 0 }
        </style>
        <select id="relayed" style="top: 20px"><option>One</option><option>Two</option></select>
        <select id="readonly" style="top: 80px" onmousedown="return false">
          <option>One</option><option>Two</option>
        </select>
        <select id="custom" style="top: 140px"><option>One</option><option>Two</option></select>
        <select id="half" style="top: 200px"><option>One</option><option>Two</option></select>
        <select id="shift" style="top: 260px" onmousedown="if (event.shiftKey) event.preventDefault()">
          <option>One</option><option>Two</option>
        </select>
        <select id="lazy" style="top: 320px"
          onclick="if (!this.dataset.loaded) { this.dataset.loaded = 1; this.innerHTML = '<option>Loaded</option><option>Later</option>'; }">
          <option>Loading</option>
        </select>
        <select id="gone" style="top: 380px" onclick="this.remove()"><option>One</option></select>
        <select id="stopped" style="top: 440px" onmousedown="event.stopPropagation()">
          <option>One</option><option>Two</option>
        </select>
        <select id="stoppedCancelled" style="top: 500px"
          onmousedown="event.preventDefault(); event.stopPropagation()">
          <option>One</option>
        </select>
        <select id="stoppedThenCancelled" style="top: 560px"
          onmousedown="event.stopPropagation(); event.preventDefault()">
          <option>One</option>
        </select>
        <select id="stoppedImmediatelyThenCancelled" style="top: 620px"
          onmousedown="event.stopImmediatePropagation(); event.preventDefault()">
          <option>One</option>
        </select>
        <iframe sandbox srcdoc="<select style='position: absolute; left: 0; top: 0; width: 200px; height: 30px'><option>One</option></select>"></iframe>
        <script>
          for (const select of document.querySelectorAll("select"))
            for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
              select.addEventListener(type, (event) => {
                select.dataset.events =
                  (select.dataset.events ?? "") + type + (event.isTrusted ? "!" : "") + " ";
              });
        </script>`,
      );
      const events = (id: string) =>
        evaluate(`({
          events: document.getElementById("${id}").dataset.events,
          value: document.getElementById("${id}").value,
          open: document.getElementById("${id}").matches(":open"),
        })`);

      yield* click(140, 35);
      expect(yield* output("selectMenu"), "a plain select is offered").toHaveLength(1);
      expect(
        yield* events("relayed"),
        "the page sees the trusted press, never the native popup",
      ).toEqual({
        events: "pointerdown! mousedown! pointerup! mouseup! click! ",
        value: "One",
        open: false,
      });

      yield* click(140, 95);
      expect(yield* output("selectMenu"), "a cancelled press offers nothing").toEqual([]);
      expect(yield* events("readonly")).toEqual({
        events: "pointerdown! mousedown! pointerup! mouseup! click! ",
        value: "One",
        open: false,
      });

      yield* click(140, 215);
      expect(
        yield* output("selectMenu"),
        "a select without a customizable picker still opens a native one",
      ).toHaveLength(1);

      yield* click(140, 155);
      expect(yield* output("selectMenu"), "a customizable select draws its own picker").toEqual([]);
      expect(
        ((yield* events("custom")) as { events: string }).events,
        "the real press reaches it",
      ).toContain("mousedown!");

      yield* click(140, 275, 8);
      expect(yield* output("selectMenu"), "the page sees the press's modifier keys").toEqual([]);

      yield* click(140, 335);
      const [lazy] = yield* output("selectMenu");
      expect(lazy?.options, "options the page's click handler loads are offered").toEqual([
        { label: "Loaded", disabled: false },
        { label: "Later", disabled: false },
      ]);
      yield* viewer.input({ type: "selectMenu", id: lazy!.id, index: 1 });
      expect(yield* evaluate(`document.getElementById("lazy").value`)).toBe("Later");

      yield* click(140, 395);
      expect(yield* output("selectMenu"), "a select its click removed offers nothing").toEqual([]);

      yield* click(140, 455);
      expect(yield* output("selectMenu"), "a press the page stops is still offered").toHaveLength(
        1,
      );
      expect(((yield* events("stopped")) as { open: boolean }).open).toBe(false);

      yield* click(140, 515);
      expect(yield* output("selectMenu"), "a press cancelled before it stops").toEqual([]);

      yield* click(140, 575);
      expect(yield* output("selectMenu"), "a press cancelled after it stops").toEqual([]);

      yield* click(140, 635);
      expect(yield* output("selectMenu"), "a press cancelled after it stops immediately").toEqual(
        [],
      );

      yield* click(340, 35);
      expect(
        yield* output("selectMenu"),
        "a select in a sandboxed frame keeps the real press",
      ).toEqual([]);

      // A loaded page is activated by the server's title read, which Playwright evaluates with a
      // gesture; about:blank skips that read, and content written without a gesture keeps it so.
      yield* Effect.promise(() => page.goto("about:blank"));
      const cdp = yield* Effect.promise(() => page.context().newCDPSession(page));
      yield* Effect.promise(() =>
        cdp.send("Runtime.evaluate", {
          expression: `document.body.innerHTML = \`
            <select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px"
              onmousedown="if (!event.isTrusted) return; event.preventDefault(); document.querySelector('input').showPicker()">
              <option>Upload</option>
            </select><input type="file">\``,
        }),
      );
      yield* Queue.clear(viewer.output);
      yield* click(140, 35);
      let chooser = yield* Queue.take(viewer.output);
      while (chooser._tag !== "fileChooser") chooser = yield* Queue.take(viewer.output);
      expect(chooser._tag, "the press stays trusted and carries the viewer's user activation").toBe(
        "fileChooser",
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a select answer applies the option that was offered, wherever the page moved it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px">
          <option hidden>Pick</option><option>One</option><option selected>Two</option>
          <option style="display: none">Gone</option><optgroup hidden><option>Ghost</option></optgroup>
          <div hidden><option>Wrapped</option></div>
          <option>Three</option>
        </select>`,
      );
      const value = () => evaluate(`document.querySelector("select").value`);

      yield* click(140, 35);
      const [offer] = yield* output("selectMenu");
      expect(offer, "hidden options are not offered").toMatchObject({
        options: [
          { label: "One", disabled: false },
          { label: "Two", disabled: false },
          { label: "Three", disabled: false },
        ],
        selectedIndex: 1,
      });
      yield* evaluate(`(() => {
        const select = document.querySelector("select");
        for (const option of [...select.querySelectorAll(":scope > option")].reverse())
          select.append(option);
      })()`);
      yield* viewer.input({ type: "selectMenu", id: offer!.id, index: 0 });
      expect(yield* value(), "the offered option, not whatever is first now").toBe("One");

      yield* click(140, 35);
      const [second] = yield* output("selectMenu");
      yield* evaluate(
        `[...document.querySelectorAll("option")].find((option) => option.text === "Three").remove()`,
      );
      yield* viewer.input({ type: "selectMenu", id: second!.id, index: 2 });
      expect(yield* value(), "a removed option applies nothing").toBe("One");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("navigating away or releasing control withdraws an offered select menu", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { page, viewer, click, output } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px">
          <option>One</option><option>Two</option>
        </select>`,
      );
      yield* click(140, 35);
      const [offer] = yield* output("selectMenu");
      yield* Effect.promise(() => page.goto("data:text/html,<p>Next page</p>"));
      expect(yield* output("selectMenuClosed")).toEqual([
        { _tag: "selectMenuClosed", id: offer!.id },
      ]);

      yield* Effect.promise(() =>
        page.setContent(
          `<select style="position: absolute; left: 40px; top: 20px; width: 200px; height: 30px">
            <option>One</option></select>`,
        ),
      );
      yield* Queue.clear(viewer.output);
      yield* click(140, 35);
      const [held] = yield* output("selectMenu");
      yield* viewer.input({ type: "releaseControl" });
      expect(yield* output("selectMenuClosed"), "releasing control withdraws its offer").toEqual([
        { _tag: "selectMenuClosed", id: held!.id },
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("overlapping file pickers keep the newer offer answerable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const accept = Promise.withResolvers<string | null>();
      const firstFiles = vi.fn(async (_files: unknown) => {});
      const secondFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ ...fileChooserElement(""), getAttribute: () => accept.promise }),
        setFiles: firstFiles,
      });
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles: secondFiles,
      });
      accept.resolve(".txt");
      let first = yield* Queue.take(viewer.output);
      while (first._tag !== "fileChooser") first = yield* Queue.take(viewer.output);
      let second = yield* Queue.take(viewer.output);
      while (second._tag !== "fileChooser") second = yield* Queue.take(viewer.output);
      expect(second.accept).toBe(".csv");
      expect(
        yield* browser.answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId: second.id,
          files: [{ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from("a") }],
        }),
      ).toBe(true);
      expect(firstFiles).not.toHaveBeenCalled();
      expect(secondFiles).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a detached file picker stays open across same-document navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const pageDocument = {};
      vi.stubGlobal("document", pageDocument);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const detachedInput = { isConnected: false, ownerDocument: pageDocument };
      const navigationProbe = Promise.withResolvers<boolean>();
      const navigationProbeStarted = Promise.withResolvers<void>();
      const navigationProbeFinished = Promise.withResolvers<void>();
      let probeCount = 0;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({
          getAttribute: async () => "",
          evaluate: (probe: (element: typeof detachedInput) => boolean) => {
            probeCount++;
            if (probeCount === 1) return Promise.resolve(probe(detachedInput));
            navigationProbeStarted.resolve();
            return navigationProbe.promise.then((current) => {
              const result = probe(detachedInput);
              navigationProbeFinished.resolve();
              return current && result;
            });
          },
        }),
        setFiles: vi.fn(async (_files: unknown) => {}),
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);

      page.emit("framenavigated", page);
      yield* Effect.promise(() => navigationProbeStarted.promise);
      navigationProbe.resolve(true);
      yield* Effect.promise(() => navigationProbeFinished.promise);
      yield* viewer.input({ type: "releaseControl" });
      let closedAfterNavigation = false;
      let control = yield* Queue.take(viewer.output);
      while (control._tag !== "control" || control.controller === "you") {
        if (control._tag === "fileChooserClosed") closedAfterNavigation = true;
        control = yield* Queue.take(viewer.output);
      }
      expect(closedAfterNavigation).toBe(false);
      yield* viewer.input({ type: "takeControl" });
      let restoredControl = yield* Queue.take(viewer.output);
      while (restoredControl._tag !== "control" || restoredControl.controller !== "you") {
        restoredControl = yield* Queue.take(viewer.output);
      }

      expect(
        yield* browser.answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId: offered.id,
          files: [{ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from("a") }],
        }),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["main", "iframe"])(
  "a file picker closes at %s document commit before DOMContentLoaded",
  (frame) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        const setFiles = vi.fn(async (_files: unknown) => {});
        const probeStarted = Promise.withResolvers<void>();
        const probeSettled = Promise.withResolvers<void>();
        let probeCount = 0;
        page.emit("filechooser", {
          isMultiple: () => false,
          element: () => ({
            getAttribute: async () => "",
            evaluate: () => {
              probeCount++;
              if (probeCount === 1) return Promise.resolve(true);
              probeStarted.resolve();
              return Promise.reject(new Error("Execution context was destroyed")).finally(() =>
                probeSettled.resolve(),
              );
            },
          }),
          setFiles,
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);

        page.emit("framenavigated", frame === "main" ? page : makeFrame());
        yield* Effect.promise(() => probeStarted.promise);
        yield* Effect.promise(() => probeSettled.promise);
        let closed = yield* Queue.take(viewer.output);
        while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(viewer.output);
        expect(closed.id).toBe(offered.id);
        expect(
          yield* browser.answerFileChooser({
            threadId: scope.thread.threadId,
            tabId,
            chooserId: offered.id,
            files: [{ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from("a") }],
          }),
        ).toBe(false);
        expect(setFiles).not.toHaveBeenCalled();
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a file picker closes when its page is replaced while control changes hands", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const first = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "takeControl" });
      const current = Promise.withResolvers<boolean>();
      const probeStarted = Promise.withResolvers<void>();
      let probeCount = 0;
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({
          getAttribute: async () => "",
          evaluate: () => {
            probeCount++;
            if (probeCount === 1) return Promise.resolve(true);
            probeStarted.resolve();
            return current.promise;
          },
        }),
        setFiles: vi.fn(async (_files: unknown) => {}),
      });
      let offered = yield* Queue.take(first.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(first.output);

      page.emit("framenavigated", page);
      yield* Effect.promise(() => probeStarted.promise);
      const second = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "releaseControl" });
      yield* second.input({ type: "takeControl" });
      let reoffered = yield* Queue.take(second.output);
      while (reoffered._tag !== "fileChooser") reoffered = yield* Queue.take(second.output);
      current.resolve(false);
      let closed = yield* Queue.take(second.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(second.output);
      expect(closed.id).toBe(reoffered.id);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.fileChooser).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a file picker is not offered after its document changes while reading accept", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const accept = Promise.withResolvers<string | null>();
      const acceptRead = Promise.withResolvers<void>();
      const current = Promise.withResolvers<boolean>();
      const probeStarted = Promise.withResolvers<void>();
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({
          getAttribute: () => {
            acceptRead.resolve();
            return accept.promise;
          },
          evaluate: () => {
            probeStarted.resolve();
            return current.promise;
          },
        }),
        setFiles: vi.fn(async (_files: unknown) => {}),
      });

      yield* Effect.promise(() => acceptRead.promise);
      page.emit("framenavigated", page);
      accept.resolve("");
      yield* Effect.promise(() => accept.promise);
      yield* Effect.promise(() => probeStarted.promise);
      current.resolve(false);
      yield* Effect.promise(() => current.promise);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.fileChooser).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("only the current controller can answer a file picker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const first = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "takeControl" });
      const setFiles = vi.fn(async (_files: unknown) => {});
      contexts[0]!.page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(""),
        setFiles,
      });
      let offered = yield* Queue.take(first.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(first.output);
      const second = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* first.input({ type: "releaseControl" });
      yield* second.input({ type: "takeControl" });
      const answered = yield* browser.answerFileChooser({
        threadId: scope.thread.threadId,
        tabId,
        chooserId: offered.id,
        files: [{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") }],
      });
      expect(answered).toBe(false);
      expect(setFiles).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "desktop viewers get the page's CSS size and keep the last one a read cannot measure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Each page size read waits here for its answer.
        const reads = yield* Queue.unbounded<PromiseWithResolvers<Record<string, unknown>>>();
        const deferReads = () => {
          desktopSizeAnswer = () => {
            const read = Promise.withResolvers<Record<string, unknown>>();
            Queue.offerUnsafe(reads, read);
            return read.promise;
          };
        };
        deferReads();
        const { viewer, cdp, context } = yield* openDesktopViewer;
        const answer = (width: number, height: number) => ({
          result: { value: { width, height } },
        });
        const resized = () => cdp.emitAsync("Page.frameResized");
        // The read on attach never answers and gives up with no size to send.
        const blocked = yield* Queue.take(reads);
        yield* TestClock.adjust("1 second");
        // The next page load measures again.
        desktopSizeAnswer = null;
        yield* Effect.promise(() => cdp.emitAsync("Page.loadEventFired"));
        expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual(["1920x1080"]);
        // While a dialog is open nothing reads. The host closing it clears it, and since
        // closing resizes nothing, the close itself remeasures.
        deferReads();
        context.page.emit("dialog", {
          type: () => "alert",
          message: () => "",
          defaultValue: () => "",
        });
        yield* Effect.promise(resized);
        expect(yield* Queue.size(reads)).toBe(0);
        desktopSizeAnswer = null;
        yield* Effect.promise(() => cdp.emitAsync("Page.javascriptDialogClosed"));
        expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual([
          "1920x1080",
          "1920x1080",
        ]);
        // The late answer, a read a navigation breaks and a hidden webview keep the last size.
        blocked.resolve(answer(100, 100));
        deferReads();
        const navigated = resized();
        (yield* Queue.take(reads)).reject(new Error("Cannot find context with specified id"));
        yield* Effect.promise(() => navigated);
        const hidden = resized();
        (yield* Queue.take(reads)).resolve(answer(0, 0));
        yield* Effect.promise(() => hidden);
        expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual([
          "1920x1080",
          "1920x1080",
        ]);
        // Resizes during a read share one more read, so the newest size arrives last.
        const first = resized();
        const firstRead = yield* Queue.take(reads);
        const burst = Promise.all([resized(), resized()]);
        firstRead.resolve(answer(800, 500));
        (yield* Queue.take(reads)).resolve(answer(1000, 600));
        expect(yield* Queue.size(reads)).toBe(0);
        yield* Effect.promise(() => Promise.all([first, burst]));
        expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual([
          "800x500",
          "1000x600",
          "1000x600",
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("a snapshot's console entries include what the page threw and never caught", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const chromiumBrowser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ headless: true })),
        (launched) => Effect.promise(() => launched.close()),
      );
      const context = yield* Effect.promise(() => chromiumBrowser.newContext());
      realContextOverride = context;
      const { broker, tabId } = yield* ready;
      const page = context.pages()[0]!;
      yield* Effect.promise(() =>
        page.setContent(`<button onclick="cart.total()">Total</button>
          <script>console.error("Cart failed to load")</script>`),
      );
      yield* Effect.promise(() =>
        Promise.all([page.waitForEvent("pageerror"), page.click("button")]),
      );
      const { consoleEntries } = yield* broker.invoke<PreviewAutomationSnapshotMetadata>({
        scope,
        tabId,
        operation: "snapshot",
        input: { pixelsRequired: false },
      });
      expect(consoleEntries.map(({ level, text }) => ({ level, text }))).toEqual([
        { level: "error", text: "Cart failed to load" },
        { level: "error", text: "Uncaught ReferenceError: cart is not defined" },
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([
  {
    operation: "navigate" as const,
    input: { url: "http://preview.test/next" },
    dialog: "beforeunload",
  },
  { operation: "evaluate" as const, input: { expression: "alert('hi')" }, dialog: "alert" },
])("$operation returns when the page opens a dialog", ({ operation, input, dialog }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const chromiumBrowser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ headless: true })),
        (launched) => Effect.promise(() => launched.close()),
      );
      const context = yield* Effect.promise(() => chromiumBrowser.newContext());
      realContextOverride = context;
      const { broker, tabId } = yield* ready;
      const page = context.pages()[0]!;
      yield* Effect.promise(async () => {
        await context.route("http://preview.test/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<input><script>onbeforeunload = (event) => event.preventDefault()</script>",
          }),
        );
        await page.goto("http://preview.test/");
        // Chromium only asks before leaving a page the user has interacted with.
        await page.locator("input").press("a");
      });
      const outcome = yield* broker
        .invoke({ scope, tabId, operation, input, timeoutMs: 2_000 })
        .pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "returned" }));
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.dialog?.type).toBe(dialog);
      expect(outcome).not.toBe("PreviewAutomationTimeoutError");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("opening a new tab returns when its page opens a dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const chromiumBrowser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ headless: true })),
        (launched) => Effect.promise(() => launched.close()),
      );
      const context = yield* Effect.promise(() => chromiumBrowser.newContext());
      realContextOverride = context;
      yield* Effect.promise(() =>
        context.route("http://preview.test/**", (route) =>
          route.fulfill({ contentType: "text/html", body: "<script>alert('hi')</script>" }),
        ),
      );
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      const opened = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: "http://preview.test/", show: false },
          timeoutMs: 30_000,
        })
        .pipe(Effect.timeout("10 seconds"));
      expect(opened.dialog).toMatchObject({ type: "alert", message: "hi" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a select that page handlers leave empty or unopenable offers no menu", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { click, output } = yield* realSelectPage(
        `<select id="emptied" style="position: absolute; left: 40px; top: 60px; width: 200px; height: 30px">
          <option>One</option><option>Two</option>
        </select>
        <select id="disabled" style="position: absolute; left: 40px; top: 160px; width: 200px; height: 30px">
          <option>One</option>
        </select>
        <script>
          emptied.addEventListener("mousedown", () => {
            for (const option of emptied.options) option.hidden = true;
          });
          disabled.addEventListener("mousedown", () => { disabled.disabled = true; });
        </script>`,
      );
      yield* click(140, 75);
      expect(yield* output("selectMenu"), "every option was hidden").toEqual([]);
      yield* click(140, 175);
      expect(yield* output("selectMenu"), "the select was disabled").toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a desktop tab offers the desktop its newest viewer's size while the setting is fill",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        // Lets the browser subscribe to manager events, as `ready` does.
        yield* Effect.yieldNow;
        const first = yield* Scope.make();
        const { tabId, viewer } = yield* openDesktopViewer.pipe(Scope.provide(first));
        yield* viewer.input({ type: "resize", width: 1200, height: 900 });
        yield* viewer.input({
          type: "viewport",
          setting: { _tag: "freeform", width: 390, height: 844 },
        });
        // A fixed setting wins, and the viewer's size waits until fill returns.
        yield* viewer.input({ type: "resize", width: 1000, height: 700 });
        yield* viewer.input({ type: "viewport", setting: { _tag: "fill" } });
        const [second, third] = [yield* Scope.make(), yield* Scope.make()];
        yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(second));
        yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(third));
        yield* Scope.close(second, Exit.void);
        yield* Scope.close(first, Exit.void);
        expect(desktopViewerSizes).toEqual(["1200x900", null, "1000x700", "1000x700", null]);
        // A released tab holds no size, so a viewer leaving after it offers none.
        yield* Effect.promise(() => desktopDetachReady.promise);
        desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
        yield* Effect.promise(() => desktopReleased.promise);
        yield* Scope.close(third, Exit.void);
        expect(desktopViewerSizes).toHaveLength(5);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a desktop tab offers its viewer's size when the setting changes elsewhere", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      // Lets the browser subscribe to manager events, as `ready` does.
      yield* Effect.yieldNow;
      const { tabId, viewer } = yield* openDesktopViewer;
      yield* viewer.input({ type: "resize", width: 1200, height: 900 });
      // An agent or another client changes the setting through the manager, not this viewer.
      const resize = (viewport: PreviewViewportSetting) =>
        Effect.gen(function* () {
          const offered = new Promise((resolve) => desktopViewerSizeOffers.once("offer", resolve));
          yield* manager.resize({ threadId: scope.thread.threadId, tabId, viewport });
          yield* Effect.promise(() => offered);
        });
      yield* resize({ _tag: "freeform", width: 390, height: 844 });
      yield* viewer.input({ type: "resize", width: 1000, height: 700 });
      yield* resize({ _tag: "fill" });
      expect(desktopViewerSizes).toEqual(["1200x900", null, "1000x700"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a desktop tab stops using a viewer's size once that viewer releases control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { viewer } = yield* openDesktopViewer;
      yield* viewer.input({ type: "resize", width: 1200, height: 900 });
      yield* viewer.input({ type: "releaseControl" });
      expect(desktopViewerSizes).toEqual(["1200x900", null]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a desktop tab reports the size the desktop draws after a resize", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const failReads = () => Promise.reject(new Error("Cannot find context with specified id"));
      desktopSizeAnswer = failReads;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      const { context } = desktopConnections.at(-1)!;
      const cdp = context.sessions[0]!;
      const events = yield* manager.subscribeEvents;
      const status = broker
        .invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} })
        .pipe(Effect.map((result) => result.viewport));
      // The desktop draws the new size once the session update reaches it.
      const resize = (input: Record<string, unknown>, width: number, height: number) =>
        Effect.gen(function* () {
          const result = yield* broker
            .invoke<PreviewAutomationResizeResult>({ scope, tabId, operation: "resize", input })
            .pipe(Effect.forkScoped);
          let event = yield* PubSub.take(events);
          while (event.type !== "resized" || event.tabId !== tabId) {
            event = yield* PubSub.take(events);
          }
          Object.assign(context.cssViewport, { width, height });
          yield* Effect.promise(() => cdp.emitAsync("Page.frameResized"));
          return (yield* Fiber.join(result)).viewport;
        });

      // A size no read measured after the resize is unknown, never a default or the last one.
      expect(
        yield* resize({ mode: "freeform", width: 900, height: 600 }, 900, 600),
      ).toBeUndefined();
      // A hidden guest takes the new size only while the desktop paints it, which a capture asks for.
      expect(cdp.send).toHaveBeenCalledWith(
        "Page.captureScreenshot",
        expect.objectContaining({ clip: expect.anything() }),
      );
      desktopSizeAnswer = null;
      expect(yield* resize({ mode: "freeform", width: 1280, height: 760 }, 1280, 760)).toEqual({
        width: 1280,
        height: 760,
      });
      desktopSizeAnswer = failReads;
      expect(yield* status).toEqual({ width: 1280, height: 760 });
      expect(
        yield* resize({ mode: "freeform", width: 1000, height: 700 }, 1000, 700),
      ).toBeUndefined();
      desktopSizeAnswer = null;
      // A page can keep another size than the fixed one asked for; both report the page's.
      expect(yield* resize({ mode: "freeform", width: 844, height: 390 }, 560, 760)).toEqual({
        width: 560,
        height: 760,
      });
      expect(yield* status).toEqual({ width: 560, height: 760 });
      const unpainted = Promise.withResolvers<void>();
      heldStill = () => unpainted.promise;
      // Fill asks for no size, so a page that keeps its size without a resize is not undrawn.
      const kept = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "fill" },
        })
        .pipe(Effect.forkScoped);
      let keptEvent = yield* PubSub.take(events);
      while (keptEvent.type !== "resized" || keptEvent.tabId !== tabId) {
        keptEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(kept)).viewport).toEqual({ width: 560, height: 760 });
      // A desktop that never draws the new size, such as a minimized window, fails the resize.
      const undrawn = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "freeform", width: 1440, height: 900 },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      let undrawnEvent = yield* PubSub.take(events);
      while (undrawnEvent.type !== "resized" || undrawnEvent.tabId !== tabId) {
        undrawnEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect(Exit.isFailure(yield* Fiber.join(undrawn))).toBe(true);
      // The same size again still waits for a draw rather than reporting the old size.
      const retried = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "freeform", width: 1440, height: 900 },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      let retriedEvent = yield* PubSub.take(events);
      while (retriedEvent.type !== "resized" || retriedEvent.tabId !== tabId) {
        retriedEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect(Exit.isFailure(yield* Fiber.join(retried))).toBe(true);
      heldStill = null;
      unpainted.resolve();
      expect(yield* resize({ mode: "fill" }, 1234, 700)).toEqual({ width: 1234, height: 700 });
      // No page resize or load since that read, so status answers without reading again.
      let reads = 0;
      desktopSizeAnswer = async () => {
        reads += 1;
        return { result: { value: { width: 1, height: 1 } } };
      };
      expect(yield* status).toEqual({ width: 1234, height: 700 });
      expect(reads).toBe(0);
      // A status during a read waits for it rather than answer the size before it.
      const pending = yield* Queue.unbounded<PromiseWithResolvers<Record<string, unknown>>>();
      const heldAnswer = () => {
        const read = Promise.withResolvers<Record<string, unknown>>();
        Queue.offerUnsafe(pending, read);
        return read.promise;
      };
      desktopSizeAnswer = heldAnswer;
      const answer = (width: number, height: number) => ({ result: { value: { width, height } } });
      const refill = broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "fill" },
        })
        .pipe(
          Effect.map((result) => result.viewport),
          Effect.forkScoped,
        );
      // Status reads the URL just before it picks the size.
      const url = context.page.url();
      using urlRead = vi.spyOn(context.page, "url");
      const startStatus = Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        urlRead.mockImplementationOnce(() => {
          started.resolve();
          return url;
        });
        const fiber = yield* Effect.forkScoped(status);
        yield* Effect.promise(() => started.promise);
        return fiber;
      });
      const filled = yield* refill;
      const read = yield* Queue.take(pending);
      const during = yield* startStatus;
      read.resolve(answer(1100, 650));
      expect(yield* Fiber.join(during)).toEqual({ width: 1100, height: 650 });
      expect(yield* Fiber.join(filled)).toEqual({ width: 1100, height: 650 });
      // A page resize during that read makes its answer old: status reads again, and the
      // resize result has no size.
      const outdated = yield* refill;
      const oldRead = yield* Queue.take(pending);
      const later = yield* startStatus;
      yield* Effect.promise(() => cdp.emitAsync("Page.frameResized"));
      desktopSizeAnswer = async () => answer(1000, 600);
      oldRead.resolve(answer(1100, 650));
      expect(yield* Fiber.join(later)).toEqual({ width: 1000, height: 600 });
      expect(yield* Fiber.join(outdated)).toBeUndefined();
      // So does a load during that read, which may have measured the page before it.
      desktopSizeAnswer = heldAnswer;
      const reloaded = yield* refill;
      const pageRead = yield* Queue.take(pending);
      const navigated = yield* startStatus;
      yield* Effect.promise(() => cdp.emitAsync("Page.loadEventFired"));
      desktopSizeAnswer = async () => answer(900, 560);
      pageRead.resolve(answer(1000, 600));
      expect(yield* Fiber.join(navigated)).toEqual({ width: 900, height: 560 });
      expect(yield* Fiber.join(reloaded)).toBeUndefined();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("tells a desktop tab's viewers when the desktop closes a dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { viewer, context, cdp } = yield* openDesktopViewer;
      context.page.emit("dialog", {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: async () => undefined,
        dismiss: async () => undefined,
      });
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({
          _tag: "control",
          dialog: expect.objectContaining({ type: "beforeunload" }),
        }),
      );
      // The person at the desktop answered it there, so no viewer did.
      yield* Effect.promise(() => cdp.emitAsync("Page.javascriptDialogClosed"));
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({ _tag: "control", dialog: null }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a stalled desktop viewer still gets its size, control and reconnect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId, viewer, context, resize } = yield* openDesktopViewer;
      const output =
        viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
      // Ready once the sizes measured on attach and on a first resize both arrived.
      yield* resize(1920, 1080);
      expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual([
        "1920x1080",
        "1920x1080",
      ]);
      yield* Effect.promise(() => desktopDetachReady.promise);
      yield* viewer.input({ type: "takeControl" });
      context.page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles: vi.fn(async () => {}),
      });
      let chooser = yield* Queue.take(viewer.output);
      while (chooser._tag !== "fileChooser") chooser = yield* Queue.take(viewer.output);
      yield* Queue.clear(viewer.output);
      // A resize compacts a full backlog but keeps control, the open picker and
      // one-time notifications in order.
      yield* viewer.input({ type: "takeControl" });
      const notifications: Array<ServerBrowser.ServerBrowserViewerOutput> = [
        { _tag: "fileChooserClosed", id: "chooser-0" },
        { _tag: "popup", tabId: "popup-1" },
        { _tag: "download", id: "download-1", fileName: "report.csv", sizeBytes: 3 },
        { _tag: "clipboard", text: "copied" },
      ];
      for (const item of notifications) Queue.offerUnsafe(output, item);
      let acked = stallViewer(viewer);
      yield* resize(1000, 600);
      expect(yield* Queue.takeAll(viewer.output)).toEqual([
        chooser,
        ...notifications,
        expect.objectContaining({ _tag: "control", controller: "you" }),
        { _tag: "viewport", width: 1000, height: 600 },
      ]);
      yield* acked;
      // A control change keeps only the newest size.
      yield* resize(900, 500);
      yield* resize(1200, 700);
      acked = stallViewer(viewer);
      yield* viewer.input({ type: "releaseControl" });
      expect(yield* Queue.takeAll(viewer.output)).toEqual([
        expect.objectContaining({ _tag: "control", controller: "unclaimed" }),
        { _tag: "viewport", width: 1200, height: 700 },
      ]);
      yield* acked;
      // Notifications that no longer fit go oldest first, never the size.
      let copies = 0;
      while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `copy ${copies}` })) copies++;
      yield* resize(1000, 600);
      const compacted = yield* Queue.takeAll(viewer.output);
      expect(compacted.at(0)).toEqual({ _tag: "clipboard", text: "copy 1" });
      expect(compacted.at(-1)).toEqual({ _tag: "viewport", width: 1000, height: 600 });
      // The desktop takes the page back; a resize after it cannot bury the reconnect.
      acked = stallViewer(viewer);
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
      yield* Effect.promise(() => desktopReleased.promise);
      yield* resize(1000, 600);
      expect(yield* Queue.takeAll(viewer.output)).toEqual([{ _tag: "reconnect" }]);
      yield* acked;
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("the tab the desktop shows is visible and picked for agents without a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const openDesktopTab = Effect.fn("openDesktopTab")(function* (url: string) {
        desktopRendersNext = true;
        const opened = yield* manager.open({
          threadId: scope.thread.threadId,
          url,
          runtime: "server",
        });
        const tabId = PreviewTabId.make(opened.tabId);
        yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
        return tabId;
      });
      const recentTab = yield* openDesktopTab("http://localhost:5173/recent");
      const shownTab = yield* openDesktopTab("http://localhost:5173/shown");
      // Opened first and used last, so recency or insertion order alone picks it.
      yield* broker.invoke({ scope, tabId: recentTab, operation: "status", input: {} });

      shownDesktopTabs.add(shownTab);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "status",
        input: {},
      });
      expect(status).toMatchObject({
        tabId: shownTab,
        visible: true,
        tabs: [
          expect.objectContaining({ tabId: recentTab, visible: false }),
          expect.objectContaining({ tabId: shownTab, visible: true }),
        ],
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "agents read a human's tab with no arguments and act on it only while nobody drives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const opened = yield* manager.open({
          threadId: scope.thread.threadId,
          url: "http://localhost:5173/mine",
          runtime: "server",
        });
        const tabId = PreviewTabId.make(opened.tabId);
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
        });
        expect(status).toMatchObject({
          tabId,
          control: { owner: "human", ownedByCaller: false },
        });
        expect(status.tabs).toEqual([
          expect.objectContaining({ tabId, owner: "human", ownedByCaller: false, visible: true }),
        ]);
        const evaluated = yield* broker
          .invoke<void>({ scope, operation: "evaluate", input: { expression: "read()" } })
          .pipe(Effect.flip);
        expect(evaluated).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const refused = yield* broker
          .invoke<void>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: "http://localhost:5173/agent" },
          })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        yield* viewer.input({ type: "releaseControl" });
        const released = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(released.control).toMatchObject({ owner: "unclaimed", ownedByCaller: false });
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/agent" },
        });
        expect(contexts[0]!.page.goto).toHaveBeenCalledWith(
          "http://localhost:5173/agent",
          expect.anything(),
        );
        yield* viewer.input({ type: "takeControl" });
        const retaken = yield* broker
          .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
          .pipe(Effect.flip);
        expect(retaken).toMatchObject({ reason: "humanControl" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("preview_open reports a tab it shows as visible once the client attaches", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      // Like a real client, the stream attaches asynchronously after the reveal request arrives.
      yield* Effect.gen(function* () {
        let event;
        do event = yield* PubSub.take(events);
        while (event.type !== "navigated" || !event.snapshot.revealRequest);
        yield* browser.attachViewer(viewerInput(event.tabId, false)).pipe(Effect.forkScoped);
      }).pipe(Effect.forkScoped);

      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, open: true },
      });

      expect(opened.visible).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("preview_open reports a hidden desktop tab it reveals as visible", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const created = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, open: false },
      });
      const tabId = PreviewTabId.make(created.tabId!);
      expect(created.visible).toBe(false);
      // Like the desktop renderer, the docked panel reports the tab shown after the reveal arrives.
      yield* Effect.gen(function* () {
        let event;
        do event = yield* PubSub.take(events);
        while (event.type !== "navigated" || !event.snapshot.revealRequest);
        // The report crosses the client, the desktop main process and its pipe, so it lands a task later.
        yield* Effect.yieldNow;
        yield* Effect.sync(() => shownDesktopTabs.add(tabId));
      }).pipe(Effect.forkScoped);

      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "open",
        input: { open: true },
      });

      expect(opened.visible).toBe(true);
      expect(opened.tabs).toEqual([expect.objectContaining({ tabId, visible: true })]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("browser automation stays available without an open tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const emptyScope = {
        ...scope,
        thread: { ...scope.thread, threadId: ThreadId.make("empty-browser-thread") },
      };
      const empty = yield* broker.invoke<PreviewAutomationStatus>({
        scope: emptyScope,
        operation: "status",
        input: {},
      });
      expect(empty).toMatchObject({ available: true, visible: false, tabId: null });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      const closed = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(closed).toMatchObject({ available: true, visible: false, tabId: null });
      expect(contexts).toHaveLength(1);
      const reopened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { open: false },
      });
      expect(reopened.available).toBe(true);
      expect(reopened.tabId).not.toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a session's own tab stays its default while other sessions' tabs are listed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId, owner: "agent", ownedByCaller: true }),
          expect.objectContaining({ tabId: other.tabId, owner: "agent", ownedByCaller: false }),
        ]),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "preview_open picks a reported profile by id or name and defaults to the reported one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const reportProfiles = yield* browser.profileReporter;
        yield* reportProfiles({
          profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
          defaultProfileId: "profile-work",
        });
        const openWith = (profileId?: string) =>
          broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              reuseExistingTab: false,
              show: false,
              ...(profileId === undefined ? {} : { profileId }),
            },
          });
        const byDefault = yield* openWith();
        const byName = yield* openWith("WORK");
        const byId = yield* openWith("incognito");
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        const profileOf = (tabId: string | null) =>
          sessions.find((session) => session.tabId === tabId)?.profileId;
        expect(profileOf(byDefault.tabId)).toBe("profile-work");
        expect(profileOf(byName.tabId)).toBe("profile-work");
        expect(profileOf(byId.tabId)).toBe("incognito");
        expect(contextRequests).toEqual([
          { profileId: "profile-work", isolated: false },
          { profileId: "profile-work", isolated: false },
          { profileId: "incognito", isolated: true },
        ]);
        expect(byDefault).toMatchObject({
          defaultProfileId: "profile-work",
          profiles: [
            { id: "default", name: "Default" },
            { id: "incognito", name: "Incognito", incognito: true },
            { id: "profile-work", name: "Work" },
          ],
        });
        const unknown = yield* openWith("Personal").pipe(Effect.flip);
        expect(unknown).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          reason:
            'No browser profile is named "Personal". Use one of: Default (id default), Incognito (id incognito), Work (id profile-work).',
        });
      }),
    ).pipe(Effect.provide(layer)),
);

// Holds the next profile save at its temp-file cleanup, after the rename, until released.
const gateSaveCleanup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cleanupStarted = yield* Deferred.make<void>();
  const releaseCleanup = yield* Deferred.make<void>();
  let paused = false;
  return {
    cleanupStarted,
    releaseCleanup,
    pauseNext: () => {
      paused = true;
    },
    fs: FileSystem.FileSystem.of({
      ...fs,
      remove: (target, options) =>
        fs.remove(target, options).pipe(
          Effect.tap(() => {
            if (!paused) return Effect.void;
            paused = false;
            return Deferred.succeed(cleanupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup)),
            );
          }),
        ),
    }),
  };
});

it.effect(
  "an agent opens a reported profile after a restart, before any client reports again",
  () =>
    Effect.gen(function* () {
      const gate = yield* gateSaveCleanup;
      const persistent = (name: string) =>
        ({ id: `profile-${name.toLowerCase()}`, name, kind: "persistent" }) as const;
      // Together the two clients report more profiles than one report may hold.
      const fromA = [
        persistent("Work"),
        ...Array.from({ length: 12 }, (_, n) => persistent(`A${n}`)),
      ];
      const fromB = [
        persistent("Shared"),
        ...Array.from({ length: 12 }, (_, n) => persistent(`B${n}`)),
      ];
      yield* Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const clientA = yield* Scope.make();
        const reportFromA = yield* browser.profileReporter.pipe(
          Effect.provideService(Scope.Scope, clientA),
        );
        const reportFromB = yield* browser.profileReporter;
        const reportFromC = yield* browser.profileReporter;
        yield* reportFromA({ profiles: fromA, defaultProfileId: "profile-work" });
        gate.pauseNext();
        const savingB = yield* reportFromB({
          profiles: fromB,
          defaultProfileId: "profile-shared",
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        // A save that ends without reaching the gate fails the test instead of hanging it.
        yield* Effect.raceFirst(
          Deferred.await(gate.cleanupStarted),
          Fiber.join(savingB).pipe(
            Effect.andThen(Effect.die("save finished before the cleanup gate")),
          ),
        );
        // C's save waits behind B's while the client that reported Work disconnects, as at shutdown.
        const savingC = yield* reportFromC({
          profiles: [],
          defaultProfileId: "profile-shared",
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Scope.close(clientA, Exit.void);
        yield* Deferred.succeed(gate.releaseCleanup, undefined);
        yield* Fiber.join(savingB);
        yield* Fiber.join(savingC);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.fresh(ServerBrowser.layer).pipe(
            Layer.provide(Layer.succeed(FileSystem.FileSystem, gate.fs)),
          ),
        ),
      );

      const restarted = yield* Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* ServerBrowser.ServerBrowser;
        yield* Effect.yieldNow;
        return yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, profileId: "Work" },
        });
      }).pipe(Effect.provide(Layer.fresh(ServerBrowser.layer)));

      expect(contextRequests).toEqual([{ profileId: "profile-work", isolated: false }]);
      expect(restarted.tabs).toMatchObject([{ profileId: "profile-work" }]);
      expect(restarted).toMatchObject({
        defaultProfileId: "profile-shared",
        profiles: [
          { id: "default", name: "Default" },
          { id: "incognito", name: "Incognito", incognito: true },
          ...[...fromA, ...fromB].map(({ id, name }) => ({ id, name })),
        ],
      });
    }).pipe(Effect.provide(dependencies)),
);

it.effect("warns at startup about a saved profile catalog it cannot read or decode", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const savedPath = path.join(stateDir, "server-browser", "reported-profiles.json");
    const startupWarnings = (saved: "missing" | "empty" | "invalid" | "unreadable") =>
      Effect.gen(function* () {
        const messages: string[] = [];
        yield* fs.remove(savedPath, { recursive: true, force: true });
        yield* fs.makeDirectory(path.dirname(savedPath), { recursive: true });
        if (saved === "empty") yield* fs.writeFileString(savedPath, "");
        if (saved === "invalid") yield* fs.writeFileString(savedPath, "{");
        if (saved === "unreadable") yield* fs.makeDirectory(savedPath);
        const logger = Logger.make(({ message }) => {
          messages.push(String(message));
        });
        yield* ServerBrowser.ServerBrowser.pipe(
          Effect.provide(
            Layer.fresh(ServerBrowser.layer).pipe(
              Layer.provide(Logger.layer([logger], { mergeWithExisting: false })),
            ),
          ),
        );
        return messages.filter((message) => message.includes("saved browser profiles"));
      });

    expect(yield* startupWarnings("missing")).toEqual([]);
    expect(yield* startupWarnings("empty")).toEqual([]);
    expect(yield* startupWarnings("invalid")).toEqual([
      expect.stringContaining("ignoring invalid saved browser profiles"),
    ]);
    expect(yield* startupWarnings("unreadable")).toEqual([
      expect.stringContaining("failed to read saved browser profiles"),
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("a report interrupted while an earlier save holds the lock is still saved", () =>
  Effect.gen(function* () {
    const gate = yield* gateSaveCleanup;
    const work = { id: "profile-work", name: "Work", kind: "persistent" } as const;
    const late = { id: "profile-late", name: "Late", kind: "persistent" } as const;
    yield* Effect.gen(function* () {
      const report = yield* (yield* ServerBrowser.ServerBrowser).profileReporter;
      gate.pauseNext();
      const saving = yield* report({ profiles: [work], defaultProfileId: "profile-work" }).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Effect.raceFirst(
        Deferred.await(gate.cleanupStarted),
        Fiber.join(saving).pipe(
          Effect.andThen(Effect.die("save finished before the cleanup gate")),
        ),
      );
      // The client disconnects while its report waits for the save in progress.
      const waiting = yield* report({
        profiles: [work, late],
        defaultProfileId: "profile-late",
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      waiting.interruptUnsafe();
      yield* Deferred.succeed(gate.releaseCleanup, undefined);
      yield* Fiber.join(saving);
      yield* Fiber.await(waiting);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.fresh(ServerBrowser.layer).pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, gate.fs)),
        ),
      ),
    );

    const restarted = yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      return yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId: "Late" },
      });
    }).pipe(Effect.provide(Layer.fresh(ServerBrowser.layer)));

    expect(restarted).toMatchObject({
      defaultProfileId: "profile-late",
      tabs: [{ profileId: "profile-late" }],
    });
  }).pipe(Effect.provide(dependencies)),
);

it.effect("profiles reported by one client survive another client's report", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker } = yield* ready;
      contextRequests.length = 0;
      const work = { id: "profile-work", name: "Work", kind: "persistent" } as const;
      const shared = { id: "profile-shared", name: "Shared", kind: "persistent" } as const;
      const openWork = () =>
        broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, profileId: work.id },
        });
      const reportFromA = yield* browser.profileReporter;
      const clientB = yield* Scope.make();
      const reportFromB = yield* browser.profileReporter.pipe(
        Effect.provideService(Scope.Scope, clientB),
      );
      yield* reportFromA({ profiles: [work, shared], defaultProfileId: work.id });
      yield* reportFromB({ profiles: [shared], defaultProfileId: shared.id });
      expect(yield* openWork()).toMatchObject({
        defaultProfileId: shared.id,
        profiles: [
          { id: "default", name: "Default" },
          { id: "incognito", name: "Incognito", incognito: true },
          { id: work.id, name: work.name },
          { id: shared.id, name: shared.name },
        ],
      });
      expect(contextRequests).toEqual([{ profileId: work.id, isolated: false }]);
      yield* Scope.close(clientB, Exit.void);
      expect(yield* openWork()).toMatchObject({ defaultProfileId: work.id });
      yield* reportFromA({ profiles: [shared], defaultProfileId: shared.id });
      const removed = yield* openWork().pipe(Effect.flip);
      expect(removed).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason:
          'No browser profile is named "profile-work". Use one of: Default (id default), Incognito (id incognito), Shared (id profile-shared).',
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { budget: "agent", limit: 8 },
  { budget: "server", limit: 32 },
])("opens and popups reserve the $budget budget before session creation", ({ budget, limit }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = (target = scope) =>
        broker.invoke<PreviewAutomationStatus>({
          scope: target,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
      for (let index = 1; index < limit - 3; index++) {
        yield* open(budget === "agent" ? scope : asSession(`other-${Math.floor(index / 8)}`));
      }

      const sessionGate = Promise.withResolvers<void>();
      const launchGate = (contextGate = Promise.withResolvers<void>());
      const sessionStarted = Promise.withResolvers<void>();
      const realOpen = manager.open;
      const delayedOpen = vi.spyOn(manager, "open").mockImplementation((input) =>
        Effect.promise(() => {
          sessionStarted.resolve();
          return sessionGate.promise;
        }).pipe(Effect.andThen(realOpen(input))),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          sessionGate.resolve();
          launchGate.resolve();
          delayedOpen.mockRestore();
        }),
      );
      const events = yield* manager.subscribeEvents;
      const first = yield* open().pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => sessionStarted.promise);
      const popup = makeContext();
      const resized = Promise.withResolvers<void>();
      const setViewportSize = popup.page.setViewportSize;
      popup.page.setViewportSize = vi.fn(async (size) => {
        await setViewportSize(size);
        if (size?.width === 900) resized.resolve();
      });
      const newCDPSession = popup.newCDPSession;
      popup.newCDPSession = async (target) => {
        await launchGate.promise;
        return newCDPSession(target);
      };
      contexts[0]!.page.emit("popup", popup.page);
      const last = yield* open().pipe(Effect.result, Effect.forkScoped);
      const overflow = yield* open().pipe(Effect.result, Effect.forkScoped);
      // The host processes this after the opens, while manager creation is blocked.
      const reused = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "open",
        input: { show: false },
      });
      expect(reused.tabId).toBe(tabId);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(
        limit - 3,
      );

      sessionGate.resolve();
      for (let count = 0; count < 3; count++) {
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        yield* manager.resize({
          threadId: scope.thread.threadId,
          tabId: event.tabId,
          viewport: { _tag: "freeform", width: 900, height: 700 },
        });
      }
      // The same slots must stay reserved after publication, while pages are still opening.
      const duringLaunch = yield* open().pipe(Effect.result, Effect.forkScoped);
      const rejectedPopup = makeContext();
      contexts[0]!.page.emit("popup", rejectedPopup.page);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      launchGate.resolve();

      expect((yield* Fiber.join(first))._tag).toBe("Success");
      expect((yield* Fiber.join(last))._tag).toBe("Success");
      for (const fiber of [overflow, duringLaunch]) {
        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "PreviewAutomationControlInterruptedError", reason: "tabLimit" },
        });
      }
      yield* Effect.promise(() => resized.promise);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      for (const session of sessions)
        yield* browser.attachViewer(viewerInput(session.tabId, false));
      expect(sessions).toHaveLength(limit);
      expect(popup.page.isClosed()).toBe(false);
      expect(rejectedPopup.page.isClosed()).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(limit);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("failed session and browser launches release capacity, as does closing a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 7; count++) yield* open;
      const failSession = vi
        .spyOn(manager, "open")
        .mockImplementationOnce(() => Effect.die(new Error("session creation failed")));
      yield* Effect.addFinalizer(() => Effect.sync(() => failSession.mockRestore()));
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      failSession.mockRestore();
      const events = yield* manager.subscribeEvents;
      contextFailure = new Error("Chromium launch failed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      let failedSession = yield* PubSub.take(events);
      while (failedSession.type !== "opened") failedSession = yield* PubSub.take(events);
      // A failed launch must not leave a session a viewer can relaunch past the budget.
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      contextFailure = null;
      pageSetupFailure = new Error("Target page, context or browser has been closed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      pageSetupFailure = null;
      // Setup that fails after the page exists must not leave the page or its context open.
      expect(contexts.at(-1)!.close).toHaveBeenCalled();
      expect(contexts.at(-1)!.page.isClosed()).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      expect((yield* open).available).toBe(true);
      expect(yield* open.pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(
        yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId: PreviewTabId.make(failedSession.tabId),
            operation: "open",
            input: { show: false },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "PreviewAutomationTabNotFoundError" });
      const browser = yield* ServerBrowser.ServerBrowser;
      expect(
        yield* browser.attachViewer(viewerInput(failedSession.tabId, false)).pipe(Effect.flip),
      ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect((yield* open).available).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(8);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a full server takes back the slot of the longest idle agent tab nobody views", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const open = (providerSessionId: string) => {
        desktopRendersNext = true;
        return broker.invoke<PreviewAutomationStatus>({
          scope: asSession(providerSessionId),
          operation: "open",
          input: { reuseExistingTab: false, open: false },
        });
      };
      const opened: Array<string> = [];
      for (let index = 0; index < 32; index++) {
        now.mockReturnValue(index);
        opened.push((yield* open(`agent-${Math.floor(index / 8)}`)).tabId!);
      }

      now.mockReturnValue(100);
      yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-observer"),
        operation: "status",
        tabId: PreviewTabId.make(opened[0]!),
        input: {},
      });

      // Inside the idle window every desktop tab keeps its slot.
      now.mockReturnValue(29 * 60 * 1000);
      expect(yield* open("agent-new").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);

      now.mockReturnValue(31 * 60 * 1000);
      // A session at its own limit couldn't use a freed slot, so nothing closes for it.
      expect(yield* open("agent-3").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);
      // Tabs a desktop window shows keep their slots however long they sit idle.
      for (const tabId of opened) shownDesktopTabs.add(tabId);
      expect(yield* open("agent-new").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);
      shownDesktopTabs.clear();
      shownDesktopTabs.add(opened[1]!);
      desktopConnections[2]!.context.page.beforeUnload = "listen";
      const events = yield* manager.subscribeEvents;
      const releases = yield* Queue.unbounded<string>();
      const recordRelease = (tabId: string) => Queue.offerUnsafe(releases, tabId);
      desktopDetaches.on("release", recordRelease);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => desktopDetaches.off("release", recordRelease)),
      );
      const fresh = yield* open("agent-new");
      expect(fresh.tabId).toBeDefined();
      expect(yield* Queue.take(releases)).toBe(opened[2]);
      expect(desktopConnections[2]!.context.page.unloadEvents).toEqual([
        "beforeunload",
        "pagehide",
        "visibilitychange",
      ]);
      yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed" && event.tabId === opened[2]),
        Stream.runHead,
      );
      expect(releasedDesktopTabs).toEqual([opened[2]]);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [...opened.filter((tabId) => tabId !== opened[2]), fresh.tabId!].toSorted(),
      );

      // A second open must reclaim a different tab while the first page is unloading.
      const closingPage = desktopConnections[3]!.context.page;
      closingPage.beforeUnload = "listen";
      closingPage.unloadGate = Promise.withResolvers<void>();
      const closeRequests = yield* Queue.unbounded<void>();
      const close = manager.close;
      const closeSpy = vi
        .spyOn(manager, "close")
        .mockImplementation((input) =>
          Queue.offer(closeRequests, undefined).pipe(Effect.andThen(close(input))),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => closeSpy.mockRestore()));
      const firstOpen = yield* open("agent-concurrent").pipe(Effect.forkScoped);
      yield* Queue.take(closeRequests);
      yield* Effect.promise(() => closingPage.pagehideWatched.promise);
      const secondOpen = yield* open("agent-concurrent").pipe(Effect.forkScoped);
      yield* Queue.take(closeRequests);
      closingPage.unloadGate.resolve();
      const concurrent = yield* Effect.all([Fiber.join(firstOpen), Fiber.join(secondOpen)]);
      expect(concurrent.every((status) => status.available)).toBe(true);
      const remaining = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect(remaining).toHaveLength(32);
      const closedBeforeReturn = yield* Deferred.make<void>();
      const finishClose = yield* Deferred.make<void>();
      let heldClose = false;
      closeSpy.mockImplementation((input) => {
        const hold = !heldClose;
        heldClose = true;
        return close(input).pipe(
          Effect.andThen(
            hold
              ? Deferred.succeed(closedBeforeReturn, undefined).pipe(
                  Effect.andThen(Deferred.await(finishClose)),
                )
              : Effect.void,
          ),
        );
      });
      const reclaimingOpen = yield* open("agent-reclaiming").pipe(Effect.forkScoped);
      yield* Deferred.await(closedBeforeReturn);
      const takingFreedSlot = yield* open("agent-taking-free-slot");
      expect(takingFreedSlot.available).toBe(true);
      yield* Deferred.succeed(finishClose, undefined);
      expect((yield* Fiber.join(reclaimingOpen)).available).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(32);
      expect(remaining.some((session) => session.tabId === opened[3])).toBe(false);
      expect(remaining.some((session) => session.tabId === opened[4])).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

const certificateError = {
  url: "https://device.local/",
  code: -202,
  description: "ERR_CERT_AUTHORITY_INVALID",
};
const dataUrl = `data:text/html,${"PAYLOAD".repeat(300)}`;

it.effect("reports why a page failed to load while the tab shows the error page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const request = {
        url: () => certificateError.url,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_CERT_AUTHORITY_INVALID" }),
      };
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      const snapshot = () =>
        broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");
      page.emit("request", request);
      page.emit("requestfailed", request);
      page.url = () => "chrome-error://chromewebdata/";
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });
      expect(yield* snapshot()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      const subframeRequest = {
        ...request,
        url: () => "https://frame.local/",
        frame: () => ({}),
      };
      page.emit("request", subframeRequest);
      page.emit("requestfailed", subframeRequest);
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      // Clearing must happen before the next navigation replaces the error page.
      page.emit("request", { ...request, url: () => "https://device.local/login" });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");

      const dataRequest = { ...request, url: () => dataUrl };
      page.emit("request", dataRequest);
      page.emit("requestfailed", dataRequest);
      expect((yield* status()).loadError?.url).toBe("data:text/html,…");
      initialNavigation = async () => {
        page.emit("request", request);
        page.emit("requestfailed", request);
      };
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: certificateError.url },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `Navigation to ${certificateError.url} failed: ${certificateError.description}`,
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("preview_open rejects a desktop navigation that failed before automation attached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const channel = yield* DesktopChannel.DesktopBrowserChannel;
      desktopRendersNext = true;
      desktopPageUrl = "chrome-error://chromewebdata/";
      const failure = {
        ...certificateError,
        url: "https://user:secret@device.local/?token=private#fragment",
      };
      using _failure = vi.spyOn(channel, "loadFailure").mockReturnValue(failure);
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: failure.url, reuseExistingTab: false, open: false },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `Navigation to ${certificateError.url} failed: ${certificateError.description}`,
      });
      expect(JSON.stringify(error)).not.toMatch(/secret|private|fragment/);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("reports a desktop tab's load failure from before the server connected", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      desktopLoadFailures.set(opened.tabId, certificateError);
      yield* browser.attachViewer(viewerInput(opened.tabId, false));
      const page = desktopConnections[0]!.context.page;
      page.url = () => "chrome-error://chromewebdata/";
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
          tabId: PreviewTabId.make(opened.tabId),
        });
      const snapshot = () =>
        broker.invoke<PreviewAutomationSnapshot>({
          scope,
          operation: "snapshot",
          input: {},
          tabId: PreviewTabId.make(opened.tabId),
        });
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });
      expect(yield* snapshot()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });
      desktopLoadFailures.set(opened.tabId, { ...certificateError, url: dataUrl });
      expect((yield* status()).loadError?.url).toBe("data:text/html,…");
      // A navigation the server sees supersedes it, even before the error page goes.
      page.emit("request", {
        url: () => "https://device.local/retry",
        isNavigationRequest: () => true,
        frame: () => page,
      });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a popup opens in its opener's appearance and names its opener", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        colorScheme: "dark",
      });
      yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const events = yield* manager.subscribeEvents;
      contexts[0]!.page.emit("popup", makeContext().page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened") event = yield* PubSub.take(events);
      expect(event.snapshot.colorScheme).toBe("dark");
      expect(event.snapshot.openerTabId).toBe(opened.tabId);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page's title change without navigation reaches its session", () =>
  Effect.gen(function* () {
    const native = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ ...testChromiumLaunchOptions(), headless: true })),
      (browser) => Effect.promise(() => browser.close()),
    );
    const context = yield* Effect.promise(() => native.newContext());
    yield* Effect.promise(() =>
      context.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Original</title>" }),
      ),
    );
    let watched = Promise.withResolvers<void>();
    const newSession = context.newCDPSession.bind(context);
    vi.spyOn(context, "newCDPSession").mockImplementation(async (page) => {
      const cdp = await newSession(page);
      const send = cdp.send.bind(cdp);
      vi.spyOn(cdp, "send").mockImplementation((...args) => {
        const result = send(...args);
        if (
          args[0] === "Runtime.evaluate" &&
          args[1] &&
          "expression" in args[1] &&
          typeof args[1].expression === "string" &&
          args[1].expression.includes("__t3PreviewTitleChanged")
        ) {
          void result.then(
            () => watched.resolve(),
            // The browser can close while the last watch is pending.
            () => undefined,
          );
        }
        return result;
      });
      return cdp;
    });
    realContextOverride = context;
    yield* Effect.gen(function* () {
      yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* manager.open({
        threadId: testThread.threadId,
        runtime: "server",
        url: "https://fixture.test/",
      });
      const successes: Array<{ title: string; url: string; back: boolean; forward: boolean }> = [];
      const navigatedTo = Effect.fn(function* (title: string) {
        for (;;) {
          const event = yield* PubSub.take(events);
          if (event.type !== "navigated") continue;
          const { navStatus } = event.snapshot;
          if (navStatus._tag === "Success") {
            successes.push({
              title: navStatus.title,
              url: navStatus.url,
              back: event.snapshot.canGoBack,
              forward: event.snapshot.canGoForward,
            });
            if (navStatus.title === title) return navStatus;
          }
        }
      });
      expect((yield* navigatedTo("Original"))._tag).toBe("Success");
      const page = context.pages()[0]!;
      yield* Effect.promise(() => watched.promise);
      watched = Promise.withResolvers<void>();
      yield* Effect.promise(() =>
        page.evaluate("document.head.replaceWith(document.head.cloneNode(true))"),
      );
      for (const title of ["Replaced", "Updated", "Final"]) {
        if (title === "Final")
          yield* Effect.promise(() =>
            page.evaluate(
              "document.documentElement.replaceWith(document.documentElement.cloneNode(true))",
            ),
          );
        yield* Effect.promise(() =>
          page.evaluate(
            `document.title = ${JSON.stringify(title)}; ${title === "Updated" ? "history.pushState({}, '', '/next')" : ""}`,
          ),
        );
        expect(yield* navigatedTo(title)).toEqual({
          _tag: "Success",
          url: title === "Replaced" ? "https://fixture.test/" : "https://fixture.test/next",
          title,
        });
        yield* Effect.promise(() => watched.promise);
        watched = Promise.withResolvers<void>();
      }
      expect(successes.filter(({ title }) => title === "Updated")).toEqual([
        { title: "Updated", url: "https://fixture.test/next", back: true, forward: false },
      ]);
      yield* Effect.promise(() =>
        page.evaluate(
          "document.querySelectorAll('title').forEach((title) => title.remove()); document.body.innerHTML = '<div><p></p></div>'",
        ),
      );
      yield* navigatedTo("");
      yield* Effect.promise(() => watched.promise);
      watched = Promise.withResolvers<void>();
      yield* Effect.promise(() =>
        page.evaluate(
          "document.querySelector('p').append(Object.assign(document.createElement('title'), { textContent: 'Nested' }))",
        ),
      );
      expect((yield* navigatedTo("Nested")).title).toBe("Nested");
      yield* Effect.promise(() => watched.promise);
      watched = Promise.withResolvers<void>();
      yield* Effect.promise(() =>
        context.route("**/drawing.svg", (route) =>
          route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg"><title>Drawing</title></svg>',
          }),
        ),
      );
      yield* Effect.promise(() => page.goto("https://fixture.test/drawing.svg"));
      yield* navigatedTo("Drawing");
      yield* Effect.promise(() => watched.promise);
      yield* Effect.promise(() =>
        page.evaluate("document.querySelector('title').textContent = 'Renamed drawing'"),
      );
      expect(yield* navigatedTo("Renamed drawing")).toEqual({
        _tag: "Success",
        url: "https://fixture.test/drawing.svg",
        title: "Renamed drawing",
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a popup that loaded before it was adopted reports success", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const events = yield* manager.subscribeEvents;
      const popup = makeContext().page;
      popup.commit("http://localhost:5173/popup");
      contexts[0]!.page.emit("popup", popup);
      let event = yield* PubSub.take(events);
      while (event.type !== "navigated" || event.snapshot.navStatus._tag !== "Success")
        event = yield* PubSub.take(events);
      expect(event.snapshot.openerTabId).toBe(opened.tabId);
      expect(event.snapshot.navStatus).toMatchObject({ url: "http://localhost:5173/popup" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "a page nobody watches stops painting until an agent or a viewer needs it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chromiumBrowser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (launched) => Effect.promise(() => launched.close()),
        );
        const context = yield* Effect.promise(() => chromiumBrowser.newContext());
        realContextOverride = context;
        const now = vi.spyOn(Date, "now").mockReturnValue(0);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const { browser, broker, tabId } = yield* ready;
        const page = context.pages()[0]!;
        yield* Effect.promise(() =>
          page.setContent(`<button onclick="document.title += 'clicked'">Go</button><p>old</p>
          <select disabled><option>a<option>b</select>
          <script>
            const [news, choice] = document.querySelectorAll("p, select");
            let changes = 0;
            document.addEventListener("visibilitychange", async () => {
              const current = ++changes;
              choice.disabled = true;
              for (let frame = 1; !document.hidden && current === changes; frame++) {
                await new Promise(requestAnimationFrame);
                if (frame === 10) news.textContent = "new";
                if (frame === 60) choice.disabled = false;
              }
            });
          </script>`),
        );
        const becomes = (state: "hidden" | "visible") =>
          Effect.promise(() =>
            page.evaluate(`new Promise((resolve, reject) => {
            const check = () => document.visibilityState === "${state}" && resolve();
            document.addEventListener("visibilitychange", check);
            check();
            setTimeout(() => reject(new Error("The page is not ${state}.")), 5_000);
          })`),
          );
        const leaveAlone = Effect.gen(function* () {
          now.mockReturnValue(now() + 2 * 60_000);
          yield* TestClock.adjust("1 minute");
          yield* becomes("hidden");
        });
        yield* leaveAlone;

        // Many pages show their news some frames after their return, and an agent must see it.
        expect(
          yield* broker.invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: `document.querySelector("p").textContent` },
          }),
        ).toBe("new");
        yield* leaveAlone;

        // This click expires while the page wakes up. Sent late, it would act twice after a retry.
        const click = { scope, tabId, operation: "click", input: { x: 20, y: 18 } } as const;
        yield* broker.invoke<void>({ ...click, timeoutMs: 250 }).pipe(Effect.flip);
        yield* leaveAlone;
        // Chromium never answers a click on a page that does not paint.
        yield* broker.invoke(click);
        expect(yield* Effect.promise(() => page.title())).toBe("clicked");
        yield* leaveAlone;

        // Its clock includes the wake-up, so it ends before the dropdown becomes active.
        const select = { locator: "select", values: ["b"] };
        yield* broker
          .invoke<void>({ scope, tabId, operation: "select", input: select, timeoutMs: 900 })
          .pipe(Effect.flip);
        yield* leaveAlone;

        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        yield* becomes("visible");
        yield* viewer.setPaused(true);
        yield* leaveAlone;
        yield* viewer.setPaused(false);
        yield* becomes("visible");
        yield* viewer.setPaused(true);
        yield* leaveAlone;

        // This page never answers, so the wake-up takes its full 2 seconds. A navigation with next to
        // no time left would open the page after the agent gave up.
        yield* Effect.promise(() => page.evaluate("void setTimeout(() => { for (;;); })"));
        const goto = vi.spyOn(page, "goto");
        const next = { url: "http://localhost:1/", readiness: "none" };
        yield* broker
          .invoke<void>({ scope, tabId, operation: "navigate", input: next, timeoutMs: 2_500 })
          .pipe(Effect.exit);
        expect(goto.mock.calls[0]?.[1]?.timeout).not.toBe(1);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live(
  "a recording whose encoder crashes mid-take reports the crash instead of a raw Playwright error",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chromiumBrowser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ ...testChromiumLaunchOptions(), headless: true })),
          (launched) => Effect.promise(() => launched.close()),
        );
        realContextOverride = yield* Effect.promise(() => chromiumBrowser.newContext());
        const encoderContext = yield* Effect.promise(() => chromiumBrowser.newContext());
        const encoder = yield* Effect.promise(() => encoderContext.newPage());
        encoderPageOverride = encoder;
        const { broker, tabId } = yield* ready;
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
        // The encoder's renderer dies (as on out-of-memory); the recorded tab stays healthy.
        const crashed = new Promise<void>((resolve) => encoder.once("crash", () => resolve()));
        yield* Effect.promise(() => encoder.goto("chrome://crash").catch(() => undefined));
        yield* Effect.promise(() => crashed);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.tabId).toBe(tabId);
        const failure = yield* broker
          .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
          .pipe(Effect.flip);
        expect(JSON.stringify(failure)).not.toContain("page.evaluate: Target crashed");
        expect(JSON.stringify(failure)).toMatch(/recorder|encoder/i);
      }),
    ).pipe(Effect.provide(layer)),
);
