import {
  DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER,
  type DesktopPreviewAnnotationTheme,
  type DesktopPreviewFavicon,
  type DesktopPreviewAnnotationVoiceConfig,
  type DesktopPreviewAnnotationVoiceEvent,
  type DesktopPreviewAnnotationVoiceState,
  type DesktopPreviewBridge,
  type DesktopPreviewColorScheme,
  type DesktopPreviewRecordingArtifact,
  type DesktopPreviewScreenshotArtifact,
  type PreviewAnnotationSubmissionResult,
} from "@t3tools/contracts/ipc";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  FILL_PREVIEW_VIEWPORT,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
} from "@t3tools/contracts/preview";
import {
  PreviewCaptureFailure,
  type PreviewCaptureFailureEncoded,
} from "@t3tools/contracts/previewCapture";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Context from "effect/Context";

/**
 * apps/web's SavedBrowserRecording: a recording too large to read back from its saved file keeps
 * the recorder's own bytes, so a chat can upload them.
 */
export type SavedRecording = DesktopPreviewRecordingArtifact & { readonly blob?: Blob };
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as FiberSet from "effect/FiberSet";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { desktopBridge } from "../../lib/desktop.ts";
import * as PreviewApi from "../PreviewApi.ts";
import * as T3Rpc from "../T3Rpc.ts";
import type { BrowserAction } from "../../domain/preview.ts";
import { connectBrowserSurfaceFocus, makeBrowserSurfaceGuard } from "./browserSurfaceFocus.ts";

export class DesktopPreviewError extends Schema.TaggedError<DesktopPreviewError>()(
  "DesktopPreviewError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    // Electron flattens main-process errors into "Error invoking remote method '…': Tag: text".
    const raw = this.cause instanceof Error ? this.cause.message : "";
    const text = raw.replace(/^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u, "");
    return text || `Desktop preview '${this.operation}' failed.`;
  }
}

/**
 * Dictation in the annotation editor the page draws: the page relays its gestures and mirrors
 * the state this window publishes, while recording and transcription stay here.
 */
export interface AnnotationVoice {
  readonly config: DesktopPreviewAnnotationVoiceConfig;
  /** Runs while the pick lasts, then is interrupted. */
  readonly run: (channel: {
    readonly events: Stream.Stream<DesktopPreviewAnnotationVoiceEvent>;
    readonly publish: (
      state: Omit<DesktopPreviewAnnotationVoiceState, "tabId">,
    ) => Effect.Effect<void, DesktopPreviewError>;
  }) => Effect.Effect<void>;
}

/** The page decorations apps/web's recordings draw, from the Browser settings. */
export interface RecordingOptions {
  readonly frameRate: number;
  readonly showKeyPresses: boolean;
  readonly showMousePresses: boolean;
}

const decodeCaptureFailure = Schema.decodeUnknownOption(PreviewCaptureFailure);

// The bridge returns capture failures as values: contextBridge strips a rejected Error's fields.
const unwrapCapture = <A>(result: A | PreviewCaptureFailureEncoded): A => {
  const failure = decodeCaptureFailure(result);
  if (Option.isSome(failure)) throw failure.value;
  return result as A;
};

const RECORDING_STARTUP_TIMEOUT_MS = 5_000;
const RECORDING_MIME_TYPES = [
  "video/mp4;codecs=avc1",
  "video/mp4;codecs=avc1.640028",
  "video/mp4;codecs=avc1.42e01e",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
] as const;

interface Recording {
  readonly runtimeTabId: string;
  readonly chunks: Array<Blob>;
  started: Promise<void>;
  stream: MediaStream | null;
  recorder: MediaRecorder | null;
  compositor: { readonly stream: MediaStream; readonly dispose: () => void } | null;
  /** Set by a stop, so a start still waiting on its capture gives up. */
  cancelled: boolean;
  /** Settles on a stop, so a start gives up waiting on a grant, a capture or a first frame. */
  readonly stopped: Promise<void>;
  readonly requestStop: () => void;
  /** The display-media grant began: a stop then waits for its screencast to start and stop. */
  grantStarted: boolean;
  stopping: Promise<SavedRecording | null> | null;
}

/** Thrown inside a start that a stop cut short. */
const RECORDING_START_CANCELLED = Symbol("RecordingStartCancelled");

const stopStream = (stream: MediaStream | null) => {
  for (const track of stream?.getTracks() ?? []) track.stop();
};

const stopRecorder = async (recorder: MediaRecorder | null) => {
  if (!recorder || recorder.state === "inactive") return;
  const stopped = new Promise<void>((resolve) =>
    recorder.addEventListener("stop", () => resolve(), { once: true }),
  );
  recorder.stop();
  await stopped;
};

const createRecorder = (stream: MediaStream) => {
  const mimeType = RECORDING_MIME_TYPES.find((candidate) =>
    MediaRecorder.isTypeSupported(candidate),
  );
  const settings = stream.getVideoTracks()[0]?.getSettings();
  const videoBitsPerSecond = Math.round(
    Math.min(
      50_000_000,
      Math.max(
        2_500_000,
        (settings?.width ?? 1920) * (settings?.height ?? 1080) * (settings?.frameRate ?? 30) * 0.05,
      ),
    ),
  );
  return new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond });
};

const afterPaint = () =>
  new Promise<void>((resolve) => {
    const timeout = window.setTimeout(resolve, 250);
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        window.clearTimeout(timeout);
        resolve();
      }),
    );
  });

const withTimeout = <A>(promise: Promise<A>, ms: number, message: string) =>
  new Promise<A>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timeout);
        resolve(value);
      },
      (cause: unknown) => {
        window.clearTimeout(timeout);
        reject(cause);
      },
    );
  });

interface ElectronWebview extends HTMLElement {
  getWebContentsId: () => number;
}

interface HostedTab {
  readonly runtimeTabId: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly profileId: string | undefined;
  readonly wrapper: HTMLDivElement;
  /** The tab stops at the page's start and end, where Tab crosses between it and its slot. */
  readonly guards: readonly [HTMLElement, HTMLElement];
  webview: ElectronWebview;
  /** Desktop calls for one tab run in order, after its creation. */
  queue: Promise<void>;
  url: string;
  viewport: PreviewViewportSetting;
  colorScheme: DesktopPreviewColorScheme;
  zoomFactor: number;
  slot: HTMLElement | null;
  shown: boolean;
  /** The desktop floats this tab's guest in its own window; the guest keeps painting meanwhile. */
  pictureInPicture: boolean;
  hasWebContents: boolean;
  /** apps/web's overlay favicon: the page's capture while the tab shows that page's origin. */
  favicon: DesktopPreviewFavicon | null;
  lastSize: { readonly width: number; readonly height: number };
  crashes: ReadonlyArray<number>;
  /** Replaces a guest the desktop lost at once, at `url` when given; false while it is alive. */
  replaceLost: (url?: string) => boolean;
  readonly dispose: Array<() => void>;
}

/** Whether a tab is drawn by a desktop webview: a server tab of the primary environment, not headless. */
export interface PictureInPictureState {
  /** The guest has a page the desktop can float. */
  readonly available: boolean;
  readonly open: boolean;
}

const NO_PICTURE_IN_PICTURE: PictureInPictureState = { available: false, open: false };

const originOf = (url: string) => URL.parse(url)?.origin ?? null;

const sameFavicon = (a: DesktopPreviewFavicon | null, b: DesktopPreviewFavicon | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.dataUrl === b.dataUrl &&
    a.pageUrl === b.pageUrl &&
    a.capturedAt === b.capturedAt);

export const hostsNatively = (snapshot: PreviewSessionSnapshot) =>
  snapshot.runtime === "server" && snapshot.headless !== true;

export class DesktopPreviewHost extends Context.Service<
  DesktopPreviewHost,
  {
    /** Whether this is the desktop app, which keeps its own tabs' cookies apart from a server's. */
    readonly desktop: boolean;
    /** Only the desktop app hosts webviews, and only for its primary environment's tabs. */
    readonly hostsEnvironment: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** Whether this window hosts the tab's webview now. */
    readonly hosting: (threadId: string, tabId: string) => Effect.Effect<boolean>;
    /** Starts hosting the tab's webview, or applies the server's zoom, scheme and viewport to it. */
    readonly ensure: (snapshot: PreviewSessionSnapshot) => Effect.Effect<void>;
    /** Draws the tab's webview over `slot` until the scope closes; it keeps running parked after. */
    readonly present: (
      threadId: string,
      tabId: string,
      slot: HTMLElement,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly run: (
      threadId: string,
      tabId: string,
      action: BrowserAction,
    ) => Effect.Effect<void, DesktopPreviewError>;
    /** Opens the tab's DevTools until its thread or panel closes, or closes them when open. */
    readonly openDevTools: (
      threadId: string,
      tabId: string,
    ) => Effect.Effect<void, DesktopPreviewError>;
    /** Closes the DevTools opened for the thread's tabs, as its panel closes. */
    readonly closeThreadDevTools: (threadId: string) => Effect.Effect<void>;
    /**
     * apps/web's annotation mode: the page draws the picker, and the result is the annotation
     * with the user's attach or send choice, or null when cancelled. Interrupting cancels it.
     */
    readonly pickElement: (
      threadId: string,
      tabId: string,
      sendEnabled: boolean,
      voice?: AnnotationVoice,
    ) => Effect.Effect<PreviewAnnotationSubmissionResult | null, DesktopPreviewError>;
    readonly captureScreenshot: (
      threadId: string,
      tabId: string,
    ) => Effect.Effect<DesktopPreviewScreenshotArtifact, DesktopPreviewError>;
    readonly revealArtifact: (path: string) => Effect.Effect<void, DesktopPreviewError>;
    /** Reads a capture this app saved; fails for files over `maxBytes`. */
    readonly readArtifact: (
      artifactId: string,
      maxBytes: number,
    ) => Effect.Effect<Uint8Array, DesktopPreviewError>;
    /** Records the tab's page until stopped; a stop during startup ends it quietly. */
    readonly startRecording: (
      threadId: string,
      tabId: string,
      options: RecordingOptions,
    ) => Effect.Effect<void, DesktopPreviewError>;
    /** Saves the recording; null when nothing was recording or it never started. */
    readonly stopRecording: (
      threadId: string,
      tabId: string,
    ) => Effect.Effect<SavedRecording | null, DesktopPreviewError>;
    /** Whether the tab is recording, now and on every change. */
    readonly recording: (threadId: string, tabId: string) => Stream.Stream<boolean>;
    /** The tab's popped-out window, now and on every change: whether it can open, and is open. */
    readonly pictureInPicture: (
      threadId: string,
      tabId: string,
    ) => Stream.Stream<PictureInPictureState>;
    /** The favicons the desktop captures from the tab's pages, as they arrive. */
    readonly favicons: (threadId: string, tabId: string) => Stream.Stream<DesktopPreviewFavicon>;
    /** The tab's favicon for its shown page, as apps/web's tab strip reads it; null with none. */
    readonly tabFavicon: (
      threadId: string,
      tabId: string,
    ) => Stream.Stream<DesktopPreviewFavicon | null>;
    /** Pops the tab's page into the desktop's separate window, or closes that window. */
    readonly setPictureInPicture: (
      threadId: string,
      tabId: string,
      open: boolean,
    ) => Effect.Effect<void, DesktopPreviewError>;
  }
>()("@t3tools/web-effect/services/desktop/DesktopPreviewHost") {}

const PARKED_OFFSET = -100_000;
const CRASH_WINDOW_MS = 30_000;
const MAX_CRASH_RECOVERIES = 3;
// Mirrors POINTER_DOWN_HOST_CHANNEL in apps/desktop/src/preview/GuestProtocol.ts.
const POINTER_DOWN_CHANNEL = "preview:pointer-down";

const keyOf = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

const urlOf = (snapshot: PreviewSessionSnapshot) =>
  snapshot.navStatus._tag === "Idle" ? "about:blank" : snapshot.navStatus.url;

const isMac = () => typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

const readVariable = (styles: CSSStyleDeclaration, name: string, fallback: string) =>
  styles.getPropertyValue(name).trim() || fallback;

/** apps/web's annotation theme: the page's own tokens, so the picker overlay matches the app. */
const readAnnotationTheme = (): DesktopPreviewAnnotationTheme => {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  return {
    colorScheme: root.classList.contains("dark") ? "dark" : "light",
    radius: readVariable(styles, "--radius", "0.625rem"),
    background: readVariable(styles, "--background", "white"),
    foreground: readVariable(styles, "--contrast-foreground", "oklch(0.269 0 0)"),
    popover: readVariable(styles, "--popover", "white"),
    popoverForeground: readVariable(styles, "--contrast-popover-foreground", "oklch(0.269 0 0)"),
    primary: readVariable(styles, "--primary", "oklch(0.488 0.217 264)"),
    primaryForeground: readVariable(styles, "--primary-foreground", "white"),
    muted: readVariable(styles, "--muted", "rgb(0 0 0 / 4%)"),
    mutedForeground: readVariable(styles, "--contrast-muted-foreground", "oklch(0.556 0 0)"),
    accent: readVariable(styles, "--accent", "rgb(0 0 0 / 4%)"),
    accentForeground: readVariable(styles, "--contrast-accent-foreground", "oklch(0.269 0 0)"),
    border: readVariable(styles, "--contrast-border", "rgb(0 0 0 / 8%)"),
    input: readVariable(styles, "--contrast-input", "rgb(0 0 0 / 10%)"),
    ring: readVariable(styles, "--ring", "oklch(0.488 0.217 264)"),
    fontSans: readVariable(styles, "--font-sans", styles.fontFamily || "system-ui, sans-serif"),
    fontMono: readVariable(styles, "--font-mono", "ui-monospace, monospace"),
  };
};

const syncAnnotationTheme = (bridge: DesktopPreviewBridge) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let last = "";
      const sync = () => {
        const theme = readAnnotationTheme();
        const serialized = JSON.stringify(theme);
        if (serialized === last) return;
        last = serialized;
        bridge.setAnnotationTheme(theme).catch(() => {
          last = "";
        });
      };
      // Theme styles may not be applied before the first paint.
      const frame = window.requestAnimationFrame(sync);
      const rootObserver = new MutationObserver(sync);
      rootObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style"],
      });
      const headObserver = new MutationObserver(sync);
      headObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
      return () => {
        window.cancelAnimationFrame(frame);
        rootObserver.disconnect();
        headObserver.disconnect();
      };
    }),
    (stop) => Effect.sync(stop),
  );

const disabled = DesktopPreviewHost.of({
  desktop: false,
  hostsEnvironment: Effect.fn("DesktopPreviewHost.hostsEnvironment")(function* () {
    return yield* Effect.succeed(false);
  }),
  hosting: Effect.fn("DesktopPreviewHost.hosting")(function* () {
    return yield* Effect.succeed(false);
  }),
  ensure: Effect.fn("DesktopPreviewHost.ensure")(function* () {}),
  present: Effect.fn("DesktopPreviewHost.present")(function* () {}),
  run: Effect.fn("DesktopPreviewHost.run")(function* () {}),
  openDevTools: Effect.fn("DesktopPreviewHost.openDevTools")(function* () {}),
  closeThreadDevTools: Effect.fn("DesktopPreviewHost.closeThreadDevTools")(function* () {}),
  pickElement: Effect.fn("DesktopPreviewHost.pickElement")(function* () {
    return yield* Effect.succeed(null);
  }),
  captureScreenshot: Effect.fn("DesktopPreviewHost.captureScreenshot")(function* () {
    return yield* new DesktopPreviewError({
      operation: "captureScreenshot",
      cause: new Error("Only available in the desktop app."),
    });
  }),
  revealArtifact: Effect.fn("DesktopPreviewHost.revealArtifact")(function* () {}),
  readArtifact: Effect.fn("DesktopPreviewHost.readArtifact")(function* () {
    return yield* new DesktopPreviewError({
      operation: "readArtifact",
      cause: new Error("Only available in the desktop app."),
    });
  }),
  startRecording: Effect.fn("DesktopPreviewHost.startRecording")(function* () {}),
  stopRecording: Effect.fn("DesktopPreviewHost.stopRecording")(function* () {
    return yield* Effect.succeed(null);
  }),
  recording: () => Stream.make(false),
  pictureInPicture: () => Stream.make(NO_PICTURE_IN_PICTURE),
  favicons: () => Stream.empty,
  tabFavicon: () => Stream.make(null),
  setPictureInPicture: Effect.fn("DesktopPreviewHost.setPictureInPicture")(function* () {}),
});

const make = Effect.gen(function* () {
  const bridge = desktopBridge?.preview;
  if (!bridge || typeof document === "undefined") return disabled;
  const preview = yield* PreviewApi.PreviewApi;
  const rpc = yield* T3Rpc.T3Rpc;
  const tabs = new Map<string, HostedTab>();
  const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
  /** Tabs whose DevTools were opened here, with what stops watching their thread; the user may have closed that window since. */
  const devTools = new Map<string, () => void>();
  // Webview event handlers start their delayed work here, so it stops with the host.
  const runInLayer = yield* FiberSet.makeRuntime<never, void, never>();

  // Webviews live in one fixed layer outside the view tree: Electron destroys a guest whose
  // element moves, so a panel switch or remount must never reparent them.
  const layer = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const element = document.createElement("div");
      element.className = "contents";
      element.dataset.electronBrowserHost = "";
      document.body.append(element);
      return element;
    }),
    (element) => Effect.sync(() => element.remove()),
  );

  const enqueue = (tab: HostedTab, operation: () => Promise<void>) => {
    const next = tab.queue.catch(() => undefined).then(operation);
    tab.queue = next.catch(() => undefined);
    return next;
  };

  const setShown = (tab: HostedTab, shown: boolean) => {
    if (tab.shown === shown) return;
    tab.shown = shown;
    void enqueue(tab, () => bridge.setShown(tab.runtimeTabId, shown));
  };

  const layout = (tab: HostedTab) => {
    const wrapper = tab.wrapper.style;
    const webview = tab.webview.style;
    const rect = tab.slot?.getBoundingClientRect();
    const visible = rect !== undefined && rect.width > 0 && rect.height > 0;
    if (visible) tab.lastSize = { width: rect.width, height: rect.height };
    const { width, height } = tab.lastSize;
    wrapper.left = `${visible ? rect.x : PARKED_OFFSET}px`;
    wrapper.top = `${visible ? rect.y : PARKED_OFFSET}px`;
    wrapper.width = `${width}px`;
    wrapper.height = `${height}px`;
    wrapper.zIndex = visible ? "30" : "-1";
    wrapper.pointerEvents = visible ? "auto" : "none";
    // A popped-out guest keeps painting into its window while parked here.
    const rendering = visible || tab.pictureInPicture;
    // Electron can permanently blank a macOS webview after `visibility: hidden`.
    wrapper.visibility = rendering || isMac() ? "visible" : "hidden";
    if (tab.viewport._tag === "fill") {
      webview.left = "0px";
      webview.width = "100%";
      webview.height = "100%";
      webview.transform = "";
    } else {
      const scale = Math.min(1, width / tab.viewport.width, height / tab.viewport.height);
      webview.left = `${Math.max(0, (width - tab.viewport.width * scale) / 2)}px`;
      webview.width = `${tab.viewport.width}px`;
      webview.height = `${tab.viewport.height}px`;
      webview.transform = scale === 1 ? "" : `scale(${scale})`;
    }
    for (const guard of tab.guards) guard.tabIndex = visible ? 0 : -1;
    setShown(tab, rendering);
  };

  const attachWebview = (
    tab: HostedTab,
    src: string,
    config: Awaited<ReturnType<DesktopPreviewBridge["getPreviewConfig"]>>,
  ) => {
    const webview = document.createElement("webview") as ElectronWebview;
    // Electron reads these at attachment, so they are set before the element is connected.
    webview.setAttribute("allowpopups", "true");
    webview.setAttribute("partition", config.partition);
    webview.setAttribute("webpreferences", config.webPreferences);
    if (config.preloadUrl) webview.setAttribute("preload", config.preloadUrl);
    webview.setAttribute("src", src);
    webview.dataset.previewTab = tab.runtimeTabId;
    webview.dataset.previewServerTab = tab.tabId;
    webview.className = "absolute top-0 flex overflow-hidden bg-white";
    webview.style.transformOrigin = "top left";
    let registered = false;
    let guestId: number | null = null;
    let lost = false;
    const register = () => {
      void enqueue(tab, async () => {
        if (tab.webview !== webview) return;
        const webContentsId = webview.getWebContentsId();
        if (!Number.isInteger(webContentsId) || webContentsId <= 0) return;
        guestId = webContentsId;
        await bridge.registerWebview(tab.runtimeTabId, webContentsId);
        await bridge.setShown(tab.runtimeTabId, tab.shown);
      }).catch(() => undefined);
    };
    const remount = () => {
      // As apps/web: removing the focused page leaves Chromium without a focused frame, and a
      // click in the next page does not set one, so its keys would go to the app.
      webview.blur();
      webview.remove();
      attachWebview(tab, tab.url, config);
    };
    const recover = () =>
      runInLayer(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const recent = tab.crashes.filter((at) => now - at < CRASH_WINDOW_MS);
          if (tab.webview !== webview) return;
          if (recent.length >= MAX_CRASH_RECOVERIES) {
            // As apps/web: the server attaches only to a new guest, so the next reload or address
            // must mount one.
            lost = true;
            return;
          }
          tab.crashes = [...recent, now];
          yield* Effect.sleep(Duration.millis(250 * 2 ** recent.length));
          if (tab.webview === webview && tabs.has(keyOf(tab.threadId, tab.tabId))) remount();
        }),
      );
    // Guest clicks never reach this document, so replay one to dismiss the app's popups.
    const dismissPopups = () =>
      webview.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
      );
    const guestMessage = (event: Event) => {
      if ((event as Event & { channel?: string }).channel === POINTER_DOWN_CHANNEL) dismissPopups();
    };
    const unsubscribeState = bridge.onStateChange((changedTabId, state) => {
      if (changedTabId !== tab.runtimeTabId) return;
      // The reply to registerWebview can arrive after the guest is gone; these events are in order.
      if (state.webContentsId !== null && state.webContentsId === guestId) registered = true;
      // The desktop clears a destroyed guest's id, as when a page closes itself; nothing
      // reattaches this element.
      if (state.webContentsId !== null || !registered) {
        if (state.navStatus.kind !== "Idle") tab.url = state.navStatus.url;
        return;
      }
      registered = false;
      lost = true;
      tab.url = state.navStatus.kind === "Idle" ? "about:blank" : state.navStatus.url;
      recover();
    });
    // A guest that dies before the desktop registers it gets no state event.
    const guestDestroyed = () => {
      if (registered || lost) return;
      lost = true;
      recover();
    };
    tab.replaceLost = (url) => {
      if (!lost || tab.webview !== webview) return false;
      if (url !== undefined) tab.url = url;
      tab.crashes = [];
      remount();
      return true;
    };
    webview.addEventListener("did-attach", register);
    webview.addEventListener("dom-ready", register);
    webview.addEventListener("render-process-gone", recover);
    webview.addEventListener("destroyed", guestDestroyed);
    webview.addEventListener("focus", dismissPopups);
    webview.addEventListener("ipc-message", guestMessage);
    tab.dispose.push(() => {
      unsubscribeState();
      webview.removeEventListener("did-attach", register);
      webview.removeEventListener("dom-ready", register);
      webview.removeEventListener("render-process-gone", recover);
      webview.removeEventListener("destroyed", guestDestroyed);
      webview.removeEventListener("focus", dismissPopups);
      webview.removeEventListener("ipc-message", guestMessage);
    });
    tab.webview = webview;
    tab.wrapper.insertBefore(webview, tab.guards[1]);
    layout(tab);
  };

  const recordings = new Map<string, Recording>();
  const recordingListeners = new Set<() => void>();
  const publishRecordings = () => {
    for (const listener of recordingListeners) listener();
  };
  const pendingCaptures = new Map<string, () => void>();
  let grantTail = Promise.resolve();

  // Main calls this with a fresh user gesture once the tab's screencast is armed.
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Object.defineProperty(globalThis, DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER, {
        configurable: true,
        value: (runtimeTabId: unknown) => {
          const start = typeof runtimeTabId === "string" && pendingCaptures.get(runtimeTabId);
          if (!start) return false;
          pendingCaptures.delete(runtimeTabId);
          start();
          return true;
        },
      }),
    ),
    () =>
      Effect.sync(() =>
        Reflect.deleteProperty(globalThis, DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER),
      ),
  );

  const releaseRecording = (key: string, recording: Recording) => {
    recording.compositor?.dispose();
    recording.compositor = null;
    stopStream(recording.stream);
    recording.stream = null;
    const tab = tabs.get(key);
    if (tab) {
      void enqueue(tab, () => bridge.setCaptureDrawn(recording.runtimeTabId, false)).catch(
        () => undefined,
      );
    }
    if (recordings.get(key) !== recording) return;
    recordings.delete(key);
    publishRecordings();
  };

  const beginRecording = async (key: string, tab: HostedTab, options: RecordingOptions) => {
    const id = tab.runtimeTabId;
    let requestStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      requestStop = resolve;
    });
    const recording: Recording = {
      runtimeTabId: id,
      chunks: [],
      started: Promise.resolve(),
      stream: null,
      recorder: null,
      compositor: null,
      cancelled: false,
      stopped,
      requestStop,
      grantStarted: false,
      stopping: null,
    };
    recordings.set(key, recording);
    publishRecordings();
    const throwIfCancelled = () => {
      if (recording.cancelled) throw RECORDING_START_CANCELLED;
    };
    const untilStopped = recording.stopped.then((): never => {
      throw RECORDING_START_CANCELLED;
    });
    untilStopped.catch(() => undefined);
    const start = async () => {
      // A scaled or hidden guest keeps its raster at full detail only on request.
      await afterPaint();
      await enqueue(tab, () => bridge.setCaptureDrawn(id, true));
      // Electron grants one display-media request at a time.
      const granted = grantTail.then(async () => {
        recording.grantStarted = true;
        throwIfCancelled();
        const capture = new Promise<MediaStream>((resolve, reject) => {
          pendingCaptures.set(id, () => {
            try {
              resolve(
                navigator.mediaDevices.getDisplayMedia({
                  audio: false,
                  video: { frameRate: { ideal: options.frameRate, max: options.frameRate } },
                }),
              );
            } catch (cause) {
              reject(cause);
            }
          });
        });
        try {
          unwrapCapture(await bridge.recording.startScreencast(id));
          return await Promise.race([
            withTimeout(
              capture,
              RECORDING_STARTUP_TIMEOUT_MS,
              "The preview video source did not start in time.",
            ),
            untilStopped,
          ]);
        } catch (cause) {
          void capture.then(stopStream, () => undefined);
          throw cause;
        } finally {
          pendingCaptures.delete(id);
        }
      });
      grantTail = granted.then(
        () => undefined,
        () => undefined,
      );
      // A stop while another tab holds the grant leaves the queue; a started grant is waited on,
      // so its late screencast never stops a newer recording.
      recording.stream = await Promise.race([
        granted,
        recording.stopped.then(() => {
          if (!recording.grantStarted) throw RECORDING_START_CANCELLED;
          return granted;
        }),
      ]);
      throwIfCancelled();
      const { createRecordingCompositor } = await import("./recordingCompositor.ts");
      const compositor = createRecordingCompositor(
        recording.stream,
        options,
        (listener) =>
          bridge.recording.onInput((event) => {
            if (event.tabId === id) listener(event.input);
          }),
        readAnnotationTheme().primary,
      );
      recording.compositor = compositor;
      // A page that never draws a first frame leaves the compositor waiting.
      await Promise.race([compositor.ready, untilStopped]);
      const recorder = createRecorder(compositor.stream);
      recording.recorder = recorder;
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) recording.chunks.push(event.data);
      });
      recorder.start(1_000);
    };
    recording.started = start().catch(async (cause: unknown) => {
      if (recording.grantStarted) {
        await bridge.recording.stopScreencast(id).catch(() => undefined);
      }
      releaseRecording(key, recording);
      throw cause;
    });
    await recording.started;
  };

  const endRecording = (key: string) => {
    const recording = recordings.get(key);
    if (!recording) return Promise.resolve(null);
    recording.cancelled = true;
    recording.requestStop();
    recording.stopping ??= (async () => {
      // A failed start cleaned up after itself.
      if (
        !(await recording.started.then(
          () => true,
          () => false,
        ))
      )
        return null;
      try {
        await bridge.recording.stopScreencast(recording.runtimeTabId);
        await stopRecorder(recording.recorder);
        const mimeType =
          recording.recorder?.mimeType ||
          recording.chunks.find((chunk) => chunk.type.length > 0)?.type;
        if (!mimeType) throw new Error("MediaRecorder did not report an output format.");
        const blob = new Blob(recording.chunks, { type: mimeType });
        const artifact = await bridge.recording.save(
          recording.runtimeTabId,
          mimeType,
          new Uint8Array(await blob.arrayBuffer()),
        );
        return blob.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES ? { ...artifact, blob } : artifact;
      } finally {
        await stopRecorder(recording.recorder).catch(() => undefined);
        releaseRecording(key, recording);
      }
    })();
    return recording.stopping;
  };

  const faviconListeners = new Set<(tab: HostedTab, favicon: DesktopPreviewFavicon) => void>();
  const tabFaviconListeners = new Set<() => void>();
  const pictureInPictureListeners = new Set<() => void>();
  const publishPictureInPicture = () => {
    for (const listener of pictureInPictureListeners) listener();
  };
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      bridge.onStateChange((runtimeTabId, state) => {
        const tab = [...tabs.values()].find((each) => each.runtimeTabId === runtimeTabId);
        if (!tab) return;
        const favicon = state.favicon;
        if (favicon !== undefined) {
          for (const listener of faviconListeners) listener(tab, favicon);
        }
        // apps/web's projectDesktopState keeps a capture only for the page's own origin.
        const shown =
          favicon !== undefined &&
          state.navStatus.kind !== "Idle" &&
          originOf(favicon.pageUrl) === originOf(state.navStatus.url)
            ? favicon
            : null;
        if (!sameFavicon(tab.favicon, shown)) {
          tab.favicon = shown;
          for (const listener of tabFaviconListeners) listener();
        }
        const hasWebContents = state.webContentsId !== null;
        if (
          tab.pictureInPicture === state.pictureInPicture &&
          tab.hasWebContents === hasWebContents
        ) {
          return;
        }
        tab.hasWebContents = hasWebContents;
        if (tab.pictureInPicture !== state.pictureInPicture) {
          tab.pictureInPicture = state.pictureInPicture;
          layout(tab);
        }
        publishPictureInPicture();
      }),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  );

  const drop = (key: string) => {
    const tab = tabs.get(key);
    if (!tab) return;
    tabs.delete(key);
    forgetDevTools(key);
    publishPictureInPicture();
    for (const dispose of tab.dispose) dispose();
    tab.webview.blur();
    tab.wrapper.remove();
    const recorded = endRecording(key).catch(() => null);
    void enqueue(tab, () => recorded.then(() => bridge.closeTab(tab.runtimeTabId))).catch(
      () => undefined,
    );
  };

  const host = (snapshot: PreviewSessionSnapshot, primaryId: EnvironmentId) => {
    const key = keyOf(snapshot.threadId, snapshot.tabId);
    const runtimeTabId = JSON.stringify([primaryId, snapshot.threadId, snapshot.tabId]);
    const wrapper = document.createElement("div");
    wrapper.className = "fixed overflow-hidden bg-muted/35";
    wrapper.style.overscrollBehavior = "contain";
    wrapper.dataset.previewViewport = runtimeTabId;
    const slotOf = () => tabs.get(key)?.slot ?? null;
    const guards = [
      makeBrowserSurfaceGuard(-1, slotOf),
      makeBrowserSurfaceGuard(1, slotOf),
    ] as const;
    wrapper.append(...guards);
    const tab: HostedTab = {
      runtimeTabId,
      threadId: snapshot.threadId,
      tabId: snapshot.tabId,
      profileId: snapshot.profileId,
      wrapper,
      guards,
      webview: document.createElement("webview") as ElectronWebview,
      queue: Promise.resolve(),
      url: urlOf(snapshot),
      viewport: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      colorScheme: snapshot.colorScheme ?? "system",
      zoomFactor: snapshot.zoomFactor ?? 1,
      slot: null,
      shown: false,
      pictureInPicture: false,
      hasWebContents: false,
      favicon: null,
      lastSize: { width: window.innerWidth, height: window.innerHeight },
      crashes: [],
      replaceLost: () => false,
      dispose: [],
    };
    tabs.set(key, tab);
    publishPictureInPicture();
    layer.append(wrapper);
    void enqueue(tab, () =>
      bridge.createTab(runtimeTabId, {
        colorScheme: tab.colorScheme,
        zoomFactor: tab.zoomFactor,
        serverTab: { threadId: snapshot.threadId, tabId: snapshot.tabId },
      }),
    ).catch(() => undefined);
    void bridge
      .getPreviewConfig(primaryId, snapshot.profileId)
      .then((config) => {
        if (tabs.get(key) === tab) attachWebview(tab, tab.url, config);
      })
      .catch(() => drop(key));
  };

  // The primary's id is known once it connects, which is before it sends any tab.
  const ensure = (snapshot: PreviewSessionSnapshot) =>
    Effect.flatMap(rpc.environmentId, (primaryId) =>
      Effect.sync(() => {
        const key = keyOf(snapshot.threadId, snapshot.tabId);
        if (!hostsNatively(snapshot)) {
          drop(key);
          return;
        }
        const tab = tabs.get(key);
        if (!tab) {
          host(snapshot, primaryId);
          return;
        }
        const colorScheme = snapshot.colorScheme ?? "system";
        if (colorScheme !== tab.colorScheme) {
          tab.colorScheme = colorScheme;
          void enqueue(tab, () => bridge.setColorScheme(tab.runtimeTabId, colorScheme)).catch(
            () => undefined,
          );
        }
        const zoomFactor = snapshot.zoomFactor ?? 1;
        if (zoomFactor !== tab.zoomFactor) {
          tab.zoomFactor = zoomFactor;
          void enqueue(tab, () => bridge.setZoomFactor(tab.runtimeTabId, zoomFactor)).catch(
            () => undefined,
          );
        }
        tab.viewport = snapshot.viewport ?? FILL_PREVIEW_VIEWPORT;
        layout(tab);
      }),
    );

  const present = (threadId: string, tabId: string, slot: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const tab = tabs.get(keyOf(threadId, tabId));
        if (!tab) return () => {};
        tab.slot = slot;
        const update = () => {
          if (tab.slot === slot) layout(tab);
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(slot);
        // Sidebar and panel width changes can move the slot without resizing it.
        observer.observe(document.body);
        window.addEventListener("resize", update);
        window.addEventListener("scroll", update, true);
        const disconnectFocus = connectBrowserSurfaceFocus(slot, tab.wrapper);
        return () => {
          observer.disconnect();
          disconnectFocus();
          window.removeEventListener("resize", update);
          window.removeEventListener("scroll", update, true);
          if (tab.slot !== slot) return;
          tab.slot = null;
          layout(tab);
        };
      }),
      (release) => Effect.sync(release),
    ).pipe(Effect.asVoid);

  const call = (
    operation: string,
    threadId: string,
    tabId: string,
    run: (id: string) => Promise<void>,
  ) =>
    Effect.suspend(() => {
      const tab = tabs.get(keyOf(threadId, tabId));
      if (!tab) return Effect.void;
      return Effect.tryPromise({
        try: () => enqueue(tab, () => run(tab.runtimeTabId)),
        catch: (cause) => new DesktopPreviewError({ operation, cause }),
      });
    });

  const attempt = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new DesktopPreviewError({ operation, cause }),
    });

  const hostedTab = (operation: string, threadId: string, tabId: string) =>
    Effect.suspend(() => {
      const tab = tabs.get(keyOf(threadId, tabId));
      return tab
        ? Effect.succeed(tab)
        : Effect.fail(
            new DesktopPreviewError({
              operation,
              cause: new Error("This browser tab isn't open in this window."),
            }),
          );
    });

  const forgetDevTools = (key: string) => {
    devTools.get(key)?.();
    devTools.delete(key);
  };
  const closeDevTools = (key: string) => {
    forgetDevTools(key);
    const tab = tabs.get(key);
    if (tab) void enqueue(tab, () => bridge.closeDevTools(tab.runtimeTabId)).catch(() => undefined);
  };
  // A missing row alone proves nothing: idle subagents are listed only while something reads them.
  const threadClosed = (state: EnvironmentShells.EnvironmentShellState, threadId: string) => {
    const shell = Option.getOrUndefined(state.snapshot)?.threads.find(
      (thread) => thread.id === threadId,
    );
    return shell === undefined
      ? state.removedAt.has(ThreadId.make(threadId))
      : shell.archivedAt !== null || shell.settledOverride === "settled";
  };
  const watchDevTools = Effect.fn("DesktopPreviewHost.watchDevTools")(function* (
    threadId: string,
    tabId: string,
  ) {
    const key = keyOf(threadId, tabId);
    if (devTools.has(key) || Option.isNone(shells)) return;
    const environmentId = yield* rpc.environmentId;
    const fiber = runInLayer(
      shells.value.changes(environmentId).pipe(
        Stream.filter((state) => threadClosed(state, threadId)),
        Stream.take(1),
        Stream.runForEach(() => Effect.sync(() => closeDevTools(key))),
      ),
    );
    devTools.set(key, () => fiber.interruptUnsafe());
  });

  const run = (threadId: string, tabId: string, action: BrowserAction) => {
    switch (action._tag) {
      // Only loading an address or reloading replaces a guest the desktop lost.
      case "Navigate":
        return call("navigate", threadId, tabId, async (id) => {
          await bridge.navigate(id, action.url);
          tabs.get(keyOf(threadId, tabId))?.replaceLost(action.url);
        });
      case "History":
        return call("history", threadId, tabId, (id) =>
          action.delta < 0 ? bridge.goBack(id) : bridge.goForward(id),
        );
      case "Reload":
        return call("reload", threadId, tabId, async (id) => {
          if (tabs.get(keyOf(threadId, tabId))?.replaceLost() === true) return;
          await (action.ignoreCache ? bridge.hardReload(id) : bridge.refresh(id));
        });
      case "StopLoading":
        return call("stopLoading", threadId, tabId, (id) => bridge.stopLoading(id));
      default:
        return Effect.void;
    }
  };

  // The server repeats a tab's event until a desktop attaches, so events alone find every tab.
  let epoch: string | null = null;
  yield* preview.events.pipe(
    Stream.runForEach((event) =>
      Effect.suspend(() => {
        if (epoch !== null && event.serverEpoch !== epoch) {
          for (const key of tabs.keys()) drop(key);
        }
        epoch = event.serverEpoch;
        if (event.type === "closed") {
          drop(keyOf(event.threadId, event.tabId));
          return Effect.void;
        }
        return event.type === "failed" ? Effect.void : ensure(event.snapshot);
      }),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- the preview event subscription must come back after a server restart; forked in the service scope, so only shutdown ends it
    Effect.retry(Schedule.spaced("2 seconds")),
    Effect.ignore,
    Effect.forkScoped,
  );

  // A page's new-window link opens as another tab of the same thread and profile.
  yield* Stream.callback<{ readonly tabId: string; readonly url: string }>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => bridge.onOpenLink((event) => Queue.offerUnsafe(queue, event))),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ).pipe(
    Stream.runForEach(({ tabId, url }) => {
      const source = [...tabs.values()].find((tab) => tab.runtimeTabId === tabId);
      return source
        ? preview
            .open({
              threadId: ThreadId.make(source.threadId),
              url,
              ...(source.profileId ? { profileId: source.profileId } : {}),
            })
            .pipe(Effect.ignore)
        : Effect.void;
    }),
    Effect.forkScoped,
  );
  yield* syncAnnotationTheme(bridge);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const key of tabs.keys()) drop(key);
    }),
  );

  return DesktopPreviewHost.of({
    desktop: true,
    hostsEnvironment: Effect.fn("DesktopPreviewHost.hostsEnvironment")(function* (environmentId) {
      return (yield* rpc.environmentId) === environmentId;
    }),
    hosting: Effect.fn("DesktopPreviewHost.hosting")(function* (threadId, tabId) {
      return yield* Effect.sync(() => tabs.has(keyOf(threadId, tabId)));
    }),
    ensure,
    present,
    run,
    openDevTools: Effect.fn("DesktopPreviewHost.openDevTools")(function* (threadId, tabId) {
      yield* watchDevTools(threadId, tabId);
      yield* call("openDevTools", threadId, tabId, (id) => bridge.openDevTools(id));
    }),
    closeThreadDevTools: Effect.fn("DesktopPreviewHost.closeThreadDevTools")(function* (threadId) {
      yield* Effect.sync(() => {
        for (const key of devTools.keys()) {
          if (tabs.get(key)?.threadId === threadId) closeDevTools(key);
        }
      });
    }),
    pickElement: Effect.fn("DesktopPreviewHost.pickElement")(
      function* (threadId, tabId, sendEnabled, voice) {
        const tab = yield* hostedTab("pickElement", threadId, tabId);
        const runtimeTabId = tab.runtimeTabId;
        if (voice) {
          const { sessionId } = voice.config;
          yield* voice
            .run({
              events: Stream.callback<DesktopPreviewAnnotationVoiceEvent>((queue) =>
                Effect.acquireRelease(
                  Effect.sync(() =>
                    bridge.annotationVoice.onEvent((eventTabId, event) => {
                      if (eventTabId === runtimeTabId && event.sessionId === sessionId) {
                        Queue.offerUnsafe(queue, event);
                      }
                    }),
                  ),
                  (unsubscribe) => Effect.sync(unsubscribe),
                ),
              ),
              publish: (state) =>
                attempt("annotationVoice.update", () =>
                  bridge.annotationVoice.update({ ...state, tabId: runtimeTabId }),
                ),
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
        }
        // Main moves focus into the guest, so the app's own focus comes back once the pick ends.
        const previous =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        return yield* attempt("pickElement", async () => {
          await bridge.setAnnotationSendEnabled(runtimeTabId, sendEnabled);
          // Main cannot move the embedder's DOM focus into a guest; focusing the element can.
          tab.webview.focus();
          return bridge.pickElement(runtimeTabId, voice?.config);
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.promise(() => bridge.cancelPickElement(tab.runtimeTabId).catch(() => undefined)),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (previous?.isConnected) previous.focus({ preventScroll: true });
            }),
          ),
        );
      },
      // The voice session ends with the pick.
      Effect.scoped,
    ),
    captureScreenshot: Effect.fn("DesktopPreviewHost.captureScreenshot")(
      function* (threadId, tabId) {
        const tab = yield* hostedTab("captureScreenshot", threadId, tabId);
        return yield* attempt("captureScreenshot", async () =>
          unwrapCapture(await bridge.captureScreenshot(tab.runtimeTabId)),
        );
      },
    ),
    revealArtifact: Effect.fn("DesktopPreviewHost.revealArtifact")(function* (path) {
      yield* attempt("revealArtifact", () => bridge.revealArtifact(path));
    }),
    readArtifact: Effect.fn("DesktopPreviewHost.readArtifact")(function* (artifactId, maxBytes) {
      return yield* attempt("readArtifact", () => bridge.readArtifact(artifactId, maxBytes));
    }),
    startRecording: Effect.fn("DesktopPreviewHost.startRecording")(
      function* (threadId, tabId, options) {
        const key = keyOf(threadId, tabId);
        const tab = yield* hostedTab("startRecording", threadId, tabId);
        if (recordings.has(key)) return;
        yield* attempt("startRecording", () =>
          beginRecording(key, tab, options).catch((cause: unknown) => {
            if (cause !== RECORDING_START_CANCELLED) throw cause;
          }),
        );
      },
    ),
    stopRecording: Effect.fn("DesktopPreviewHost.stopRecording")(function* (threadId, tabId) {
      return yield* attempt("stopRecording", () => endRecording(keyOf(threadId, tabId)));
    }),
    recording: (threadId, tabId) =>
      Stream.callback<boolean>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const key = keyOf(threadId, tabId);
            const listener = () => Queue.offerUnsafe(queue, recordings.has(key));
            recordingListeners.add(listener);
            listener();
            return listener;
          }),
          (listener) => Effect.sync(() => recordingListeners.delete(listener)),
        ),
      ).pipe(Stream.changes),
    pictureInPicture: (threadId, tabId) =>
      Stream.callback<PictureInPictureState>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const key = keyOf(threadId, tabId);
            const listener = () => {
              const tab = tabs.get(key);
              Queue.offerUnsafe(
                queue,
                tab
                  ? { available: tab.hasWebContents, open: tab.pictureInPicture }
                  : NO_PICTURE_IN_PICTURE,
              );
            };
            pictureInPictureListeners.add(listener);
            listener();
            return listener;
          }),
          (listener) => Effect.sync(() => pictureInPictureListeners.delete(listener)),
        ),
      ).pipe(Stream.changesWith((a, b) => a.available === b.available && a.open === b.open)),
    favicons: (threadId, tabId) =>
      Stream.callback<DesktopPreviewFavicon>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (tab: HostedTab, favicon: DesktopPreviewFavicon) => {
              if (tab.threadId === threadId && tab.tabId === tabId) {
                Queue.offerUnsafe(queue, favicon);
              }
            };
            faviconListeners.add(listener);
            return listener;
          }),
          (listener) => Effect.sync(() => faviconListeners.delete(listener)),
        ),
      ).pipe(
        Stream.changesWith(
          (a, b) =>
            a.dataUrl === b.dataUrl && a.pageUrl === b.pageUrl && a.capturedAt === b.capturedAt,
        ),
      ),
    tabFavicon: (threadId, tabId) =>
      Stream.callback<DesktopPreviewFavicon | null>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const key = keyOf(threadId, tabId);
            const listener = () => Queue.offerUnsafe(queue, tabs.get(key)?.favicon ?? null);
            tabFaviconListeners.add(listener);
            listener();
            return listener;
          }),
          (listener) => Effect.sync(() => tabFaviconListeners.delete(listener)),
        ),
      ).pipe(Stream.changesWith(sameFavicon)),
    setPictureInPicture: Effect.fn("DesktopPreviewHost.setPictureInPicture")(
      function* (threadId, tabId, open) {
        yield* hostedTab("pictureInPicture", threadId, tabId);
        yield* call("pictureInPicture", threadId, tabId, (id) =>
          open ? bridge.pictureInPicture.open(id) : bridge.pictureInPicture.close(id),
        );
      },
    ),
  });
});

export const layer = Layer.effect(DesktopPreviewHost, make);

/** Browsers and tests: no desktop, so every tab streams from its server. */
export const layerDisabled = Layer.succeed(DesktopPreviewHost, disabled);
