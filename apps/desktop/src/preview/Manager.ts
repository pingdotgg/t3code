// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.copyFile cannot request an exclusive copy.
import * as NodeFSP from "node:fs/promises";
import type {
  DesktopPreviewAnnotationTheme,
  DesktopPreviewAnnotationVoiceConfig,
  DesktopPreviewAnnotationVoiceState,
  DesktopPreviewColorScheme,
  DesktopPreviewFavicon,
  DesktopPreviewFindResultEvent,
  DesktopPreviewOpenLinkEvent,
  DesktopPreviewPointerEvent,
  DesktopPreviewRecordingArtifact,
  DesktopPreviewRecordingInputEvent,
  DesktopPreviewScreenshotArtifact,
  DesktopPreviewTabDefaults,
  PreviewAnnotationSubmissionResult,
} from "@t3tools/contracts/ipc";
import type { PreviewForwardedShortcut } from "@t3tools/contracts/keybindings";
import { app, type BrowserWindow, type Session, shell } from "electron";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as BrowserSession from "./BrowserSession.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";
import * as PreviewPasskeys from "./Passkeys.ts";
import type { RecordingInputOptions } from "./RecordingInput.ts";
import type { makeNativeOperations } from "./ManagerRuntime.ts";

export type PreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

export interface PreviewTabState {
  tabId: string;
  webContentsId: number | null;
  navStatus: PreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  audioMuted: boolean;
  audible: boolean;
  controller: "human" | "agent" | "none";
  capturing: boolean;
  viewerSize: { readonly width: number; readonly height: number } | null;
  favicon?: DesktopPreviewFavicon;
  serverTab?: { readonly threadId: string; readonly tabId: string };
  updatedAt: string;
}

type Listener = (tabId: string, state: PreviewTabState) => Effect.Effect<void>;
type RecordingInputListener = (event: DesktopPreviewRecordingInputEvent) => Effect.Effect<void>;
type PointerEventListener = (event: DesktopPreviewPointerEvent) => Effect.Effect<void>;
type OpenLinkListener = (event: DesktopPreviewOpenLinkEvent) => Effect.Effect<void>;
type FindResultListener = (event: DesktopPreviewFindResultEvent) => Effect.Effect<void>;

// about:blank inherits relaxed guest preferences; external editor schemes must reach the OS handler.
const POPUP_PROTOCOLS = new Set(["http:", "https:"]);

// Main-process loadURL bypasses Chromium's renderer-side restrictions on local and inline URLs.
const IN_PLACE_DENIED_PROTOCOLS = new Set([
  "about:",
  "chrome:",
  "data:",
  "devtools:",
  "file:",
  "filesystem:",
  "javascript:",
  "view-source:",
]);

/**
 * OAuth needs a surviving popup opener. `blob:`, app links (behind the session's `openExternal`
 * prompt) and form POSTs stay in place.
 */
export const previewWindowOpenAction = (details: {
  readonly url: string;
  readonly disposition: Electron.HandlerDetails["disposition"];
  readonly postBody?: Electron.PostBody;
}): "popup" | "new-tab" | "navigate" | "deny" => {
  const protocol = URL.parse(details.url)?.protocol;
  // MSAL redirects on a denied blank popup; navigating the tab would destroy that fallback.
  if (protocol === undefined || IN_PLACE_DENIED_PROTOCOLS.has(protocol)) return "deny";
  if (!POPUP_PROTOCOLS.has(protocol)) return "navigate";
  if (details.disposition === "new-window") return "popup";
  return !details.postBody &&
    (details.disposition === "foreground-tab" || details.disposition === "background-tab")
    ? "new-tab"
    : "navigate";
};

export class PreviewTabNotFoundError extends Schema.TaggedError<PreviewTabNotFoundError>()(
  "PreviewTabNotFoundError",
  { tabId: Schema.String },
) {
  override get message(): string {
    return `Preview tab not found: ${this.tabId}`;
  }
}

export class PreviewWebContentsNotFoundError extends Schema.TaggedError<PreviewWebContentsNotFoundError>()(
  "PreviewWebContentsNotFoundError",
  { tabId: Schema.String, webContentsId: Schema.Number },
) {
  override get message(): string {
    return `WebContents ${this.webContentsId} not found for preview tab ${this.tabId}`;
  }
}

export class PreviewWebviewNotInitializedError extends Schema.TaggedError<PreviewWebviewNotInitializedError>()(
  "PreviewWebviewNotInitializedError",
  { tabId: Schema.String },
) {
  override get message(): string {
    return `Preview tab "${this.tabId}" has no webview registered`;
  }
}

export class PreviewMainWindowClosedError extends Schema.TaggedError<PreviewMainWindowClosedError>()(
  "PreviewMainWindowClosedError",
  { tabId: Schema.String },
) {
  override get message(): string {
    return `Cannot start preview frame capture while the main window is closed: ${this.tabId}`;
  }
}

export class PreviewRecordingArmConflictError extends Schema.TaggedError<PreviewRecordingArmConflictError>()(
  "PreviewRecordingArmConflictError",
  {
    tabId: Schema.String,
    webContentsId: Schema.Number,
    armedTabId: Schema.String,
  },
) {
  override get message(): string {
    return `Preview tab ${this.armedTabId} is still claiming the capture stream, so recording could not start for tab ${this.tabId}`;
  }
}

export class PreviewRecordingCaptureUnavailableError extends Schema.TaggedError<PreviewRecordingCaptureUnavailableError>()(
  "PreviewRecordingCaptureUnavailableError",
  {
    tabId: Schema.String,
    webContentsId: Schema.Number,
  },
) {
  override get message(): string {
    return `Preview recording capture is unavailable for tab ${this.tabId} in WebContents ${this.webContentsId}`;
  }
}

export class PreviewOperationError extends Schema.TaggedError<PreviewOperationError>()(
  "PreviewOperationError",
  {
    operation: Schema.String,
    tabId: Schema.optional(Schema.String),
    webContentsId: Schema.optional(Schema.Number),
    artifactPath: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const context = [
      this.tabId === undefined ? undefined : `tab ${this.tabId}`,
      this.webContentsId === undefined ? undefined : `WebContents ${this.webContentsId}`,
      this.artifactPath === undefined ? undefined : `artifact ${this.artifactPath}`,
    ].filter((value): value is string => value !== undefined);
    return `Desktop preview operation failed: ${this.operation}${context.length === 0 ? "" : ` (${context.join(", ")})`}`;
  }
}

export class PreviewArtifactPathOutsideDirectoryError extends Schema.TaggedError<PreviewArtifactPathOutsideDirectoryError>()(
  "PreviewArtifactPathOutsideDirectoryError",
  {
    artifactPath: Schema.String,
    artifactDirectory: Schema.String,
  },
) {
  override get message(): string {
    return `Preview artifact path ${this.artifactPath} is outside ${this.artifactDirectory}`;
  }
}

export class PreviewArtifactUnavailableError extends Schema.TaggedError<PreviewArtifactUnavailableError>()(
  "PreviewArtifactUnavailableError",
  { artifactId: Schema.String },
) {
  override get message(): string {
    return `Preview capture ${this.artifactId} is not a saved capture file`;
  }
}

export class PreviewArtifactTooLargeError extends Schema.TaggedError<PreviewArtifactTooLargeError>()(
  "PreviewArtifactTooLargeError",
  { artifactId: Schema.String, sizeBytes: Schema.Number, maxBytes: Schema.Number },
) {
  override get message(): string {
    return `Preview capture ${this.artifactId} is ${this.sizeBytes} bytes; the limit is ${this.maxBytes}`;
  }
}

export class PreviewArtifactImageLoadError extends Schema.TaggedError<PreviewArtifactImageLoadError>()(
  "PreviewArtifactImageLoadError",
  { artifactPath: Schema.String },
) {
  override get message(): string {
    return `Preview artifact could not be loaded as an image: ${this.artifactPath}`;
  }
}

export class PreviewAutomationDevToolsOpenError extends Schema.TaggedError<PreviewAutomationDevToolsOpenError>()(
  "PreviewAutomationDevToolsOpenError",
  { webContentsId: Schema.Number },
) {
  override get message(): string {
    return `Close preview DevTools before using agent browser control for WebContents ${this.webContentsId}`;
  }
}

export class PreviewAutomationDebuggerAttachedError extends Schema.TaggedError<PreviewAutomationDebuggerAttachedError>()(
  "PreviewAutomationDebuggerAttachedError",
  { webContentsId: Schema.Number },
) {
  override get message(): string {
    return `Preview control cannot attach to WebContents ${this.webContentsId} because another debugger owns it`;
  }
}

export const PreviewManagerError = Schema.Union([
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
  PreviewMainWindowClosedError,
  PreviewRecordingArmConflictError,
  PreviewRecordingCaptureUnavailableError,
  PreviewOperationError,
  PreviewArtifactPathOutsideDirectoryError,
  PreviewArtifactImageLoadError,
  PreviewArtifactUnavailableError,
  PreviewArtifactTooLargeError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationDebuggerAttachedError,
]);
export type PreviewManagerError = typeof PreviewManagerError.Type;

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly setMainWindow: (window: BrowserWindow) => Effect.Effect<void, PreviewManagerError>;
    readonly setForwardedShortcuts: (
      shortcuts: ReadonlyArray<PreviewForwardedShortcut>,
    ) => Effect.Effect<void>;
    readonly getBrowserSession: (
      scope?: string,
      persistent?: boolean,
      namespace?: BrowserSession.BrowserSessionPartitionNamespace,
    ) => Effect.Effect<Session, PreviewManagerError>;
    readonly isBrowserPartition: (partition: string) => boolean;
    readonly createTab: (
      tabId: string,
      defaults?: DesktopPreviewTabDefaults,
    ) => Effect.Effect<PreviewTabState, PreviewManagerError>;
    readonly closeTab: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly registerWebview: (
      tabId: string,
      webContentsId: number,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly prepareWebview: (webContents: Electron.WebContents) => Effect.Effect<void>;
    readonly navigate: (tabId: string, url: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goBack: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goForward: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly refresh: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly stopLoading: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomIn: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomOut: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly resetZoom: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly reapplyZoom: () => Effect.Effect<void>;
    readonly hardReload: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly findInPage: (
      tabId: string,
      text: string,
      options: { readonly forward: boolean; readonly newSession: boolean },
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly stopFindInPage: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly setColorScheme: (
      tabId: string,
      colorScheme: DesktopPreviewColorScheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setZoomFactor: (
      tabId: string,
      zoomFactor: number,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setAudioMuted: (
      tabId: string,
      audioMuted: boolean,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setShown: (tabId: string, shown: boolean) => Effect.Effect<void>;
    readonly setCaptureDrawn: (tabId: string, drawn: boolean) => Effect.Effect<void>;
    /** Closes DevTools when they are already open. */
    readonly openDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly closeDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly clearCookies: (
      partitions?: ReadonlyArray<string>,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly clearCache: (
      partitions?: ReadonlyArray<string>,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly getBrowserPartition: (
      scope?: string,
      persistent?: boolean,
      namespace?: BrowserSession.BrowserSessionPartitionNamespace,
    ) => Effect.Effect<string, PreviewManagerError>;
    readonly setAnnotationTheme: (
      theme: DesktopPreviewAnnotationTheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setAnnotationSendEnabled: (
      tabId: string,
      enabled: boolean,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly pickElement: (
      tabId: string,
      voice?: DesktopPreviewAnnotationVoiceConfig,
    ) => Effect.Effect<PreviewAnnotationSubmissionResult | null, PreviewManagerError>;
    readonly updateAnnotationVoice: (
      state: DesktopPreviewAnnotationVoiceState,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly cancelPickElement: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly captureScreenshot: (
      tabId: string,
    ) => Effect.Effect<DesktopPreviewScreenshotArtifact, PreviewManagerError>;
    readonly revealArtifact: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly copyArtifactToClipboard: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly readArtifact: (
      artifactId: string,
      maxBytes: number,
    ) => Effect.Effect<Uint8Array, PreviewManagerError>;
    readonly openPictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly closePictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly startRecording: (
      tabId: string,
      options?: RecordingInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly stopRecording: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly saveRecording: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Effect.Effect<DesktopPreviewRecordingArtifact, PreviewManagerError>;
    readonly subscribeStateChanges: (listener: Listener) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribePointerEvents: (
      listener: PointerEventListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeOpenLinks: (
      listener: OpenLinkListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeFindResults: (
      listener: FindResultListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeRecordingInputs: (
      listener: RecordingInputListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/preview/Manager/PreviewManager") {}

type NativeOperations = Effect.Success<ReturnType<typeof makeNativeOperations>>;

const subscribeToSet = <T>(set: Set<T>, listener: T): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      set.add(listener);
    }),
    () =>
      Effect.sync(() => {
        set.delete(listener);
      }),
  ).pipe(Effect.asVoid);

/** @public */
export const make = Effect.gen(function* PreviewManagerMake() {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const browserSession = yield* BrowserSession.BrowserSession;
  const browserHost = yield* DesktopBrowserHost.DesktopBrowserHost;
  const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
  const downloadSessions = new WeakSet<Electron.Session>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parentScope = yield* Effect.scope;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | DesktopRendererHistory.DesktopRendererHistory
    | Path.Path
    | SecureRandom.SecureRandom
    | Scope.Scope
    | DesktopBrowserHost.DesktopBrowserHost
    | BrowserSession.BrowserSession
    | ElectronDialog.ElectronDialog
    | PreviewPasskeys.PreviewPasskeys
  >();

  const copyToDownloads = Effect.fn("PreviewManager.copyToDownloads")(function* (
    source: string,
    fileName: string,
  ) {
    const directory = app.getPath("downloads");
    const extension = path.extname(fileName);
    const stem = path.basename(fileName, extension) || "download";
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const target = path.join(
        directory,
        attempt === 0 ? `${stem}${extension}` : `${stem} (${attempt})${extension}`,
      );
      if (yield* fileSystem.exists(target)) continue;
      const copied = yield* Effect.tryPromise({
        try: () => NodeFSP.copyFile(source, target, NodeFSP.constants.COPYFILE_EXCL),
        catch: (cause) => new PreviewOperationError({ operation: "copyToDownloads", cause }),
      }).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) =>
            error.cause instanceof Error && "code" in error.cause && error.cause.code === "EEXIST",
          () => Effect.succeed(false),
        ),
      );
      if (!copied) continue;
      shell.showItemInFolder(target);
      return;
    }
  });
  const placeServerDownloads = (session: Electron.Session) => {
    if (downloadSessions.has(session)) return;
    downloadSessions.add(session);
    session.on("will-download", (_event, item, source) => {
      browserHost.placeDownload(
        source,
        item,
        browserHost.humanStartedDownload(source)
          ? (savePath, fileName) =>
              copyToDownloads(savePath, fileName).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("preview download copy failed", { cause: error }),
                ),
              )
          : undefined,
      );
    });
  };

  let pendingMainWindow: BrowserWindow | undefined;
  let pendingForwardedShortcuts: ReadonlyArray<PreviewForwardedShortcut> | undefined;
  let pendingAnnotationTheme: DesktopPreviewAnnotationTheme | undefined;
  const stateListeners = new Set<Listener>();
  const pointerListeners = new Set<PointerEventListener>();
  const openLinkListeners = new Set<OpenLinkListener>();
  const findResultListeners = new Set<FindResultListener>();
  const recordingInputListeners = new Set<RecordingInputListener>();
  let loaded: NativeOperations | undefined;

  // Defer loading the 3,400-line preview tab/recording/annotation runtime until a preview tab opens.
  const loadOperations = yield* Effect.cached(
    Effect.promise(() => import("./ManagerRuntime.ts")).pipe(
      Effect.flatMap((mod) =>
        mod.makeNativeOperations(
          environment.browserArtifactsDir,
          environment.path.join(environment.dirname, "preview-pip-preload.cjs"),
        ),
      ),
      Effect.provide(services),
      Effect.tap((ops) =>
        Effect.gen(function* () {
          loaded = ops;
          const notifyListeners = <A extends ReadonlyArray<unknown>>(
            listeners: ReadonlySet<(...args: A) => Effect.Effect<void>>,
            ...args: A
          ) =>
            Effect.forEach(
              [...listeners],
              (listener) => listener(...args).pipe(Effect.ignoreCause),
              { concurrency: "unbounded", discard: true },
            );
          yield* ops
            .subscribeStateChanges((tabId, state) => notifyListeners(stateListeners, tabId, state))
            .pipe(Scope.provide(parentScope));
          yield* ops
            .subscribePointerEvents((event) => notifyListeners(pointerListeners, event))
            .pipe(Scope.provide(parentScope));
          yield* ops
            .subscribeOpenLinks((event) => notifyListeners(openLinkListeners, event))
            .pipe(Scope.provide(parentScope));
          yield* ops
            .subscribeFindResults((event) => notifyListeners(findResultListeners, event))
            .pipe(Scope.provide(parentScope));
          yield* ops
            .subscribeRecordingInputs((event) => notifyListeners(recordingInputListeners, event))
            .pipe(Scope.provide(parentScope));
          if (pendingMainWindow !== undefined) {
            yield* ops.setMainWindow(pendingMainWindow).pipe(Effect.ignore);
          }
          if (pendingForwardedShortcuts !== undefined) {
            yield* ops.setForwardedShortcuts(pendingForwardedShortcuts);
          }
          if (pendingAnnotationTheme !== undefined) {
            yield* ops.setAnnotationTheme(pendingAnnotationTheme).pipe(Effect.ignore);
          }
        }),
      ),
    ),
  );

  return PreviewManager.of({
    setMainWindow: Effect.fn("PreviewManager.setMainWindow")((window) => {
      pendingMainWindow = window;
      return loaded ? loaded.setMainWindow(window) : Effect.void;
    }),
    setForwardedShortcuts: Effect.fn("PreviewManager.setForwardedShortcuts")((shortcuts) => {
      pendingForwardedShortcuts = shortcuts;
      return loaded ? loaded.setForwardedShortcuts(shortcuts) : Effect.void;
    }),
    getBrowserSession: Effect.fn("PreviewManager.getBrowserSession")(
      function* (scope, persistent, namespace) {
        const session = yield* browserSession
          .getSession(scope, persistent, namespace)
          .pipe(
            Effect.mapError(
              (cause) => new PreviewOperationError({ operation: "getBrowserSession", cause }),
            ),
          );
        placeServerDownloads(session);
        passkeys.installSessionHandlers(session);
        return session;
      },
    ),
    isBrowserPartition: browserSession.isPartition,
    createTab: Effect.fn("PreviewManager.createTab")((tabId, defaults) =>
      Effect.flatMap(loadOperations, (ops) => ops.createTab(tabId, defaults)),
    ),
    closeTab: Effect.fn("PreviewManager.closeTab")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.closeTab(tabId)),
    ),
    registerWebview: Effect.fn("PreviewManager.registerWebview")((tabId, webContentsId) =>
      Effect.flatMap(loadOperations, (ops) => ops.registerWebview(tabId, webContentsId)),
    ),
    prepareWebview: Effect.fn("PreviewManager.prepareWebview")((webContents) =>
      Effect.flatMap(loadOperations, (ops) => ops.prepareWebview(webContents)),
    ),
    navigate: Effect.fn("PreviewManager.navigate")((tabId, url) =>
      Effect.flatMap(loadOperations, (ops) => ops.navigate(tabId, url)),
    ),
    goBack: Effect.fn("PreviewManager.goBack")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.goBack(tabId)),
    ),
    goForward: Effect.fn("PreviewManager.goForward")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.goForward(tabId)),
    ),
    refresh: Effect.fn("PreviewManager.refresh")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.refresh(tabId)),
    ),
    stopLoading: Effect.fn("PreviewManager.stopLoading")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.stopLoading(tabId)),
    ),
    zoomIn: Effect.fn("PreviewManager.zoomIn")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.zoomIn(tabId)),
    ),
    zoomOut: Effect.fn("PreviewManager.zoomOut")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.zoomOut(tabId)),
    ),
    resetZoom: Effect.fn("PreviewManager.resetZoom")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.resetZoom(tabId)),
    ),
    reapplyZoom: Effect.fn("PreviewManager.reapplyZoom")(() =>
      loaded ? loaded.reapplyZoom() : Effect.void,
    ),
    hardReload: Effect.fn("PreviewManager.hardReload")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.hardReload(tabId)),
    ),
    findInPage: Effect.fn("PreviewManager.findInPage")((tabId, text, options) =>
      Effect.flatMap(loadOperations, (ops) => ops.findInPage(tabId, text, options)),
    ),
    stopFindInPage: Effect.fn("PreviewManager.stopFindInPage")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.stopFindInPage(tabId)),
    ),
    setColorScheme: Effect.fn("PreviewManager.setColorScheme")((tabId, colorScheme) =>
      Effect.flatMap(loadOperations, (ops) => ops.setColorScheme(tabId, colorScheme)),
    ),
    setZoomFactor: Effect.fn("PreviewManager.setZoomFactor")((tabId, zoomFactor) =>
      Effect.flatMap(loadOperations, (ops) => ops.setZoomFactor(tabId, zoomFactor)),
    ),
    setAudioMuted: Effect.fn("PreviewManager.setAudioMuted")((tabId, audioMuted) =>
      Effect.flatMap(loadOperations, (ops) => ops.setAudioMuted(tabId, audioMuted)),
    ),
    setShown: Effect.fn("PreviewManager.setShown")((tabId, shown) =>
      loaded ? loaded.setShown(tabId, shown) : Effect.void,
    ),
    setCaptureDrawn: Effect.fn("PreviewManager.setCaptureDrawn")((tabId, drawn) =>
      loaded ? loaded.setCaptureDrawn(tabId, drawn) : Effect.void,
    ),
    openDevTools: Effect.fn("PreviewManager.openDevTools")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.openDevTools(tabId)),
    ),
    closeDevTools: Effect.fn("PreviewManager.closeDevTools")((tabId) =>
      loaded ? loaded.closeDevTools(tabId) : Effect.void,
    ),
    clearCookies: Effect.fn("PreviewManager.clearCookies")(function* (partitions) {
      yield* browserSession
        .clearCookies(partitions)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "clearCookies", cause }),
          ),
        );
    }),
    clearCache: Effect.fn("PreviewManager.clearCache")(function* (partitions) {
      yield* browserSession
        .clearCache(partitions)
        .pipe(
          Effect.mapError((cause) => new PreviewOperationError({ operation: "clearCache", cause })),
        );
    }),
    getBrowserPartition: Effect.fn("PreviewManager.getBrowserPartition")(
      function* (scope, persistent, namespace) {
        return yield* browserSession
          .getPartition(scope, persistent, namespace)
          .pipe(
            Effect.mapError(
              (cause) => new PreviewOperationError({ operation: "getBrowserPartition", cause }),
            ),
          );
      },
    ),
    setAnnotationTheme: Effect.fn("PreviewManager.setAnnotationTheme")((theme) => {
      pendingAnnotationTheme = theme;
      return loaded ? loaded.setAnnotationTheme(theme) : Effect.void;
    }),
    setAnnotationSendEnabled: Effect.fn("PreviewManager.setAnnotationSendEnabled")(
      (tabId, enabled) =>
        Effect.flatMap(loadOperations, (ops) => ops.setAnnotationSendEnabled(tabId, enabled)),
    ),
    pickElement: Effect.fn("PreviewManager.pickElement")((tabId, voice) =>
      Effect.flatMap(loadOperations, (ops) => ops.pickElement(tabId, voice)),
    ),
    updateAnnotationVoice: Effect.fn("PreviewManager.updateAnnotationVoice")((state) =>
      Effect.flatMap(loadOperations, (ops) => ops.updateAnnotationVoice(state)),
    ),
    cancelPickElement: Effect.fn("PreviewManager.cancelPickElement")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.cancelPickElement(tabId)),
    ),
    captureScreenshot: Effect.fn("PreviewManager.captureScreenshot")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.captureScreenshot(tabId)),
    ),
    revealArtifact: Effect.fn("PreviewManager.revealArtifact")((artifactPath) =>
      Effect.flatMap(loadOperations, (ops) => ops.revealArtifact(artifactPath)),
    ),
    copyArtifactToClipboard: Effect.fn("PreviewManager.copyArtifactToClipboard")((artifactPath) =>
      Effect.flatMap(loadOperations, (ops) => ops.copyArtifactToClipboard(artifactPath)),
    ),
    readArtifact: Effect.fn("PreviewManager.readArtifact")((artifactId, maxBytes) =>
      Effect.flatMap(loadOperations, (ops) => ops.readArtifact(artifactId, maxBytes)),
    ),
    openPictureInPicture: Effect.fn("PreviewManager.openPictureInPicture")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.openPictureInPicture(tabId)),
    ),
    closePictureInPicture: Effect.fn("PreviewManager.closePictureInPicture")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.closePictureInPicture(tabId)),
    ),
    startRecording: Effect.fn("PreviewManager.startRecording")((tabId, options) =>
      Effect.flatMap(loadOperations, (ops) => ops.startRecording(tabId, options)),
    ),
    stopRecording: Effect.fn("PreviewManager.stopRecording")((tabId) =>
      Effect.flatMap(loadOperations, (ops) => ops.stopRecording(tabId)),
    ),
    saveRecording: Effect.fn("PreviewManager.saveRecording")((tabId, mimeType, data) =>
      Effect.flatMap(loadOperations, (ops) => ops.saveRecording(tabId, mimeType, data)),
    ),
    subscribeStateChanges: Effect.fn("PreviewManager.subscribeStateChanges")((listener) =>
      subscribeToSet(stateListeners, listener),
    ),
    subscribePointerEvents: Effect.fn("PreviewManager.subscribePointerEvents")((listener) =>
      subscribeToSet(pointerListeners, listener),
    ),
    subscribeOpenLinks: Effect.fn("PreviewManager.subscribeOpenLinks")((listener) =>
      subscribeToSet(openLinkListeners, listener),
    ),
    subscribeFindResults: Effect.fn("PreviewManager.subscribeFindResults")((listener) =>
      subscribeToSet(findResultListeners, listener),
    ),
    subscribeRecordingInputs: Effect.fn("PreviewManager.subscribeRecordingInputs")((listener) =>
      subscribeToSet(recordingInputListeners, listener),
    ),
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
