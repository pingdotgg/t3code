// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.
// Screencasts ignore emulated device scale; real 2x keeps captures sharp.
// --disable-gpu uses cheaper software compositing while preserving SwiftShader WebGL.
import {
  BrowserProfile,
  BrowserProfileId,
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_BROWSER_RECORDING_FRAME_RATE,
  FILL_PREVIEW_VIEWPORT,
  findBrowserProfile,
  INCOGNITO_BROWSER_PROFILE_ID,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
  type PreviewReportProfilesInput,
  type PreviewReportStatusInput,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  EXTERNAL_CDP_SUPPORTED_OPERATIONS,
  type PreviewListBackendsResult,
  type PreviewProbeChromiumCdpResult,
  PreviewViewportSetting as PreviewViewportSettingSchema,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type PreviewAutomationActionEvent,
  type PreviewAutomationClickInput,
  type PreviewAutomationDialogInput,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationHoverInput,
  type PreviewAutomationLoadError,
  type PreviewAutomationNavigateInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationOpenInput,
  type PreviewAutomationPressInput,
  type PreviewAutomationProfile,
  type PreviewAutomationHandoffInput,
  type PreviewAutomationHandoffResult,
  type PreviewAutomationRunInput,
  type PreviewHandoffKind,
  type PreviewHandoffState,
  type PreviewAutomationRequest,
  type PreviewAutomationResizeInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSetColorSchemeInput,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationStatus,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
  PreviewClearProfileError,
  type PreviewEvent,
  type PreviewNavStatus,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
  ThreadId,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type PreviewAppearancePreference,
  PREVIEW_TITLE_MAX_LENGTH,
  truncatePreviewTitle,
} from "@t3tools/contracts";
import { AgentScope, agentScopeLauncherScript } from "@t3tools/shared/AgentScope";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatCookieHeader } from "@t3tools/shared/cookieHeader";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { appLinkUrl } from "@t3tools/shared/appLinks";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import { constVoid } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type {
  BrowserContext,
  CDPSession,
  Download,
  FileChooser,
  Frame,
  Page,
} from "playwright-core";

import { PENDING_ATTACHMENT_THREAD_SEGMENT } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as BrowserBackend from "./BrowserBackend.ts";
import * as BrowserBackendRegistry from "./BrowserBackendRegistry.ts";
import { BrowserCookieReader } from "./BrowserCookieReader.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import * as ExternalChromiumBackend from "./ExternalChromiumBackend.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as PreviewManager from "./Manager.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { isPrivateBrowserThread, PRIVATE_BROWSER_THREAD_PREFIX } from "./privateBrowserTab.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import { presentAsChrome, ServerBrowserContexts } from "./ServerBrowserContexts.ts";
import * as ScriptRunner from "./ScriptRunner.ts";
import * as WebExtensionBackend from "./WebExtensionBackend.ts";
import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";
import { installNoisePreviewDocument } from "./NoisePreviewDocument.ts";
import { installPdfDocumentNavigation, isPdfAssetUrl } from "./PdfDocumentNavigation.ts";

type ServerBrowserContextsLike = Pick<
  ServerBrowserContexts,
  | "contextFor"
  | "scratchPage"
  | "connectDesktopPage"
  | "clearProfile"
  | "close"
  | "openDebugContext"
  | "withContext"
  | "hasProfile"
>;

interface ServerBrowserContextsFactory {
  readonly create: (
    options: ConstructorParameters<typeof ServerBrowserContexts>[0],
  ) => ServerBrowserContextsLike;
  readonly presentAsChrome: typeof presentAsChrome;
}

export const ServerBrowserContextsProvider = Context.Reference<ServerBrowserContextsFactory>(
  "t3/preview/ServerBrowser/ServerBrowserContextsProvider",
  {
    defaultValue: () => ({
      create: (options) => new ServerBrowserContexts(options),
      presentAsChrome,
    }),
  },
);

const SERVER_HOST_CLIENT_ID = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
const isScriptTimeout = Schema.is(ScriptRunner.PreviewAutomationTimeoutError);
const isScriptAborted = Schema.is(ScriptRunner.PreviewScriptAbortedError);
// Each client's report is capped, but the saved catalog is their union, so it has no cap.
const SavedProfilesJson = Schema.fromJsonString(
  Schema.Struct({ profiles: Schema.Array(BrowserProfile), defaultProfileId: BrowserProfileId }),
);
const decodeSavedProfiles = Schema.decodeUnknownEffect(SavedProfilesJson);
const encodeSavedProfiles = Schema.encodeSync(SavedProfilesJson);
const RENDER_SCALE = 2;
// Chromium sends its next frame once one is acked, so the spacing of acks caps viewers near
// 30 fps however many unacked frames the host allows (headless Chromium three, desktop one).
const SCREENCAST_ACK_INTERVAL_MS = 33;
const SCREENCAST_SETTLE_MS = 200;
const SCREENCAST_MOTION_FRAMES = 4;
const SCREENCAST_MOTION_WINDOW_MS = 300;
const SCREENCAST_MOTION_QUALITY = 50;
const HOST_RECONNECT_DELAY = "1 second";
const DESKTOP_ATTACH_TIMEOUT = "10 seconds";
// A viewer still is best-effort; a capture Chromium never answers must not hold the capture lock.
const VIEWER_STILL_TIMEOUT_MS = 2_000;
const VIEWER_OUTPUT_LIMIT = 64;
const RECORDING_SCREENCAST = { format: "jpeg", quality: 90, everyNthFrame: 1 } as const;
const RECORDING_BINARY_EXPORT_MIN_BYTES = 8 * 1024 * 1024;
const RECORDING_DOWNLOAD_TIMEOUT_MS = 5_000;
const decodeViewportSetting = Schema.decodeUnknownSync(PreviewViewportSettingSchema);
const AGENT_CURSOR_MOVE_MS = 160;
const AGENT_CURSOR_CLICK_LEAD_MS = 40;
/** A dialog blocks page script, so a desktop size read gives up after this. */
const DESKTOP_VIEWPORT_READ_TIMEOUT = "1 second";
/**
 * A screencast that never acknowledges a pause or resume holds the capture lock no
 * longer than this. Twice this plus the 10 second snapshot deadline fits the broker's
 * 15 second budget.
 */
const SCREENCAST_SETTLE_TIMEOUT_MS = 2000;
/** A desktop page that keeps its size draws nothing on a resize, so the wait gives up. */
const DESKTOP_RESIZE_WAIT_MS = 1000;
/** Answered only once the guest paints a frame; one pixel keeps it cheap. */
const DESKTOP_PAINT_CAPTURE = {
  format: "jpeg",
  quality: 1,
  clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
} as const;
// A revealed tab's client opens the panel and attaches its stream a few round trips later, remote ones included.
const REVEAL_VIEWER_WAIT_MS = 1000;
// A desktop panel's shown report waits on the renderer's layout, which a busy machine can push past a second.
const REVEAL_DESKTOP_SHOWN_WAIT_MS = 3000;
/** Operations that act on the page an external Chromium tab currently shows. */
const EXTERNAL_CDP_INTERACTION_OPERATIONS: ReadonlySet<string> = new Set([
  "click",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "drag",
  "upload",
  "evaluate",
  "waitFor",
  "run",
  "snapshot",
]);

const NOT_VISIBLE_REASON =
  "No client has this tab on screen: the user is not looking at this thread, or its browser panel shows something else. The tab stays in this thread's browser panel. If the user should see it, tell them to open it there; opening it again will not show it.";

const DESKTOP_MISSED_WARNING =
  "The desktop app did not take this tab, usually because no T3 Code window is open. It runs in T3's separate headless browser, which does not share the desktop app's sign-ins or cookies, and some sites refuse to sign in there. If the page needs the user's accounts, ask them to open the T3 Code window, then open the page again in a new tab (reuseExistingTab false).";

const sleepUntil = (deadline: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));

const awaitViewer = async (tab: ServerTab, timeoutMs: number) => {
  const attached = (tab.viewerAttached ??= Promise.withResolvers());
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    attached.promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    }),
  ]);
  clearTimeout(timer);
};

const EDITABLE_AT_POINT_SCRIPT = `(x, y) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "LABEL" && element.control) element = element.control;
  if (!element) return false;
  if (element.tagName === "IFRAME" || element.tagName === "FRAME") return true;
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA") return !element.disabled && !element.readOnly;
  if (element.tagName !== "INPUT") return false;
  const nonText = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
  return !nonText.includes(element.type) && !element.disabled && !element.readOnly;
}`;
// Larger selects keep the real press: their options would not fit the 8 MB viewer socket bound.
const SELECT_MENU_OPTION_LIMIT = 10_000;
const SELECT_MENU_LABEL_LIMIT = 150;
/**
 * Guards the dropdown select at a viewport point so the trusted press that follows runs page
 * handlers, then is cancelled after them; `pressed` records whether the page cancelled it first.
 * Returns null where the native popup should open, including selects in frames.
 */
const GUARD_SELECT_AT_POINT_SCRIPT = `(x, y, optionLimit) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "OPTION") element = element.closest("select");
  if (!element || element.tagName !== "SELECT") return null;
  if (element.multiple || element.size > 1 || element.matches(":disabled")) return null;
  // A customizable select draws its picker in the page, where the stream already shows it.
  if (
    getComputedStyle(element).appearance === "base-select" &&
    getComputedStyle(element, "::picker(select)").appearance === "base-select"
  )
    return null;
  if (element.options.length > optionLimit) return null;
  const state = { select: element, pressed: false, cancelled: false };
  let settled = false;
  const settle = (event) => {
    if (settled || !event.composedPath().includes(element)) return;
    settled = true;
    state.pressed = !event.defaultPrevented;
    Event.prototype.preventDefault.call(event);
    if (state.pressed) element.focus({ preventScroll: true });
  };
  // A page that stops the press keeps it from the bubbling guard, so stopping it settles it;
  // the page may still cancel it afterwards, which cancelled records.
  const watch = (event) => {
    event.preventDefault = function () {
      if (this.composedPath().includes(element)) state.cancelled = true;
      return Event.prototype.preventDefault.call(this);
    };
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      const stop = event[name];
      event[name] = function () {
        settle(this);
        return stop.call(this);
      };
    }
  };
  addEventListener("mousedown", watch, true);
  addEventListener("mousedown", settle);
  state.stop = () => {
    removeEventListener("mousedown", watch, true);
    removeEventListener("mousedown", settle);
  };
  return state;
}`;
/** Describes a pressed select in viewport CSS px and keeps the offered options. */
const OFFER_SELECT_MENU_SCRIPT = `function (labelLimit, optionLimit) {
  const select = this.select;
  // Page handlers ran in between: they may have added options or removed the select.
  if (!this.pressed || this.cancelled || !select.isConnected || !select.ownerDocument.defaultView) return null;
  if (select.options.length > optionLimit) return null;
  const { left, top, width, height } = select.getBoundingClientRect();
  const view = select.ownerDocument.defaultView;
  const shown = (element) => !element.hidden && view.getComputedStyle(element).display !== "none";
  this.offered = Array.from(select.options).filter(
    (option) => shown(option) && (option.parentElement.tagName !== "OPTGROUP" || shown(option.parentElement)),
  );
  return {
    options: this.offered.map((option) => ({
      label: option.label.slice(0, labelLimit).replace(/[\\uD800-\\uDBFF]$/u, ""),
      disabled: option.matches(":disabled"),
    })),
    selectedIndex: this.offered.indexOf(select.options[select.selectedIndex]),
    x: left,
    y: top,
    width,
    height,
  };
}`;
const CHOOSE_SELECT_OPTION_SCRIPT = `function (index) {
  const { select, offered } = this;
  const option = offered && offered[index];
  if (!option || !option.isConnected || !select.ownerDocument.defaultView || option.closest("select") !== select) return;
  if (option.matches(":disabled") || select.matches(":disabled") || option.selected) return;
  option.selected = true;
  select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}`;
const UNATTACHED_FILL_VIEWPORT = { width: 1280, height: 800 } as const;
const NAVIGATION_TIMEOUT_MS = 15_000;
// Status reads run in the renderer; a busy page must not hold a status past the broker's grace.
const STATUS_READ_MS = 250;
const VIEWER_NAVIGATION_OPTIONS = { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS } as const;
const ACTION_TIMELINE_LIMIT = 50;

export class ServerBrowserTabNotFoundError extends Schema.TaggedError<
  ServerBrowserTabNotFoundError,
  { readonly brand: unique symbol }
>()("ServerBrowserTabNotFoundError", {
  threadId: Schema.String,
  tabId: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "The server preview tab does not exist.";
  }
}

const isTabNotFound = Schema.is(ServerBrowserTabNotFoundError);
const isHostSetupError = Schema.is(
  Schema.Union([
    PreviewBrowserHost.PreviewBrowserSandboxError,
    PreviewBrowserHost.PreviewBrowserLibrariesError,
    PreviewBrowserHost.PreviewBrowserRootError,
  ]),
);

class ServerBrowserDownloadsCleanupError extends Schema.TaggedError<
  ServerBrowserDownloadsCleanupError,
  { readonly brand: unique symbol }
>()("ServerBrowserDownloadsCleanupError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "The server preview could not clear earlier downloads.";
  }
}

export class ServerBrowserLaunchError extends Schema.TaggedError<
  ServerBrowserLaunchError,
  { readonly brand: unique symbol }
>()("ServerBrowserLaunchError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "The server preview browser could not start.";
  }
}

export type ServerBrowserViewerOutput =
  | {
      readonly _tag: "frame";
      readonly data: Uint8Array;
      readonly ack: Effect.Effect<void>;
    }
  | { readonly _tag: "viewport"; readonly width: number; readonly height: number }
  | {
      readonly _tag: "control";
      readonly canOperate: boolean;
      readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
      readonly generation: number;
      readonly dialog: {
        readonly dialogId: string;
        readonly type: string;
        readonly message: string;
        readonly defaultValue: string;
        readonly authChallengeId?: string;
      } | null;
    }
  | {
      readonly _tag: "probe";
      readonly x: number;
      readonly y: number;
      readonly editable: boolean;
    }
  | { readonly _tag: "clipboard"; readonly text: string }
  | {
      readonly _tag: "pointer";
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
      readonly sequence: number;
    }
  | {
      readonly _tag: "fileChooser";
      readonly id: string;
      readonly multiple: boolean;
      readonly accept: string;
    }
  | { readonly _tag: "fileChooserClosed"; readonly id: string }
  | {
      readonly _tag: "selectMenu";
      readonly id: string;
      readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
      readonly selectedIndex: number;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | { readonly _tag: "selectMenuClosed"; readonly id: string }
  | { readonly _tag: "popup"; readonly tabId: string }
  | {
      readonly _tag: "download";
      readonly id: string;
      readonly fileName: string;
      readonly sizeBytes: number;
    }
  | { readonly _tag: "gone" }
  | { readonly _tag: "reconnect" };

export interface ServerBrowserViewer {
  readonly output: Queue.Dequeue<ServerBrowserViewerOutput>;
  readonly input: (message: unknown) => Effect.Effect<void>;
  readonly setPaused: (paused: boolean) => Effect.Effect<void>;
  /** Changes the frame size cap without detaching, so control stays with this viewer. */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => Effect.Effect<void>;
}

export type ProfileReporter = (input: PreviewReportProfilesInput) => Effect.Effect<void>;

export class ServerBrowser extends Context.Service<
  ServerBrowser,
  {
    readonly attachViewer: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly maxWidth: number;
      readonly maxHeight: number;
      readonly quality: number;
      readonly canOperate: boolean;
      readonly sessionId?: string;
      readonly paused?: boolean;
    }) => Effect.Effect<
      ServerBrowserViewer,
      ServerBrowserTabNotFoundError | ServerBrowserLaunchError,
      Scope.Scope
    >;

    readonly answerFileChooser: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly chooserId: string;
      readonly files: ReadonlyArray<{
        readonly name: string;
        readonly mimeType: string;
        readonly buffer: Buffer;
      }>;
    }) => Effect.Effect<boolean>;
    readonly openDownload: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly downloadId: string;
    }) => Effect.Effect<Option.Option<{ readonly path: string; readonly fileName: string }>>;

    readonly clearProfile: (profileId: string) => Effect.Effect<void, PreviewClearProfileError>;

    readonly openPrivateTab: (
      url: string,
      sessionId: string,
      persistentProfileId?: string,
    ) => Effect.Effect<
      { readonly threadId: string; readonly tabId: string; readonly port: number },
      ServerBrowserLaunchError,
      Scope.Scope
    >;

    readonly profileReporter: Effect.Effect<ProfileReporter, never, Scope.Scope>;

    /** A human finished (or abandoned) the step the agent handed off; the waiting call resumes. */
    readonly resolveHandoff: (
      threadId: string,
      tabId: string,
      outcome: "resumed" | "cancelled",
    ) => Effect.Effect<boolean>;

    /** Every backend, after refreshing this machine's external Chromium browsers. */
    readonly listBackends: () => Effect.Effect<PreviewListBackendsResult>;
    /** Probes one loopback Chromium DevTools endpoint, or the saved one when omitted. */
    readonly probeChromiumCdp: (endpoint?: string) => Effect.Effect<PreviewProbeChromiumCdpResult>;
  }
>()("t3/preview/ServerBrowser") {}

interface ViewerState {
  readonly id: string;
  readonly canOperate: boolean;
  readonly pressedKeys: Map<string, { key: string; code: string }>;
  readonly pressedButtons: Map<"left" | "middle" | "right", { x: number; y: number }>;
  /** Handle for the guarded select under a held left press; its release offers the menu. */
  selectPress: string | null;
  /** Handle for the select and options this viewer was last offered; only that offer answers. */
  selectMenu: {
    readonly id: string;
    readonly objectId: string;
    readonly session: CDPSession;
  } | null;
  readonly push: (output: ServerBrowserViewerOutput) => void;
  readonly pause: () => Promise<void>;
  readonly resume: () => Promise<void>;
  paused: boolean;
  scrolledAt: number;

  requestedSize: { width: number; height: number; order: number } | null;
}

interface EncoderWindow {
  __t3Recorder: {
    cursor(x: number, y: number, click: boolean): void;
    frame(data: string, width: number): Promise<boolean>;
    stop(): Promise<{ mimeType: string | null; count: number; bytes: number }>;
    chunk(index: number): Promise<string>;
    download(): void;
  };
}

interface Recording {
  readonly encoder: Page;
  readonly session: CDPSession;
  readonly startedAt: string;
  readonly framesInFlight: Set<Promise<void>>;
  screencastParams: Promise<void>;
  crashed: boolean;
}

const recorderCrashed = (stage: string) =>
  new ServerBrowserPage.ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: `The recording encoder crashed ${stage}; the recording was discarded.`,
  });

interface DialogResponse {
  readonly accept: boolean;
  readonly promptText?: string | undefined;
  readonly authChallengeId?: string | undefined;
  readonly username?: string;
  readonly password?: string;
}

interface PendingDialog {
  readonly dialogId: string;
  readonly authChallengeId?: string;
  readonly type: string;
  readonly message: string;
  readonly defaultValue: string;
  readonly accept: (input: DialogResponse) => Promise<void>;
  readonly dismiss: () => Promise<void>;
}

interface ServerTab {
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly frameSessions: Map<Frame, CDPSession>;
  /** Copy reads run in key order, outside the input queue. */
  copyReads: Promise<void>;
  /** When the last copy or cut key was acknowledged; the next one starts after it. */
  copyKeyedUntil: number;
  readonly createdAt: number;
  usedAt: number;
  readonly viewers: Set<ViewerState>;
  viewerAttached: PromiseWithResolvers<void> | null;
  readonly consoleEntries: Array<PreviewAutomationConsoleEntry>;
  readonly networkEntries: Array<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: Array<PreviewAutomationActionEvent>;
  readonly control: SessionControl;
  /** Re-run whenever control changes: a human takeover or a close releases waiters and scripts. */
  readonly controlListeners: Set<() => void>;
  readonly scriptAborts: Set<AbortController>;
  handoff: PreviewHandoffState | null;
  agentOperating: boolean;
  fileChooserIntercepted: boolean;
  readonly onFileChooser: (chooser: FileChooser) => void;

  readonly isolatedContext: boolean;

  readonly desktop: { readonly close: () => Promise<void> } | null;
  /** An agent-created background tab in the user's external Chromium browser. */
  readonly externalCdp: { readonly backendId: string; readonly close: () => Promise<void> } | null;
  /** A desktop app was connected but did not take the tab, so it runs without the user's profile. */
  readonly desktopMissed: boolean;
  readonly profileId: string | undefined;
  readonly openerTabId: string | undefined;

  readonly downloads: Array<ServerDownload>;
  fileChooser: {
    readonly id: string;
    readonly chooser: FileChooser;
    readonly accept: string;
    readonly offeredTo: string | null;
  } | null;
  dialog: PendingDialog | null;
  /** Released when an HTTP auth challenge holds a navigation until it is answered. */
  readonly authWaiters: Set<() => void>;
  setting: PreviewViewportSetting;
  /** The setting a desktop tab was last sized for; `setting` may run ahead of it. */
  desktopSetting: PreviewViewportSetting;
  colorScheme: PreviewAppearancePreference;
  zoomFactor: number;
  /** Last usable CSS size measured on the desktop. */
  desktopViewport: { readonly width: number; readonly height: number } | null;
  desktopViewportRead: Promise<ServerTab["desktopViewport"]>;
  /** A read queued behind `desktopViewportRead`, shared by every caller that waits for it. */
  desktopViewportNext: Promise<ServerTab["desktopViewport"]> | null;
  /** A page resize or load since the last read started; status measures again. */
  desktopViewportStale: boolean;
  /** Counts page resizes, loads and dialog closes, so a caller can tell one landed during a read. */
  desktopViewportChanges: number;
  desktopViewportMeasuredChanges: number;
  /** Settles at the desktop page's next main-frame resize. */
  desktopResize: PromiseWithResolvers<void>;
  /** The last resize failed undrawn, so the tab's setting is a size the page never took. */
  desktopResizeUndrawn: boolean;
  loading: boolean;
  loadError: PreviewAutomationLoadError | undefined;
  /** The renderer crash this page died of, or the one the page it replaced died of. */
  crash: PreviewAutomationLoadError | undefined;
  /** What Reload loads after a crash; the reported URL is shortened and drops data payloads. */
  crashedUrl: string | undefined;
  readonly privateInitialUrl: string | undefined;
  closing: boolean;
  recording: Recording | null;
  initialNavigation: Promise<void> | null;
  pendingInitialRequestUrl: string | null;
  navigationGeneration: number;
  stoppedGeneration: number | null;
  /** The reported title a watch in the main document's isolated world waits to change from. */
  titleWatch: { readonly contextId: number; readonly title: string } | null;
  lastReport: PreviewReportStatusInput | null;

  abortedNavigation: {
    readonly url: string;
    readonly generation: number;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null;

  recordingStart: Promise<Recording> | null;
  captureLock: Promise<void>;
  capturing: number;
}

interface ServerDownload {
  readonly id: string;
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly completedAt: string;
}

/** Read-only operations remain available during human control; evaluate requires control because scripts can mutate the page. */
const READ_OPERATIONS: ReadonlySet<PreviewAutomationRequest["operation"]> = new Set([
  "status",
  "snapshot",
  "waitFor",
]);

const AGENT_TAB_LIMIT = 8;
const SERVER_TAB_LIMIT = 32;
const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
const AGENT_TAB_CLOSE_DELAY = "3 minutes";
const IDLE_SWEEP_INTERVAL = "1 minute";

const DOWNLOAD_LIMIT = 20;
const ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS = 5_000;
const PAGE_CLOSE_GRACE_MS = 5_000;
const DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Cut between grapheme clusters: half an emoji serializes to a lone surrogate escape, which
// provider JSON parsers reject, and half a flag or joined emoji draws as a different character.
const cutText = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  let kept = "";
  for (const { segment } of graphemes.segment(text)) {
    if (kept.length + segment.length > limit) break;
    kept += segment;
  }
  return kept;
};

const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

const pushBounded = <A>(
  buffer: Array<A>,
  entry: A,
  limit = ServerBrowserPage.DIAGNOSTIC_BUFFER_LIMIT,
) => {
  buffer.push(entry);
  if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
};

const viewportSettingsEqual = (left: PreviewViewportSetting, right: PreviewViewportSetting) =>
  left._tag === right._tag &&
  (left._tag === "fill" ||
    (right._tag !== "fill" && left.width === right.width && left.height === right.height));

const fixedViewportSize = (setting: PreviewViewportSetting) =>
  setting._tag === "fill" ? null : { width: setting.width, height: setting.height };

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const num = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const modifiersOf = (message: Record<string, unknown>) => {
  const value = num(message.modifiers);
  return Number.isInteger(value) && value >= 0 && value < 16 ? value : 0;
};

// Linux/headless Chromium needs commands for Cmd editing shortcuts and Ctrl copy/cut.
const editingCommand = (key: string, modifiers: number) => {
  const modifier = modifiers & 0b0111;
  if (modifier !== 2 && modifier !== 4) return null;
  const lower = key.toLowerCase();
  const command =
    lower === "c"
      ? "copy"
      : lower === "x"
        ? "cut"
        : modifier !== 4
          ? null
          : lower === "a"
            ? "selectAll"
            : lower === "z"
              ? modifiers & 8
                ? "redo"
                : "undo"
              : null;
  return command ? { commands: [command] } : null;
};

const TITLE_WORLD = "t3-preview-title";
const TITLE_BINDING = "__t3PreviewTitleChanged";
// Observe root replacement without subscribing to body subtree mutations.
const titleChange = (reported: string) => `void new Promise((resolve) => {
  const truncate = (title) => {
    const cut = title.slice(0, ${PREVIEW_TITLE_MAX_LENGTH}).replace(/[\\uD800-\\uDBFF]$/u, '');
    const indicators = /\\p{RI}+$/u.exec(cut)?.[0].length ?? 0;
    return indicators % 4 === 2 && /^\\p{RI}/u.test(title.slice(cut.length)) ? cut.slice(0, -2) : cut;
  };
  const changed = () => truncate(document.title) !== ${JSON.stringify(reported)};
  if (changed()) return resolve();
  let head;
  let root;
  let title;
  const observer = new MutationObserver(() => {
    if (changed()) {
      observer.disconnect();
      resolve();
    } else if (head !== document.head || root !== document.documentElement || title !== document.querySelector('title')) {
      observe();
    }
  });
  const observe = () => {
    observer.disconnect();
    observer.observe(document, { childList: true });
    root = document.documentElement;
    head = document.head;
    title = document.querySelector('title');
    if (root) observer.observe(root, { childList: true });
    if (head) observer.observe(head, { subtree: true, childList: true, characterData: true });
    if (title && !head?.contains(title)) {
      observer.observe(title, { subtree: true, childList: true, characterData: true });
      for (let ancestor = title.parentElement; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, { childList: true });
      }
    }
  };
  observe();
}).then(() => ${TITLE_BINDING}(""))`;

const CLIPBOARD_TEXT_LIMIT = 1024 * 1024;
const CLIPBOARD_WORLD = "t3-preview-clipboard";
// Chromium shares its clipboard across contexts; capture real copy/cut keys in a page-inaccessible world instead.
const CLIPBOARD_SCRIPT = `(() => {
  let keying = false;
  // One entry per copy or cut key, oldest first, so a later key cannot overwrite an unread copy.
  const copies = [];
  // The same Ctrl or Cmd + C or X that editingCommand sends as copy or cut.
  addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.altKey || event.ctrlKey === event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key !== "c" && key !== "x") return;
    keying = true;
    copies.push({ at: Date.now(), text: "" });
    setTimeout(() => { keying = false; });
  }, true);
  const selection = () => {
    let field = document.activeElement;
    while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.selectionStart !== null)
      return field.value.slice(field.selectionStart, field.selectionEnd ?? field.selectionStart);
    return String(document.getSelection() ?? "");
  };
  const record = (text) => {
    const copy = copies.at(-1);
    if (copy) copy.text = String(text ?? "").slice(0, ${CLIPBOARD_TEXT_LIMIT});
  };
  // Capturing at window runs before page handlers can stop the event, and
  // before cut removes the selection.
  const snapshot = (event) => {
    if (keying && event.isTrusted) record(selection());
  };
  // Bubbling back to window picks up text a page handler set instead.
  const replace = (event) => {
    if (keying && event.isTrusted && event.defaultPrevented) record(event.clipboardData?.getData("text/plain"));
  };
  for (const type of ["copy", "cut"]) {
    addEventListener(type, snapshot, true);
    addEventListener(type, replace);
  }
  // A key's copy was keyed between its dispatch and acknowledgement; older copies are stale.
  globalThis.takeCopy = (since, until) => {
    while (copies.length > 0 && copies[0].at < since) copies.shift();
    return copies[0] && copies[0].at <= until ? copies.shift().text : "";
  };
})();`;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const host = { platform: yield* HostProcess.Platform, arch: yield* HostProcess.Architecture };
  const manager = yield* PreviewManager.PreviewManager;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const backendRegistry = yield* BrowserBackendRegistry.BrowserBackendRegistry;
  const webExtensionOption = yield* Effect.serviceOption(WebExtensionBackend.WebExtensionBackend);
  const webExtension = Option.isSome(webExtensionOption)
    ? webExtensionOption.value
    : WebExtensionBackend.empty;
  const externalChromiumOption = yield* Effect.serviceOption(
    ExternalChromiumBackend.ExternalChromiumBackend,
  );
  const externalChromium = Option.isSome(externalChromiumOption)
    ? externalChromiumOption.value
    : ExternalChromiumBackend.empty;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const desktopChannel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const agentActivity = yield* PreviewAgentActivity.PreviewAgentActivity;
  const agentTurns = yield* agentActivity.changes;
  const agentTabRetirements = yield* FiberMap.make<ThreadId>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const runSyncExit = Effect.runSyncExitWith(yield* Effect.context<never>());
  const launchServices = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  // sudo resets the environment, so the command has to name this server's home.
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND, [
    "--base-dir",
    config.baseDir,
  ]);
  const agentScope = yield* AgentScope;
  const launchersDir = NodePath.join(config.stateDir, "server-browser", "launchers");

  const tabs = new Map<string, ServerTab>();
  const pendingTabs = new Map<
    string,
    { readonly agentId: string | null; promise?: Promise<ServerTab> }
  >();

  const closedPendingTabs = new Set<string>();
  const adoptedPages = new Map<
    string,
    { readonly page: Page; readonly openerTabId?: string; readonly desktopMissed?: boolean }
  >();
  const closedSessions = new Set<string>();
  const humanTakenTabs = new Set<string>();
  const privateSessions = new Map<string, { sessionId: string; context: BrowserContext }>();
  let hostConnectionId: string | null = null;
  let viewerResizeOrder = 0;

  const contextsProvider = yield* ServerBrowserContextsProvider;
  const contexts = contextsProvider.create({
    profilesDir: NodePath.join(config.stateDir, "server-browser", "profiles"),
    idleBrowserMs: 5 * 60_000,
    idleContextMs: 5 * 60_000,
    executable: () => runPromise(previewBrowser.executable),
    chrome: { version: PreviewBrowser.VERSION, platform: host.platform },
    // An agent scope keeps Chrome out of the server's memory protection and OOM score.
    launcher: async (executable) => {
      const launch = await runPromise(
        agentScope.wrap({ command: executable, args: [], name: "preview-browser" }),
      );
      if (launch.command === executable) return undefined;
      await NodeFSP.mkdir(launchersDir, { recursive: true });
      const launcher = NodePath.join(launchersDir, NodeCrypto.randomUUID());
      await NodeFSP.writeFile(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      return { path: launcher, release: () => NodeFSP.rm(launcher, { force: true }) };
    },
    // Playwright's launch error drops Chrome's own output; its sandbox note survives.
    diagnose: (executable, cause) =>
      Effect.runPromiseWith(launchServices)(
        PreviewBrowserHost.diagnoseLaunchFailure({
          executable,
          setupCommand,
          output: /sandboxing failed/i.test(String(cause))
            ? PreviewBrowserHost.NO_SANDBOX_SIGNATURE
            : "",
        }),
      ),
    onContextClose: (context) => {
      for (const tab of tabs.values()) {
        if (tab.page.context() === context) dropTab(tab, true);
      }
    },
  });

  // Playwright cannot reload a crashed page, so a fresh page takes over its tab.
  const reopenCrashedTab = async (tab: ServerTab) => {
    if (tab.desktop) return dropTab(tab, true);
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    const url = tab.page.url();
    const crash = {
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      code: -2,
      description: "Page crashed",
    };
    tab.crash = crash;
    const reopening = (async () => {
      // The session must name the crash before a new page reads it, or it would load the URL again.
      await runPromise(
        manager
          .reportStatus({
            threadId: tab.threadId,
            tabId: tab.tabId,
            serverControlled: true,
            navStatus: { _tag: "LoadFailed", title: "", ...crash },
            canGoBack: false,
            canGoForward: false,
          })
          .pipe(Effect.ignore),
      );
      dropTab(tab, false, true);
      // A context that is still closing would take the new page down with it.
      if (tab.isolatedContext) await tab.page.context().close().catch(constVoid);
      const { sessions } = await runPromise(manager.list({ threadId: tab.threadId }));
      const snapshot = sessions.find(
        (session) => session.tabId === tab.tabId && session.runtime === "server",
      );
      if (!snapshot) {
        throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
      }
      if (isPrivateBrowserThread(tab.threadId)) {
        return createTab({
          ...snapshot,
          navStatus: {
            _tag: "Loading",
            title: "",
            url: url === "about:blank" ? (tab.privateInitialUrl ?? url) : url,
          },
        });
      }
      return createTab(snapshot, url);
    })().finally(() => {
      pendingTabs.delete(key);
      closedPendingTabs.delete(key);
    });
    // Reserved before the dead page leaves, so a lookup in between waits for its replacement.
    pendingTabs.set(key, { agentId: tab.control.agentId, promise: reopening });
    await reopening.catch(constVoid);
  };

  const dialogStatus = (tab: ServerTab) =>
    tab.dialog
      ? {
          type: tab.dialog.type,
          message: cutText(tab.dialog.message, 4_000),
          defaultValue: cutText(tab.dialog.defaultValue, 4_000),
          ...(tab.dialog.authChallengeId ? { authChallengeId: tab.dialog.authChallengeId } : {}),
        }
      : null;

  const viewerDialogStatus = (tab: ServerTab) =>
    tab.dialog
      ? {
          dialogId: tab.dialog.dialogId,
          ...dialogStatus(tab)!,
        }
      : null;

  const updateFileChooserInterception = (tab: ServerTab) => {
    // Only agents and streamed controllers can answer intercepted uploads; native desktop views use the OS picker.
    const intercept = !tab.desktop || tab.agentOperating || tab.control.controller !== null;
    if (intercept === tab.fileChooserIntercepted) return;
    tab.fileChooserIntercepted = intercept;
    if (intercept) tab.page.on("filechooser", tab.onFileChooser);
    else tab.page.off("filechooser", tab.onFileChooser);
  };

  const broadcastControl = (tab: ServerTab) => {
    updateFileChooserInterception(tab);
    for (const viewer of tab.viewers)
      viewer.push({
        _tag: "control",
        canOperate: viewer.canOperate,
        controller:
          tab.control.controller === viewer.id
            ? "you"
            : tab.control.controller !== null
              ? "another-viewer"
              : tab.control.agentId !== null
                ? "agent"
                : "unclaimed",
        generation: tab.control.generation,
        dialog: viewerDialogStatus(tab),
      });
  };

  const resolveDialog = async (tab: ServerTab, input: DialogResponse) => {
    const dialog = tab.dialog;
    if (!dialog) throw new Error("No dialog is pending.");
    if (dialog.authChallengeId !== input.authChallengeId) {
      throw new Error("The browser dialog has changed. Read its current status before responding.");
    }
    // A wrong password is challenged again at once, and an abandoned request cannot be answered.
    if (dialog.type === "auth") tab.dialog = null;
    try {
      if (input.accept) await dialog.accept(input);
      else await dialog.dismiss();
      if (tab.dialog === dialog) tab.dialog = null;
    } finally {
      if (tab.dialog !== dialog) {
        ServerBrowserPage.invalidateRefs(tab.page);
        broadcastControl(tab);
      }
    }
  };

  /** Credentials go straight to Chromium; they are never stored or reported in status. */
  const requestAuth = (
    tab: ServerTab,
    requestId: string,
    challenge: { readonly source?: string; readonly origin: string; readonly realm: string },
  ) => {
    const respond = (
      authChallengeResponse:
        | { response: "CancelAuth" }
        | { response: "ProvideCredentials"; username: string; password: string },
    ) =>
      tab.cdp.send("Fetch.continueWithAuth", { requestId, authChallengeResponse }).then(constVoid);
    // Only one dialog can be answered at a time.
    if (tab.closing || tab.dialog) {
      void respond({ response: "CancelAuth" }).catch(constVoid);
      return;
    }
    tab.dialog = {
      dialogId: NodeCrypto.randomUUID(),
      type: "auth",
      authChallengeId: NodeCrypto.randomUUID(),
      message: `${challenge.source === "Proxy" ? "The proxy " : ""}${challenge.origin} asks you to sign in.${challenge.realm ? ` It says: ${challenge.realm}` : ""}`,
      defaultValue: "",
      accept: (input) =>
        respond({
          response: "ProvideCredentials",
          username: input.username ?? "",
          password: input.password ?? "",
        }),
      dismiss: () => respond({ response: "CancelAuth" }),
    };
    broadcastControl(tab);
    for (const release of tab.authWaiters) release();
  };

  /** A sign-in prompt holds its navigation, so waiting for one ends when the prompt shows. */
  const settleOnAuth = (tab: ServerTab, start: () => Promise<unknown>): Promise<void> => {
    let release = constVoid;
    const challenged = new Promise<void>((resolve) => {
      release = resolve;
      tab.authWaiters.add(resolve);
    });
    return Promise.race([
      start()
        .then(constVoid)
        .finally(() => tab.authWaiters.delete(release)),
      challenged,
    ]);
  };

  const report = (tab: ServerTab, navStatus: PreviewNavStatus) => {
    if (tab.closing || tab.crash) return;
    const generation = tab.navigationGeneration;
    const loadError = tab.loadError;
    void tab.cdp
      .send("Page.getNavigationHistory")
      .catch(() => null)
      .then((history) => {
        // A status the dead or closing page still had in flight must not be reported.
        if (tab.closing || tab.crash) return;
        if (
          navStatus._tag === "Success" &&
          (tab.navigationGeneration !== generation || tab.loadError !== loadError)
        )
          return;
        const index = history?.currentIndex ?? 0;
        const count = history?.entries.length ?? 0;
        const input = {
          threadId: tab.threadId,
          tabId: tab.tabId,
          serverControlled: true,
          navStatus,
          canGoBack: index > 0,
          canGoForward: index < count - 1,
        };
        if (NodeUtil.isDeepStrictEqual(tab.lastReport, input)) return;
        tab.lastReport = input;
        runFork(manager.reportStatus(input).pipe(Effect.ignore));
      });
  };

  const reportLoaded = async (tab: ServerTab) => {
    if (tab.closing || tab.crash) return;
    const url = tab.page.url();
    // Chromium's error page loads after `requestfailed` and must not clear LoadFailed.
    if (url === "about:blank" || url.startsWith("chrome-error://")) return;
    // A navigation that starts and fails during the title read leaves the URL unchanged.
    const generation = tab.navigationGeneration;
    const loadError = tab.loadError;
    const title = truncatePreviewTitle(await tab.page.title().catch(() => ""));
    if (
      tab.closing ||
      tab.crash ||
      tab.navigationGeneration !== generation ||
      tab.loadError !== loadError ||
      tab.loading ||
      tab.page.url() !== url
    )
      return;
    report(tab, {
      _tag: "Success",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title,
    });
    void watchTitle(tab, title);
  };

  // A title change fires no page event, so one watch per document reports the next one. It
  // answers through a binding: a desktop guest stays painted while any command is unanswered.
  const watchTitle = async (tab: ServerTab, title: string) => {
    if (tab.closing || tab.crash) return;
    // Chromium keeps one world per name and document, so a new document gets a new context.
    const world = await tab.cdp
      .send("Page.getFrameTree")
      .then(({ frameTree }) =>
        tab.cdp.send("Page.createIsolatedWorld", {
          frameId: frameTree.frame.id,
          worldName: TITLE_WORLD,
        }),
      )
      // Without Runtime.enable, a binding reaches only the worlds that exist when it is added.
      .then((world) =>
        tab.cdp
          .send("Runtime.addBinding", { name: TITLE_BINDING, executionContextName: TITLE_WORLD })
          .then(() => world),
      )
      .catch(() => null);
    if (!world || tab.closing || tab.crash) return;
    const watch = { contextId: world.executionContextId, title };
    if (tab.titleWatch?.contextId === watch.contextId && tab.titleWatch.title === title) return;
    tab.titleWatch = watch;
    const watching = await tab.cdp
      .send("Runtime.evaluate", { contextId: watch.contextId, expression: titleChange(title) })
      .then(
        ({ exceptionDetails }) => exceptionDetails === undefined,
        () => false,
      );
    if (!watching && tab.titleWatch === watch) tab.titleWatch = null;
  };

  const titleChanged = async (tab: ServerTab, contextId: number) => {
    if (tab.titleWatch?.contextId !== contextId) return;
    tab.titleWatch = null;
    // A dropped tab's page can still change its title while it unloads.
    if (!tab.closing && !tab.loadError) await reportLoaded(tab);
  };

  const reportLiveTabs = () => {
    const connectionId = hostConnectionId;
    if (connectionId === null) return;
    runFork(
      environment.getEnvironmentId.pipe(
        Effect.flatMap((environmentId) =>
          broker.focusHost({
            clientId: SERVER_HOST_CLIENT_ID,
            environmentId,
            connectionId,
            focused: true,
            liveTabs: [...tabs.values()].map((tab) => ({
              threadId: tab.threadId,
              tabId: tab.tabId,
              visible: tab.viewers.size > 0,
            })),
          }),
        ),
      ),
    );
  };

  // Desktop pages have no Playwright viewport; an isolated world keeps page script
  // from overriding the CSS size. A failed read answers null and keeps the last usable size.
  const readDesktopViewport = async (tab: ServerTab) => {
    const changes = tab.desktopViewportChanges;
    const readSize = async () => {
      const { frameTree } = await tab.cdp.send("Page.getFrameTree");
      const { executionContextId } = await tab.cdp.send("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: "t3-preview-viewport",
      });
      const { result } = await tab.cdp.send("Runtime.evaluate", {
        expression: "({ width: innerWidth, height: innerHeight })",
        contextId: executionContextId,
        returnByValue: true,
      });
      return asRecord(result.value);
    };
    const size = await runPromise(
      // A navigation can destroy the isolated world mid-read.
      Effect.promise(() => readSize().catch(() => null)).pipe(
        Effect.timeoutOption(DESKTOP_VIEWPORT_READ_TIMEOUT),
        Effect.map(Option.getOrNull),
      ),
    );
    const width = size?.width;
    const height = size?.height;
    if (typeof width === "number" && width > 0 && typeof height === "number" && height > 0) {
      tab.desktopViewportMeasuredChanges = changes;
      return (tab.desktopViewport = { width, height });
    }
    tab.desktopViewportStale = true;
    return null;
  };

  // Reads run one at a time, and callers that arrive during a read share the next one.
  const measureDesktopViewport = (tab: ServerTab) =>
    (tab.desktopViewportNext ??= tab.desktopViewportRead.then(() => {
      tab.desktopViewportNext = null;
      tab.desktopViewportStale = false;
      return (tab.desktopViewportRead = readDesktopViewport(tab));
    }));

  const layoutSize = async (tab: ServerTab) => {
    // A dialog blocks page script; its close measures again.
    if (tab.desktop) {
      return tab.dialog
        ? tab.desktopViewport
        : ((await measureDesktopViewport(tab)) ?? tab.desktopViewport);
    }
    const size = tab.page.viewportSize();
    if (!size) return size;
    return {
      width: Math.max(1, Math.round(size.width / tab.zoomFactor)),
      height: Math.max(1, Math.round(size.height / tab.zoomFactor)),
    };
  };

  // Page resizes and loads mark the size stale; only then does status read the page. One
  // during the read it waits for can leave that answer old, so it reads once more.
  const desktopStatusViewport = async (tab: ServerTab) => {
    const changes = tab.desktopViewportChanges;
    await (tab.desktopViewportStale || tab.dialog ? layoutSize(tab) : tab.desktopViewportRead);
    if (tab.desktopViewportChanges !== changes) await layoutSize(tab);
    return tab.desktopViewport;
  };

  const applyZoom = async (tab: ServerTab) => {
    if (tab.desktop) return;
    const size = tab.page.viewportSize();
    if (!size) return;
    if (tab.zoomFactor === 1) {
      await tab.page.setViewportSize(size);
      return;
    }
    const layout = (await layoutSize(tab))!;
    await tab.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: layout.width,
      height: layout.height,
      deviceScaleFactor: RENDER_SCALE * tab.zoomFactor,
      mobile: false,
    });
  };

  const broadcastViewport = async (tab: ServerTab) => {
    const size = await layoutSize(tab);
    if (!size || tab.closing) return;
    for (const viewer of tab.viewers) viewer.push({ _tag: "viewport", ...size });
  };

  const offerViewerSize = (
    tab: ServerTab,
    size: { readonly width: number; readonly height: number } | null,
  ) => {
    runFork(
      desktopChannel.viewerSize(
        { threadId: tab.threadId, tabId: tab.tabId },
        size && { width: size.width, height: size.height },
      ),
    );
  };

  const applySetting = async (tab: ServerTab, setting: PreviewViewportSetting) => {
    tab.setting = setting;

    const latest = [...tab.viewers]
      .map((viewer) => viewer.requestedSize)
      .filter((requested) => requested !== null)
      .sort((left, right) => right.order - left.order)[0];
    if (tab.desktop) {
      tab.desktopSetting = setting;
      offerViewerSize(tab, setting._tag === "fill" ? (latest ?? null) : null);
      return;
    }
    const size = fixedViewportSize(setting) ?? latest ?? UNATTACHED_FILL_VIEWPORT;
    await tab.page.setViewportSize({ width: size.width, height: size.height });
    await applyZoom(tab);
    await broadcastViewport(tab);
  };

  const applyRendering = async (tab: ServerTab, snapshot: PreviewSessionSnapshot) => {
    const colorScheme = snapshot.colorScheme ?? "system";
    if (colorScheme !== tab.colorScheme) {
      tab.colorScheme = colorScheme;
      await tab.page.emulateMedia({ colorScheme: colorScheme === "system" ? null : colorScheme });
    }
    const zoomFactor = snapshot.zoomFactor ?? 1;
    if (zoomFactor !== tab.zoomFactor && !tab.desktop) {
      tab.zoomFactor = zoomFactor;
      await applyZoom(tab);
      await broadcastViewport(tab);
    }
  };

  const sessionOpen = (tab: ServerTab) => !closedSessions.has(tabKey(tab.threadId, tab.tabId));

  // Closing the session makes the desktop destroy its webview, which drops an unload still in
  // progress, and `runBeforeUnload` resolves before it runs. So wait for the page's `pagehide`.
  // A CDP binding, not `exposeFunction`: Playwright creates that one's disposable under the page,
  // and when the desktop destroys the webview first, the orphaned create throws uncaught.
  const unloadDesktopPage = async ({ page, cdp }: ServerTab) => {
    const unloaded = Promise.withResolvers<void>();
    const timeout = setTimeout(unloaded.resolve, PAGE_CLOSE_GRACE_MS);
    const binding = `__t3PreviewUnloaded${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    const onBinding = ({ name }: { name: string }) => {
      if (name === binding) unloaded.resolve();
    };
    cdp.on("Runtime.bindingCalled", onBinding);
    void (async () => {
      await cdp.send("Runtime.addBinding", { name: binding });
      const { exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression: `addEventListener("pagehide", () => ${binding}(""))`,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      await page.close({ runBeforeUnload: true });
    })().catch(unloaded.resolve);
    await unloaded.promise;
    clearTimeout(timeout);
    cdp.off("Runtime.bindingCalled", onBinding);
  };

  const unloadingTabs = new WeakMap<ServerTab, Promise<void>>();
  yield* manager.registerBeforeClose((snapshots) =>
    Effect.suspend(() =>
      Effect.forEach(
        snapshots.map((snapshot) => {
          const key = tabKey(snapshot.threadId, snapshot.tabId);
          const tab = tabs.get(key);
          if (!tab) {
            const opening = pendingTabs.get(key);
            if (!opening) return;
            closedPendingTabs.add(key);
            if (!opening.promise) return;
            const settled = Promise.withResolvers<void>();
            const timeout = setTimeout(settled.resolve, PAGE_CLOSE_GRACE_MS);
            void opening.promise.finally(settled.resolve).catch(constVoid);
            return settled.promise.finally(() => clearTimeout(timeout));
          }
          void tab.control.close().catch(constVoid);
          if (!tab.desktop || tab.dialog !== null) return;
          const pending = unloadingTabs.get(tab);
          if (pending) return pending;
          tab.closing = true;
          const unloading = unloadDesktopPage(tab);
          unloadingTabs.set(tab, unloading);
          return unloading;
        }),
        (closing) => (closing === undefined ? Effect.void : Effect.promise(() => closing)),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  );

  const dropTab = (tab: ServerTab, closeSession: boolean, reopening = false) => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    tabs.delete(key);
    tab.closing = true;
    tab.viewerAttached?.resolve();
    clearAbortedNavigation(tab);
    // A desktop page outlives the connection unless its session closed with it.
    const end =
      !tab.externalCdp && (tab.desktop || reopening) && !closeSession && sessionOpen(tab)
        ? "reconnect"
        : "gone";
    for (const viewer of tab.viewers) viewer.push({ _tag: end });
    void tab.control.close().catch(constVoid);
    if (tab.externalCdp) void tab.externalCdp.close().catch(constVoid);
    else if (tab.desktop) void tab.desktop.close().catch(constVoid);
    else {
      const page = tab.page;
      // `runBeforeUnload` returns before the page closes, so closing an isolated context
      // must wait for it. A pending dialog would block `beforeunload` from running at all.
      const closed = page.isClosed()
        ? Promise.resolve()
        : new Promise<void>((resolve) => page.once("close", () => resolve()));
      // A renderer that never finishes unloading would outlive its tab, so force it closed.
      const forceClose = setTimeout(() => void page.close().catch(constVoid), PAGE_CLOSE_GRACE_MS);
      void closed.then(() => clearTimeout(forceClose));
      void page
        // A crashed page never answers `beforeunload`, so that close would not finish.
        .close({ runBeforeUnload: tab.dialog === null && tab.crash === undefined })
        .catch(() => page.close())
        .catch(constVoid);
      if (tab.isolatedContext) void closed.then(() => page.context().close()).catch(constVoid);
    }
    void tab.recording?.encoder.close().catch(constVoid);
    void NodeFSP.rm(downloadDir(tab), { recursive: true, force: true }).catch(constVoid);
    reportLiveTabs();
    if (closeSession) {
      runFork(manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore));
    }
  };

  const desktopRenders = (snapshot: PreviewSessionSnapshot) =>
    desktopChannel.available && !snapshot.headless
      ? runPromise(
          Effect.gen(function* () {
            const key = { threadId: snapshot.threadId, tabId: snapshot.tabId };
            // A reloaded desktop mounts a thread's tabs again only once an event for it arrives,
            // and a renderer still reloading misses events, so repeat it until the wait ends.
            if (!(yield* desktopChannel.isAttached(key))) {
              yield* manager
                .announce({ threadId: ThreadId.make(key.threadId), tabId: key.tabId })
                .pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);
            }
            return yield* desktopChannel.awaitAttached(key, DESKTOP_ATTACH_TIMEOUT);
          }).pipe(Effect.scoped),
        )
      : Promise.resolve(false);

  const connectDesktop = async (snapshot: PreviewSessionSnapshot) => {
    const scope = await runPromise(Scope.make());
    try {
      const endpoint = await runPromise(
        desktopChannel
          .endpoint({ threadId: snapshot.threadId, tabId: snapshot.tabId })
          .pipe(Scope.provide(scope)),
      );
      const connected = await contexts.connectDesktopPage(endpoint);
      return {
        page: connected.page,
        close: async () => {
          await connected.browser.close().catch(constVoid);
          await runPromise(Scope.close(scope, Exit.void));
        },
      };
    } catch (cause) {
      await runPromise(Scope.close(scope, Exit.void));
      throw cause;
    }
  };

  const createTab = async (
    snapshot: PreviewSessionSnapshot,
    crashedUrl?: string,
  ): Promise<ServerTab> => {
    const opened: Array<() => Promise<void>> = [];
    try {
      return await setUpTab(snapshot, opened, crashedUrl);
    } catch (cause) {
      // An unpublished tab is in no list, so nothing else would ever close it.
      for (const close of opened.reverse()) await close().catch(constVoid);
      throw cause;
    }
  };

  const setUpTab = async (
    snapshot: PreviewSessionSnapshot,
    opened: Array<() => Promise<void>>,
    crashedUrl: string | undefined,
  ): Promise<ServerTab> => {
    const adopted = adoptedPages.get(tabKey(snapshot.threadId, snapshot.tabId));
    adoptedPages.delete(tabKey(snapshot.threadId, snapshot.tabId));
    const privateSession = privateSessions.get(snapshot.threadId);
    if (isPrivateBrowserThread(snapshot.threadId) && !privateSession) {
      throw new ServerBrowserTabNotFoundError(snapshot);
    }
    // An external Chromium tab is a fresh background tab the agent created in the user's browser.
    const externalBackendId =
      snapshot.backendKind === "external-cdp" ? snapshot.backendId : undefined;
    const externalTarget =
      externalBackendId !== undefined
        ? await runPromise(externalChromium.openBackgroundPage(externalBackendId))
        : null;
    if (externalTarget !== null) opened.push(externalTarget.close);
    const desktop =
      externalTarget === null &&
      !privateSession &&
      adopted === undefined &&
      (await desktopRenders(snapshot))
        ? await connectDesktop(snapshot)
        : null;
    if (desktop) opened.push(desktop.close);
    // Attaching over CDP emulates a light scheme; a tab on System follows the desktop's.
    if (desktop) await desktop.page.emulateMedia({ colorScheme: null });
    // Otherwise a desktop that attaches late, or has no channel to draw it, shows its own page.
    if (!desktop) {
      await runPromise(
        manager
          .markHeadless({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
          .pipe(Effect.ignore),
      );
    }
    const isolatedContext =
      externalTarget === null &&
      !privateSession &&
      adopted === undefined &&
      desktop === null &&
      ((snapshot.automationOwner !== undefined && snapshot.profileId === undefined) ||
        snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID);
    const createPage = async (context: BrowserContext) => {
      if (isolatedContext) opened.push(() => context.close());
      if (adopted?.page.isClosed()) throw new Error("The popup closed before it opened.");
      if (!desktop) await prepareContext(context);
      const page = adopted?.page ?? desktop?.page ?? (await context.newPage());
      if (!desktop) opened.push(() => page.close());
      return page;
    };
    const existingContext =
      privateSession?.context ?? adopted?.page.context() ?? desktop?.page.context();
    const page = externalTarget
      ? externalTarget.page
      : existingContext
        ? await createPage(existingContext)
        : await contexts.withContext(
            snapshot.profileId ?? "default",
            isolatedContext ? tabKey(snapshot.threadId, snapshot.tabId) : undefined,
            createPage,
          );
    const cdp = externalTarget ? externalTarget.cdp : await page.context().newCDPSession(page);
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    const controlListeners = new Set<() => void>();
    const scriptAborts = new Set<AbortController>();
    // Set once the tab exists; a control change before then cannot happen.
    let controlTab: ServerTab | null = null;
    const control = new SessionControl(snapshot.automationOwner ?? null, () => {
      ServerBrowserPage.invalidateRefs(page);
      // Handoff waiters settle before scripts are killed so a takeover reports "resumed".
      for (const listener of controlListeners) listener();
      // A human taking and releasing a handed-off step is the point of the handoff: the waiting
      // script resumes rather than being killed as it would on an unrequested takeover.
      if (controlTab === null || controlTab.closing || controlTab.handoff === null)
        for (const controller of scriptAborts) controller.abort();
    });
    let pendingFileChooserOffer = Promise.resolve();
    const tab: ServerTab = {
      threadId: ThreadId.make(snapshot.threadId),
      tabId: snapshot.tabId,
      page,
      cdp,
      frameSessions: new Map(),
      copyReads: Promise.resolve(),
      copyKeyedUntil: 0,
      createdAt: Date.now(),
      usedAt: Date.now(),
      viewers: new Set(),
      viewerAttached: null,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      control,
      controlListeners,
      scriptAborts,
      handoff: null,
      agentOperating: false,
      fileChooserIntercepted: false,
      onFileChooser: (chooser) => {
        pendingFileChooserOffer = pendingFileChooserOffer
          .then(() => offerFileChooser(tab, chooser))
          .catch(constVoid);
      },
      isolatedContext,
      desktop: desktop === null ? null : { close: desktop.close },
      externalCdp:
        externalTarget === null || externalBackendId === undefined
          ? null
          : { backendId: externalBackendId, close: externalTarget.close },
      desktopMissed: adopted?.desktopMissed ?? (desktopChannel.available && desktop === null),
      profileId: snapshot.profileId,
      openerTabId: adopted?.openerTabId,
      downloads: [],
      fileChooser: null,
      dialog: null,
      authWaiters: new Set(),
      setting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      desktopSetting: snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
      colorScheme: "system",
      zoomFactor: 1,
      desktopViewport: null,
      desktopViewportRead: Promise.resolve(null),
      desktopViewportNext: null,
      desktopViewportStale: true,
      desktopViewportChanges: 0,
      desktopViewportMeasuredChanges: -1,
      desktopResize: Promise.withResolvers<void>(),
      desktopResizeUndrawn: false,
      loading: false,
      loadError: undefined,
      // The page a crash left behind is blank; the session still names what crashed.
      crash:
        !desktop && !adopted && snapshot.navStatus._tag === "LoadFailed"
          ? {
              url: snapshot.navStatus.url,
              code: snapshot.navStatus.code,
              description: snapshot.navStatus.description,
            }
          : undefined,
      crashedUrl,
      privateInitialUrl:
        privateSession && snapshot.navStatus._tag === "Loading"
          ? snapshot.navStatus.url
          : undefined,
      closing: false,
      recording: null,
      recordingStart: null,
      initialNavigation: null,
      pendingInitialRequestUrl: null,
      navigationGeneration: 0,
      stoppedGeneration: null,
      titleWatch: null,
      lastReport: null,
      abortedNavigation: null,
      captureLock: Promise.resolve(),
      capturing: 0,
    };
    controlTab = tab;
    if (!desktop && externalTarget === null)
      cdp.on("Fetch.authRequired", (event) =>
        requestAuth(tab, event.requestId, event.authChallenge),
      );
    // Desktop tabs keep the desktop shell's own handling of HTTP auth; an external tab is the
    // user's own browser, so its sign-in and PDF handling stay untouched.
    if (externalTarget === null) {
      const noiseDocument = await runPromise(
        manager.noiseDocumentFor(snapshot.threadId, snapshot.tabId),
      );
      if (noiseDocument) await installNoisePreviewDocument(page, noiseDocument);
      else await installPdfDocumentNavigation(cdp, { handleAuthRequests: !desktop });
      // The desktop's page is already a normal browser. A popup's first request
      // precedes this override, so its Sec-CH-UA brands still name HeadlessChrome.
      if (!desktop) await contextsProvider.presentAsChrome(cdp, host);
      if (!desktop) await recordCopies(cdp);
    }
    cdp.on("Runtime.bindingCalled", ({ name, executionContextId }) => {
      if (name === TITLE_BINDING) return titleChanged(tab, executionContextId);
    });
    if (!desktop) {
      await page.setViewportSize(fixedViewportSize(tab.setting) ?? UNATTACHED_FILL_VIEWPORT);
    }
    await applyRendering(tab, snapshot);
    if (desktop) {
      // The desktop resizes and zooms its webview itself; viewers map input with the new size.
      const remeasure = () => {
        tab.desktopViewportStale = true;
        tab.desktopViewportChanges += 1;
        if (tab.viewers.size > 0) return broadcastViewport(tab).catch(constVoid);
        // Recording frames scale the cursor by this width, so keep it current mid-recording.
        if (tab.recording) return layoutSize(tab).catch(constVoid);
      };
      cdp.on("Page.frameResized", () => {
        const drawn = tab.desktopResize;
        tab.desktopResize = Promise.withResolvers();
        drawn.resolve();
        return remeasure();
      });
      // A read a navigation broke has a fresh page to measure.
      cdp.on("Page.loadEventFired", remeasure);
      // Closing a dialog resizes nothing, and the host can close it without us.
      cdp.on("Page.javascriptDialogClosed", () => {
        const shown = tab.dialog !== null;
        tab.dialog = null;
        // A viewer keeps showing the dialog until it hears the dialog is gone.
        if (shown) broadcastControl(tab);
        return remeasure();
      });
      await cdp.send("Page.enable");
    }
    // Playwright's `request.frame()` throws for a request issued before its frame exists, and a
    // throw from a page listener is uncaught, so such a request is not a main-frame navigation.
    const isMainFrameNavigation = (request: {
      isNavigationRequest(): boolean;
      frame(): unknown;
    }) => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false;
      }
    };
    // Chromium aborts an app link's request and keeps the page, so it is no navigation.
    const isMainNavigation = (request: {
      isNavigationRequest(): boolean;
      url(): string;
      frame(): unknown;
    }) => appLinkUrl(request.url()) === null && isMainFrameNavigation(request);
    const navigationGenerations = new WeakMap<object, number>();
    page.on("request", (request) => {
      if (appLinkUrl(request.url()) !== null && isMainFrameNavigation(request)) {
        // A redirect into an app link ends the navigation that led there.
        const redirectedFrom = request.redirectedFrom();
        const generation = redirectedFrom && navigationGenerations.get(redirectedFrom);
        if (generation) settleAbortedNavigation(tab, generation, request.url(), undefined);
        return;
      }
      if (!isMainNavigation(request)) return;
      // Playwright can deliver the first request after Stop has already settled its navigation.
      const stoppedInitialRequest =
        request.url() === tab.pendingInitialRequestUrl &&
        tab.stoppedGeneration === tab.navigationGeneration;
      tab.pendingInitialRequestUrl = null;
      navigationGenerations.set(request, ++tab.navigationGeneration);
      clearAbortedNavigation(tab);
      // A new navigation abandons a pending sign-in; release its paused request.
      if (tab.dialog?.type === "auth") {
        void tab.dialog.dismiss().catch(constVoid);
        tab.dialog = null;
        broadcastControl(tab);
      }
      tab.loading = true;
      tab.loadError = undefined;
      tab.crash = undefined;
      tab.crashedUrl = undefined;
      if (stoppedInitialRequest) {
        tab.stoppedGeneration = tab.navigationGeneration;
        settleStoppedNavigation(tab, tab.navigationGeneration);
        return;
      }
      report(tab, {
        _tag: "Loading",
        url: ServerBrowserPage.withoutDataPayload(request.url()).slice(0, 2048),
        title: "",
      });
    });
    page.on("load", () => {
      tab.pendingInitialRequestUrl = null;
      tab.loading = false;
      void reportLoaded(tab);
    });
    // frameNavigated is cross-document only; a select's handle dies with its document.
    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (!frame.parentId) for (const viewer of tab.viewers) withdrawSelectMenu(viewer);
    });
    page.on("framenavigated", (frame) => {
      const open = tab.fileChooser;
      if (open) {
        void isFileChooserCurrent(open.chooser).then((current) => {
          if (!current && tab.fileChooser?.chooser === open.chooser) closeFileChooser(tab);
        });
      }
      // Same-document navigations (SPA routes) fire no load event.
      if (frame === page.mainFrame() && !tab.loading) void reportLoaded(tab);
      if (!desktop) void recordFrameCopies(tab, frame);
    });
    // An adopted popup's frames may have loaded before the tab listened.
    if (adopted) for (const frame of page.frames()) void recordFrameCopies(tab, frame);
    page.on("requestfailed", (request) => {
      const errorText = request.failure()?.errorText ?? "";
      pushBounded(tab.networkEntries, {
        url: ServerBrowserPage.withoutDataPayload(request.url()),
        method: request.method(),
        status: null,
        failed: true,
        errorText,
        timestamp: new Date().toISOString(),
      });
      if (!isMainNavigation(request)) return;
      // Newer navigations own status; untracked initial popup requests yield to any tracked navigation.
      const generation = navigationGenerations.get(request) ?? 0;
      if (generation !== tab.navigationGeneration) return;
      // An aborted navigation is usually a download; its `download` event settles the status.
      if (errorText.includes("ERR_ABORTED")) {
        if (tab.stoppedGeneration === generation) {
          settleStoppedNavigation(tab, generation);
          return;
        }
        const url = request.url();
        const navigationGeneration = tab.navigationGeneration;
        clearAbortedNavigation(tab);
        tab.abortedNavigation = {
          url,
          generation: navigationGeneration,
          timer: setTimeout(() => {
            if (tab.abortedNavigation?.generation !== navigationGeneration) return;
            tab.abortedNavigation = null;
            if (!tab.closing) settleAbortedNavigation(tab, navigationGeneration, url, undefined);
          }, ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS),
        };
        return;
      }
      tab.loading = false;
      const { code, description } = ServerBrowserPage.parseNetError(errorText);
      const url = ServerBrowserPage.withoutDataPayload(request.url()).slice(0, 2048);
      tab.loadError = { url, code, description };
      report(tab, { _tag: "LoadFailed", url, title: "", code, description });
    });
    page.on("response", (response) => {
      pushBounded(tab.networkEntries, {
        url: ServerBrowserPage.withoutDataPayload(response.url()),
        method: response.request().method(),
        status: response.status(),
        failed: false,
        timestamp: new Date().toISOString(),
      });
    });
    page.on("console", (message) => {
      pushBounded(tab.consoleEntries, {
        level: message.type(),
        text: ServerBrowserPage.consoleText(message).slice(0, 2_000),
        timestamp: new Date().toISOString(),
      });
    });
    page.on("dialog", (dialog) => {
      // Closing is already decided, so an unsaved-changes guard must not keep the page open.
      if (tab.closing && dialog.type() === "beforeunload") {
        void dialog.accept().catch(constVoid);
        return;
      }
      if (tab.dialog?.type === "auth") void tab.dialog.dismiss().catch(constVoid);
      tab.dialog = {
        dialogId: NodeCrypto.randomUUID(),
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
        accept: (input) => dialog.accept(input.promptText),
        dismiss: () => dialog.dismiss(),
      };
      broadcastControl(tab);
    });
    page.on("download", (download) => void saveDownload(tab, download));
    updateFileChooserInterception(tab);
    // Popups become tabs and keep `window.opener`, so sign-in popups can report back.
    page.on("popup", (popup) => void adoptPopup(tab, popup));
    const key = tabKey(tab.threadId, tab.tabId);
    if (closedPendingTabs.delete(key)) {
      if (desktop) {
        tab.closing = true;
        await unloadDesktopPage(tab).catch(constVoid);
      }
      await control.close().catch(constVoid);
      throw new ServerBrowserTabNotFoundError({ threadId: tab.threadId, tabId: tab.tabId });
    }
    page.on("close", () => dropTab(tab, true));
    page.on("crash", () => reopenCrashedTab(tab));
    tabs.set(key, tab);
    reportLiveTabs();
    // Desktop pages and popups navigate on their own and can finish loading before these listeners attach.
    if (desktop || adopted)
      void page.waitForLoadState("load").then(() => reportLoaded(tab), constVoid);
    // Existing desktop and popup PDFs can start loading before interception attaches.
    if (
      snapshot.navStatus._tag === "Loading" &&
      ((!desktop && adopted?.openerTabId === undefined) || isPdfAssetUrl(snapshot.navStatus.url))
    ) {
      tab.loading = true;
      const initialUrl = URL.parse(snapshot.navStatus.url);
      if (initialUrl) initialUrl.hash = "";
      tab.pendingInitialRequestUrl = initialUrl?.href ?? null;
      const options = { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS } as const;
      const url = snapshot.navStatus.url;
      tab.initialNavigation = settleOnAuth(tab, () =>
        ((desktop || adopted) && page.url() === url
          ? page.reload(options)
          : page.goto(url, options)
        ).catch((cause: unknown) => {
          throw ServerBrowserPage.toOperationError(cause, NAVIGATION_TIMEOUT_MS);
        }),
      );

      if (tab.control.agentId !== null) tab.control.track(tab.initialNavigation);
      else void tab.initialNavigation.catch(constVoid);
    }
    return tab;
  };

  const downloadsRoot = NodePath.join(config.stateDir, "server-browser", "downloads");
  // Saved downloads are indexed in memory, so an earlier run's files can never be opened again.
  yield* Effect.tryPromise({
    try: () => NodeFSP.rm(downloadsRoot, { recursive: true, force: true }),
    catch: (cause) => new ServerBrowserDownloadsCleanupError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("server preview could not clear earlier downloads", { cause }),
    ),
  );
  // Tab ids are opaque server strings; hashing keeps them out of the path.
  const downloadDir = (tab: ServerTab) =>
    NodePath.join(
      downloadsRoot,
      NodeCrypto.createHash("sha256").update(tabKey(tab.threadId, tab.tabId)).digest("hex"),
    );

  const clearAbortedNavigation = (tab: ServerTab) => {
    if (tab.abortedNavigation !== null) clearTimeout(tab.abortedNavigation.timer);
    tab.abortedNavigation = null;
  };

  const settleStoppedNavigation = (tab: ServerTab, generation: number) => {
    if (tab.navigationGeneration !== generation || !tab.loading) return;
    clearAbortedNavigation(tab);
    tab.loading = false;
    if (tab.page.url() === "about:blank") report(tab, { _tag: "Idle" });
    else void reportLoaded(tab);
  };

  const settleAbortedNavigation = (
    tab: ServerTab,
    generation: number,
    url: string,
    offered: { readonly id: string; readonly fileName: string } | undefined,
  ) => {
    if (tab.navigationGeneration !== generation) return;
    tab.loading = false;
    if (tab.page.url() !== "about:blank") {
      void reportLoaded(tab);
      return;
    }
    report(tab, {
      _tag: "LoadFailed",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title: "",
      code: -3,
      description: "ERR_ABORTED",
      ...(offered === undefined ? {} : { download: offered }),
    });
  };

  const saveDownload = async (tab: ServerTab, download: Download) => {
    const id = NodeCrypto.randomUUID();
    const path = NodePath.join(downloadDir(tab), id);
    const navigation =
      download.url() === tab.abortedNavigation?.url ? tab.abortedNavigation.generation : null;
    if (navigation !== null) clearAbortedNavigation(tab);
    let offered: { readonly id: string; readonly fileName: string } | undefined;
    try {
      if (await download.failure()) return;
      await NodeFSP.mkdir(downloadDir(tab), { recursive: true, mode: 0o700 });
      // mkdir leaves the mode of a folder that already exists, such as one an older build made.
      await NodeFSP.chmod(downloadDir(tab), 0o700);
      await download.saveAs(path);
      // saveAs copies with the process umask; a download should stay readable by its owner only.
      await NodeFSP.chmod(path, 0o600);
      const { size } = await NodeFSP.stat(path);
      if (tab.closing || size > DOWNLOAD_MAX_BYTES) {
        await NodeFSP.rm(path, { force: true });
        return;
      }
      const saved: ServerDownload = {
        id,
        fileName: download.suggestedFilename().slice(0, 255) || "download",
        path,
        sizeBytes: size,
        url: ServerBrowserPage.withoutDataPayload(download.url()).slice(0, 2048),
        completedAt: new Date().toISOString(),
      };
      tab.downloads.push(saved);
      for (const evicted of tab.downloads.splice(0, tab.downloads.length - DOWNLOAD_LIMIT)) {
        await NodeFSP.rm(evicted.path, { force: true }).catch(constVoid);
      }
      offered = { id, fileName: saved.fileName };
      const shownInTab =
        navigation === tab.navigationGeneration && tab.page.url() === "about:blank";
      if (shownInTab) return;
      const controller = [...tab.viewers].find((viewer) => viewer.id === tab.control.controller);
      controller?.push({
        _tag: "download",
        id,
        fileName: saved.fileName,
        sizeBytes: saved.sizeBytes,
      });
    } catch (cause) {
      await NodeFSP.rm(path, { force: true }).catch(constVoid);
      runFork(Effect.logWarning("server preview download failed", { cause }));
    } finally {
      if (navigation !== null && !tab.closing) {
        settleAbortedNavigation(tab, navigation, download.url(), offered);
      }
      // saveAs copies the artifact; cached profile contexts otherwise retain the original.
      await download.delete().catch(constVoid);
    }
  };

  const fileChooserMessage = (tab: ServerTab): ServerBrowserViewerOutput | null =>
    tab.fileChooser
      ? {
          _tag: "fileChooser",
          id: tab.fileChooser.id,
          multiple: tab.fileChooser.chooser.isMultiple(),
          accept: tab.fileChooser.accept,
        }
      : null;

  // Not isConnected: upload helpers often click an input never added to the page. The handle's
  // context is destroyed with its document, so a replaced document rejects.
  const isFileChooserCurrent = (chooser: FileChooser) =>
    chooser
      .element()
      .evaluate(
        (element) =>
          element.ownerDocument === (globalThis as unknown as { document: unknown }).document,
      )
      .catch(() => false);

  const offerFileChooser = async (tab: ServerTab, chooser: FileChooser) => {
    const previous = tab.fileChooser;
    const accept =
      (await chooser
        .element()
        .getAttribute("accept")
        .catch(() => null)) ?? "";
    if (!(await isFileChooserCurrent(chooser))) return;
    if (previous) closeFileChooser(tab);
    tab.fileChooser = {
      id: NodeCrypto.randomUUID(),
      chooser,
      accept: accept.slice(0, 1024),
      offeredTo: null,
    };
    pushFileChooser(tab);
  };

  const pushFileChooser = (tab: ServerTab) => {
    const open = tab.fileChooser;
    const controller = [...tab.viewers].find((viewer) => viewer.id === tab.control.controller);
    if (!open || !controller) return;
    if (open.offeredTo !== controller.id) {
      tab.fileChooser = { ...open, id: NodeCrypto.randomUUID(), offeredTo: controller.id };
      if (open.offeredTo !== null)
        for (const viewer of tab.viewers) viewer.push({ _tag: "fileChooserClosed", id: open.id });
    }
    const message = fileChooserMessage(tab);
    if (message) controller.push(message);
  };

  const closeFileChooser = (tab: ServerTab) => {
    const open = tab.fileChooser;
    if (!open) return;
    tab.fileChooser = null;
    for (const viewer of tab.viewers) viewer.push({ _tag: "fileChooserClosed", id: open.id });
  };

  const setChooserFiles = async (
    input: Parameters<ServerBrowser["Service"]["answerFileChooser"]>[0],
  ) => {
    const tab = tabs.get(tabKey(input.threadId, input.tabId));
    const open = tab?.fileChooser;
    if (
      !tab ||
      !open ||
      open.id !== input.chooserId ||
      open.offeredTo === null ||
      open.offeredTo !== tab.control.controller
    )
      return false;
    if (input.files.length > 0) {
      await open.chooser.setFiles(
        open.chooser.isMultiple() ? [...input.files] : input.files.slice(0, 1),
      );
    }
    if (tab.fileChooser === open) closeFileChooser(tab);
    return true;
  };
  const uploadFiles = async (tab: ServerTab, input: PreviewAutomationUploadInput) => {
    const relative = input.paths.find((path) => !NodePath.isAbsolute(path));
    if (relative !== undefined)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `Upload paths must be absolute: ${relative}`,
      });
    if (await ServerBrowserPage.setInputFiles(tab.page, input)) return undefined;
    const open = tab.fileChooser;
    if (!open)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message:
          "No file picker is open. Click the page's upload control first, or pass the file input's locator.",
      });
    if (input.paths.length > 1 && !open.chooser.isMultiple())
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "This file picker accepts one file.",
      });
    if (input.paths.length > 0)
      await open.chooser.setFiles([...input.paths], {
        timeout: input.timeoutMs ?? NAVIGATION_TIMEOUT_MS,
      });
    if (tab.fileChooser === open) closeFileChooser(tab);
    return undefined;
  };

  const answerFileChooser: ServerBrowser["Service"]["answerFileChooser"] = (input) =>
    Effect.promise(() => setChooserFiles(input).catch(() => false));

  const openDownload: ServerBrowser["Service"]["openDownload"] = (input) =>
    Effect.sync(() => {
      const download = tabs
        .get(tabKey(input.threadId, input.tabId))
        ?.downloads.find((candidate) => candidate.id === input.downloadId);
      return download === undefined
        ? Option.none()
        : Option.some({ path: download.path, fileName: download.fileName });
    });

  const preparedContexts = new WeakSet<BrowserContext>();
  const prepareContext = async (context: BrowserContext) => {
    if (preparedContexts.has(context)) return;
    preparedContexts.add(context);
    await context.grantPermissions(["clipboard-write"]);
  };

  const recordCopies = async (cdp: CDPSession) => {
    // Scripts for new documents run only while this session's Page domain is on.
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: CLIPBOARD_SCRIPT,
      worldName: CLIPBOARD_WORLD,
      runImmediately: true,
    });
  };

  /** Out-of-process frames need their own copy-recording session until target closure. */
  const recordFrameCopies = async (tab: ServerTab, frame: Frame) => {
    if (frame === tab.page.mainFrame() || tab.frameSessions.has(frame)) return;

    const cdp = await tab.page
      .context()
      .newCDPSession(frame)
      .catch(() => null);
    if (!cdp) return;
    if (tab.frameSessions.has(frame) || frame.isDetached()) {
      await cdp.detach().catch(constVoid);
      return;
    }
    tab.frameSessions.set(frame, cdp);
    cdp.on("close", () => {
      if (tab.frameSessions.get(frame) !== cdp) return;
      tab.frameSessions.delete(frame);

      if (!frame.isDetached()) void recordFrameCopies(tab, frame);
    });
    await recordCopies(cdp).catch(constVoid);
  };

  const takeSessionCopies = async (cdp: CDPSession, since: number, until: number) => {
    const tree = await cdp.send("Page.getFrameTree").catch(() => null);
    if (!tree) return [];
    const frameIds = (node: typeof tree.frameTree): Array<string> => [
      node.frame.id,
      ...(node.childFrames ?? []).flatMap(frameIds),
    ];
    return Promise.all(
      frameIds(tree.frameTree).map((frameId) =>
        cdp
          .send("Page.createIsolatedWorld", { frameId, worldName: CLIPBOARD_WORLD })
          .then(({ executionContextId }) =>
            cdp.send("Runtime.evaluate", {
              contextId: executionContextId,
              expression: `globalThis.takeCopy?.(${since}, ${until})`,
              returnByValue: true,
            }),
          )
          .then(
            ({ result }) => (typeof result.value === "string" ? result.value : ""),
            () => "",
          ),
      ),
    );
  };

  const takeCopiedText = async (tab: ServerTab, since: number, until: number) => {
    const copies = await Promise.all(
      [tab.cdp, ...tab.frameSessions.values()].map((cdp) => takeSessionCopies(cdp, since, until)),
    );
    return copies.flat().find((text) => text.length > 0);
  };

  const adoptPopup = async (opener: ServerTab, popup: Page) => {
    if (opener.closing) {
      await popup.close().catch(constVoid);
      return;
    }
    const url = popup.url();

    const controller = [...opener.viewers].find(
      (viewer) => viewer.id === opener.control.controller,
    );
    const automationOwner = controller ? null : opener.control.agentId;
    await runPromise(
      openTab({
        threadId: opener.threadId,
        ...(/^https?:/i.test(url) ? { url } : {}),
        runtime: "server",
        ...(opener.profileId === undefined ? {} : { profileId: opener.profileId }),
        colorScheme: opener.colorScheme,
        openerTabId: opener.tabId,
        ...(opener.control.agentId === null
          ? {}
          : { automationOwner: opener.control.agentId, reveal: false }),
        beforePublish: (snapshot) =>
          adoptedPages.set(tabKey(snapshot.threadId, snapshot.tabId), {
            page: popup,
            openerTabId: opener.tabId,
            desktopMissed: opener.desktopMissed,
          }),
      }),
    ).then(
      (tab) => {
        if (automationOwner === null) controller?.push({ _tag: "popup", tabId: tab.tabId });
      },
      async () => {
        await popup.close().catch(constVoid);
      },
    );
  };

  const ensureTab = (snapshot: PreviewSessionSnapshot): Promise<ServerTab> => {
    const key = tabKey(snapshot.threadId, snapshot.tabId);
    const pending = pendingTabs.get(key);
    if (pending?.promise) return pending.promise;
    const existing = tabs.get(key);
    if (existing) return Promise.resolve(existing);
    const opening = createTab(snapshot)
      .catch((cause: unknown) => {
        runFork(
          Effect.logWarning(
            isHostSetupError(cause) ? cause.message : "server preview tab failed to start",
            { cause },
          ),
        );
        throw cause;
      })
      .finally(() => {
        pendingTabs.delete(key);
        closedPendingTabs.delete(key);
      });
    pendingTabs.set(key, { agentId: snapshot.automationOwner ?? null, promise: opening });
    return opening;
  };

  const findTab = Effect.fn("ServerBrowser.findTab")(function* (threadId: string, tabId: string) {
    const existing = tabs.get(tabKey(threadId, tabId));
    if (existing) return existing;
    const { sessions } = yield* manager.list({ threadId: ThreadId.make(threadId) });
    const snapshot = sessions.find(
      (session) => session.tabId === tabId && session.runtime === "server",
    );
    if (!snapshot) return yield* new ServerBrowserTabNotFoundError({ threadId, tabId });
    return yield* Effect.tryPromise({
      try: () => ensureTab(snapshot),
      catch: (cause) => (isTabNotFound(cause) ? cause : new ServerBrowserLaunchError({ cause })),
    });
  });

  const openingReservations = () =>
    [...pendingTabs.entries()].filter(([key]) => !tabs.has(key)).map(([, pending]) => pending);
  const serverAtTabLimit = () => tabs.size + openingReservations().length >= SERVER_TAB_LIMIT;
  const agentAtTabLimit = (agentSessionId: string) =>
    [...tabs.values()].filter((tab) => tab.control.agentId === agentSessionId).length +
      openingReservations().filter((pending) => pending.agentId === agentSessionId).length >=
    AGENT_TAB_LIMIT;
  const atTabLimit = (agentSessionId: string) =>
    serverAtTabLimit() || agentAtTabLimit(agentSessionId);

  const assertTabCapacity = (agentSessionId: string) => {
    if (atTabLimit(agentSessionId))
      throw new BrowserControlInterrupted({
        message: `Too many server browser tabs are open (${AGENT_TAB_LIMIT} per agent session, ${SERVER_TAB_LIMIT} per server). Close one with t3_preview_close or reuse one from preview_status tabs.`,
        reason: "tabLimit",
      });
  };

  // The desktop draws its tabs in its own webview, so they never get a streamed viewer.
  const isVisible = (tab: ServerTab) =>
    tab.viewers.size > 0 || (tab.desktop !== null && desktopChannel.isShown(tab));

  const reclaimingTabs = new Set<ServerTab>();
  const isHumanTab = (key: { readonly threadId: string; readonly tabId: string }) =>
    humanTakenTabs.has(tabKey(key.threadId, key.tabId)) || desktopChannel.hasHumanInput(key);
  const isRetirableAgentTab = (tab: ServerTab) =>
    tab.control.agentId !== null && !isHumanTab(tab) && !reclaimingTabs.has(tab);

  const idleAgentTabs = () => {
    const cutoff = Date.now() - AGENT_TAB_IDLE_MS;
    return [...tabs.values()].filter(
      (tab) => isRetirableAgentTab(tab) && !isVisible(tab) && tab.usedAt < cutoff,
    );
  };

  // The desktop app renders every server tab, so idle desktop agent tabs would otherwise
  // hold the server's budget forever. Hidden ones give up their slots, longest idle first,
  // only when an agent needs one and has room for it.
  const freeIdleAgentSlot = async (agentSessionId: string) => {
    if (!serverAtTabLimit() || agentAtTabLimit(agentSessionId)) return;
    const longestIdle = idleAgentTabs().sort((left, right) => left.usedAt - right.usedAt)[0];
    if (longestIdle) {
      reclaimingTabs.add(longestIdle);
      try {
        await runPromise(
          manager.close({ threadId: longestIdle.threadId, tabId: longestIdle.tabId }),
        );
        dropTab(longestIdle, false);
      } finally {
        reclaimingTabs.delete(longestIdle);
      }
    }
  };

  // A Playwright launch must settle before its capacity can be released.
  const openTab = Effect.fn("ServerBrowser.openTab")(function* (
    input: Parameters<typeof manager.open>[0],
    options: { readonly reclaimIdleSlot?: boolean } = {},
  ) {
    let key: string = NodeCrypto.randomUUID();
    const reservation = { agentId: input.automationOwner ?? null };
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          if (input.automationOwner !== undefined) {
            while (
              options.reclaimIdleSlot &&
              serverAtTabLimit() &&
              !agentAtTabLimit(input.automationOwner) &&
              idleAgentTabs().length > 0
            ) {
              await freeIdleAgentSlot(input.automationOwner);
            }
            assertTabCapacity(input.automationOwner);
          }
          pendingTabs.set(key, reservation);
        },
        catch: ServerBrowserPage.toOperationError,
      }),
      () =>
        manager
          .open({
            ...input,
            beforePublish: (snapshot) => {
              pendingTabs.delete(key);
              key = tabKey(snapshot.threadId, snapshot.tabId);
              pendingTabs.set(key, reservation);
              input.beforePublish?.(snapshot);
            },
          })
          .pipe(
            Effect.flatMap((snapshot) =>
              Effect.tryPromise({
                try: () => ensureTab(snapshot),
                catch: ServerBrowserPage.toOperationError,
              }).pipe(
                Effect.onError(() =>
                  manager
                    .close({ threadId: ThreadId.make(snapshot.threadId), tabId: snapshot.tabId })
                    .pipe(Effect.ignore),
                ),
              ),
            ),
          ),
      () =>
        Effect.sync(() => {
          pendingTabs.delete(key);
        }),
    );
  }, Effect.uninterruptible);

  // Desktop browsing bypasses streamed viewers and server input tracking,
  // so these idle signals only apply to headless tabs.
  const closeIdleAgentTabs = () => {
    for (const tab of idleAgentTabs()) if (tab.desktop === null) dropTab(tab, true);
  };

  const latestThreadTab = (threadId: string, agentSessionId?: string) => {
    const threadTabs = [...tabs.values()].filter((tab) => tab.threadId === threadId);
    return (
      threadTabs
        .filter((tab) => tab.control.agentId === agentSessionId)
        .sort((left, right) => right.createdAt - left.createdAt)[0] ??
      threadTabs.sort(
        (left, right) =>
          Number(isVisible(right)) - Number(isVisible(left)) || right.usedAt - left.usedAt,
      )[0]
    );
  };

  const tabOwner = (tab: ServerTab) =>
    tab.control.controller !== null
      ? ("human" as const)
      : tab.control.agentId !== null
        ? ("agent" as const)
        : ("unclaimed" as const);

  const resolveReportedProfiles = (input: PreviewReportProfilesInput) => {
    const profiles = resolveBrowserProfiles(input.profiles);
    return {
      profiles,
      defaultProfileId:
        findBrowserProfile(profiles, input.defaultProfileId)?.id ?? DEFAULT_BROWSER_PROFILE_ID,
    };
  };

  // Clients report profiles only when they connect, so the catalog at the last report is
  // kept on disk for agents and scheduled tasks that open a profile after a restart.
  const savedProfilesPath = NodePath.join(
    config.stateDir,
    "server-browser",
    "reported-profiles.json",
  );
  const fileServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const saveProfilesLock = yield* Semaphore.make(1);
  let savedProfiles = yield* (yield* FileSystem.FileSystem).readFileString(savedProfilesPath).pipe(
    Effect.tapError((cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("failed to read saved browser profiles", {
            path: savedProfilesPath,
            cause,
          }),
    ),
    Effect.orElseSucceed(() => ""),
  );
  const reportsByClient = new Map<number, PreviewReportProfilesInput>();
  let nextClient = 0;
  let reportedProfiles: {
    readonly profiles: ReadonlyArray<BrowserProfile>;
    readonly defaultProfileId: string;
  } | null = yield* decodeSavedProfiles(savedProfiles).pipe(
    Effect.map(resolveReportedProfiles),
    Effect.tapError((cause) =>
      savedProfiles === ""
        ? Effect.void
        : Effect.logWarning("ignoring invalid saved browser profiles", {
            path: savedProfilesPath,
            cause,
          }),
    ),
    Effect.orElseSucceed(() => null),
  );
  // Only reports change what is saved, so the order clients disconnect in at shutdown,
  // even while a save waits for the lock, cannot shrink the saved catalog.
  let catalogToSave = reportedProfiles;
  // Agent recordings encode here, so they need the client's Browser recording frame rate. The
  // last report outlives the client, which lets agents record while no client is connected.
  let recordingFrameRate = DEFAULT_BROWSER_RECORDING_FRAME_RATE;

  // Each client reports only the profiles in its own settings, so the catalog is
  // their union while they stay connected. The last catalog stays usable after
  // every client disconnects, as a single report did before.
  const rebuildReportedProfiles = () => {
    const byId = new Map<string, BrowserProfile>();
    let latest: PreviewReportProfilesInput | undefined;
    for (const report of reportsByClient.values()) {
      for (const profile of report.profiles) byId.set(profile.id, profile);
      latest = report;
    }
    if (latest === undefined) return;
    reportedProfiles = resolveReportedProfiles({
      profiles: [...byId.values()],
      defaultProfileId: latest.defaultProfileId,
    });
  };

  const saveReportedProfiles = Effect.fn("ServerBrowser.saveReportedProfiles")(function* () {
    if (catalogToSave === null) return;
    const contents = encodeSavedProfiles({
      profiles: catalogToSave.profiles.filter((profile) => !isBuiltInBrowserProfileId(profile.id)),
      defaultProfileId: catalogToSave.defaultProfileId,
    });
    if (contents === savedProfiles) return;
    yield* writeFileStringAtomically({ filePath: savedProfilesPath, contents }).pipe(
      Effect.provideContext(fileServices),
      Effect.tap(() =>
        Effect.sync(() => {
          savedProfiles = contents;
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("failed to save reported browser profiles", { cause }),
      ),
    );
  }, saveProfilesLock.withPermits(1));

  const profileReporter: ServerBrowser["Service"]["profileReporter"] = Effect.acquireRelease(
    Effect.sync(() => nextClient++),
    (client) =>
      Effect.sync(() => {
        reportsByClient.delete(client);
        rebuildReportedProfiles();
      }),
  ).pipe(
    Effect.map(
      (client): ProfileReporter =>
        (input) =>
          Effect.sync(() => {
            if (input.recordingFrameRate !== undefined)
              recordingFrameRate = input.recordingFrameRate;
            reportsByClient.delete(client);
            reportsByClient.set(client, input);
            rebuildReportedProfiles();
            catalogToSave = reportedProfiles;
          }).pipe(
            Effect.andThen(saveReportedProfiles),
            // A disconnect, even while an earlier save holds the lock, must not drop this
            // report's save or leave the saved-content cache stale.
            Effect.uninterruptible,
          ),
    ),
  );

  const profileStatus = () => {
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    return {
      profiles: profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        ...(profile.kind === "incognito" ? { incognito: true } : {}),
      })),
      ...(reportedProfiles ? { defaultProfileId: reportedProfiles.defaultProfileId } : {}),
    };
  };

  /**
   * Built-in and desktop profiles first, then any connected extension backend's containers,
   * so `preview_status` shows the Zen containers before the agent has opened a tab there.
   */
  const statusProfiles = async (): Promise<{
    profiles: PreviewAutomationProfile[];
    defaultProfileId?: string;
  }> => {
    const local = profileStatus();
    const external = await runPromise(backendRegistry.profiles).catch(
      () => [] as ReadonlyArray<PreviewAutomationProfile>,
    );
    const seen = new Set(local.profiles.map((profile) => profile.id));
    return {
      profiles: [...local.profiles, ...external.filter((profile) => !seen.has(profile.id))],
      ...(local.defaultProfileId === undefined ? {} : { defaultProfileId: local.defaultProfileId }),
    };
  };

  const resolveOpenProfile = (requested: string | undefined): string | undefined => {
    if (requested === undefined) return reportedProfiles?.defaultProfileId;
    const profiles = reportedProfiles?.profiles ?? BUILT_IN_BROWSER_PROFILES;
    const wanted = requested.toLowerCase();
    const match =
      findBrowserProfile(profiles, requested) ??
      profiles.find((profile) => profile.name.toLowerCase() === wanted);
    if (match) return match.id;
    throw new ServerBrowserPage.ServerBrowserOperationError({
      tag: "PreviewAutomationUnknownProfileError",
      message: `No browser profile is named "${requested}". Use one of: ${profiles
        .map((profile) => `${profile.name} (id ${profile.id})`)
        .join(", ")}.`,
    });
  };

  const loadErrorOf = (tab: ServerTab): PreviewAutomationLoadError | undefined => {
    if (tab.crash) return tab.crash;
    if (!tab.page.url().startsWith("chrome-error://")) return undefined;
    // A desktop failure from before CDP attached is superseded by any navigation we observe.
    if (tab.loadError || !tab.desktop || tab.navigationGeneration > 0) return tab.loadError;
    const reported = desktopChannel.loadFailure({ threadId: tab.threadId, tabId: tab.tabId });
    return reported && { ...reported, url: ServerBrowserPage.withoutDataPayload(reported.url) };
  };

  const assertNavigationSucceeded = (tab: ServerTab) => {
    const failure = loadErrorOf(tab);
    if (failure) {
      const diagnosticUrl = URL.parse(failure.url);
      if (diagnosticUrl) {
        diagnosticUrl.username = "";
        diagnosticUrl.password = "";
        diagnosticUrl.search = "";
        diagnosticUrl.hash = "";
      }
      const url = diagnosticUrl
        ? ServerBrowserPage.withoutDataPayload(diagnosticUrl.href)
        : "the requested page";
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `Navigation to ${url} failed: ${failure.description}`,
        detail: { ...failure, url },
      });
    }
  };

  const withinStatusDeadline = <A>(read: Promise<A>, late: () => A): Promise<A> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<A>((resolve) => {
      timer = setTimeout(() => resolve(late()), STATUS_READ_MS);
    });
    return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
  };

  const statusUrlOf = (tab: ServerTab, loadError = loadErrorOf(tab)): string | null => {
    const url = ServerBrowserPage.withoutDataPayload(tab.page.url());
    return loadError?.url ?? (url === "about:blank" ? null : url);
  };

  const statusWithTitle = async (
    tab: ServerTab | undefined,
    agentSessionId?: string,
  ): Promise<PreviewAutomationStatus> => {
    if (!tab) {
      return {
        available: true,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        ...(await statusProfiles()),
      };
    }
    const loadError = loadErrorOf(tab);
    const statusUrl = statusUrlOf(tab, loadError);
    const profiles = await statusProfiles();
    const [viewport, title] = await Promise.all([
      // A late measurement still lands in desktopViewport for the next status.
      tab.desktop
        ? withinStatusDeadline(desktopStatusViewport(tab), () => tab.desktopViewport)
        : tab.page.viewportSize(),
      statusUrl === null || tab.dialog
        ? null
        : withinStatusDeadline(
            tab.page.title().catch(() => ""),
            () => "",
          ).then((title) => title || null),
    ]);
    const visible = isVisible(tab);
    const backendKind = tab.externalCdp
      ? ("external-cdp" as const)
      : tab.desktop
        ? ("desktop" as const)
        : ("headless" as const);
    const backend =
      (await runPromise(backendRegistry.descriptors)).find(
        (descriptor) => descriptor.kind === backendKind,
      ) ?? undefined;
    return {
      available: true,
      visible,
      backendId: tab.externalCdp?.backendId ?? backend?.id ?? BrowserBackend.BUILTIN_BACKEND_ID,
      backendKind: tab.externalCdp === null ? (backend?.kind ?? backendKind) : "external-cdp",
      handoff: tab.handoff,
      ...(visible ? {} : { notVisibleReason: NOT_VISIBLE_REASON }),
      ...(tab.desktopMissed ? { profileWarning: DESKTOP_MISSED_WARNING } : {}),
      tabId: tab.tabId,
      url: statusUrl,
      title,
      loading: tab.loading,
      ...(loadError ? { loadError } : {}),
      control: {
        owner: tabOwner(tab),
        ownedByCaller: tab.control.agentId === agentSessionId,
        generation: tab.control.generation,
      },
      dialog: dialogStatus(tab),
      fileChooser: tab.fileChooser
        ? { multiple: tab.fileChooser.chooser.isMultiple(), accept: tab.fileChooser.accept }
        : null,
      viewportSetting: tab.setting,
      ...(viewport ? { viewport } : {}),
      tabs: [...tabs.values()]
        .filter((candidate) => candidate.threadId === tab.threadId)
        .map((candidate) => ({
          tabId: candidate.tabId,
          url: statusUrlOf(candidate),
          ...(candidate.openerTabId === undefined ? {} : { openerTabId: candidate.openerTabId }),
          owner: tabOwner(candidate),
          ownedByCaller: candidate.control.agentId === agentSessionId,
          visible: isVisible(candidate),
          ...(candidate.profileId === undefined ? {} : { profileId: candidate.profileId }),
        })),
      ...profiles,
      downloads: tab.downloads.map(({ fileName, path, sizeBytes, url, completedAt }) => ({
        fileName,
        path,
        sizeBytes,
        url,
        completedAt,
      })),
    };
  };

  const resolveNavigationUrl = (input: PreviewAutomationNavigateInput) => {
    if (input.url !== undefined) return normalizePreviewUrl(input.url);
    const target = input.target!;
    if (target.kind === "url") return normalizePreviewUrl(target.url);

    const path = target.path ?? "";
    return `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") || path === "" ? path : `/${path}`}`;
  };

  /** A pending dialog also leaves the probe unanswered, but its script is waiting, not stuck. */
  const leaveBusyPage = (tab: ServerTab, cdp: CDPSession, budgetMs?: number) =>
    tab.dialog ? Promise.resolve() : ServerBrowserPage.stopUnresponsiveScript(cdp, budgetMs);

  const navigate = async (
    tab: ServerTab,
    url: string,
    readiness: "load" | "domContentLoaded" | "none",
    timeout: number,
  ) => {
    tab.pendingInitialRequestUrl = null;
    const startedAt = performance.now();
    const remaining = () => Math.max(1, timeout - (performance.now() - startedAt));
    await leaveBusyPage(tab, tab.cdp, timeout / 2);
    const navigation = settleOnAuth(tab, () =>
      tab.page.goto(url, { timeout: remaining(), waitUntil: "commit" }),
    );
    if (readiness === "none") {
      tab.control.track(navigation);
      return;
    }
    // Once the target commits, a stalled subresource only delays readiness; report the loading tab.
    const ready = () =>
      tab.page
        .waitForLoadState(readiness === "domContentLoaded" ? "domcontentloaded" : "load", {
          timeout: remaining(),
        })
        .catch((cause: unknown) => {
          if (!(cause instanceof Error && cause.name === "TimeoutError")) throw cause;
        });
    await navigation
      .then(() => {
        if (tab.dialog?.type !== "auth") return settleOnAuth(tab, ready);
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes("Download is starting")) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: `${url} is a file this browser cannot show, so it was downloaded instead. preview_status lists it under downloads.`,
          });
        }
        if (/ERR_[A-Z_]+/.test(message)) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: `Navigation to ${url} failed: ${ServerBrowserPage.parseNetError(message).description}`,
          });
        }
        throw ServerBrowserPage.toOperationError(cause, timeout);
      });
    assertNavigationSucceeded(tab);
  };

  const withCaptureLock = <A>(tab: ServerTab, operation: () => Promise<A>): Promise<A> => {
    const run = tab.captureLock.then(() => {
      if (tab.closing) throw new Error("The preview tab closed.");
      return operation();
    });
    tab.captureLock = run.then(constVoid, constVoid);
    return run;
  };

  // Pointer positions are page CSS pixels, so zoom shrinks the width they scale against.
  const recordingCssWidth = (tab: ServerTab, fallback: number = UNATTACHED_FILL_VIEWPORT.width) => {
    if (tab.desktop) {
      return tab.desktopViewportMeasuredChanges === tab.desktopViewportChanges
        ? tab.desktopViewport?.width
        : undefined;
    }
    const width = tab.page.viewportSize()?.width;
    return width === undefined ? fallback : Math.max(1, Math.round(width / tab.zoomFactor));
  };

  const captureRecordingFrame = async (
    tab: ServerTab,
    capture: () => Promise<string | undefined>,
  ) => {
    if (tab.desktop) await layoutSize(tab);
    const width = recordingCssWidth(tab);
    if (width === undefined) return;
    const changes = tab.desktopViewportChanges;
    const data = await capture();
    if (data !== undefined && changes === tab.desktopViewportChanges) return [data, width] as const;
  };

  const startRecording = (tab: ServerTab): Promise<Recording> => {
    const started = withCaptureLock(tab, async () => {
      if (tab.recording?.crashed) {
        await retireRecording(tab, tab.recording);
        throw recorderCrashed("during the recording");
      }
      if (tab.recording) return tab.recording;
      const encoder = await contexts.scratchPage();
      let session: CDPSession | null = null;
      let encoderCrashed = false;
      let recording: Recording | null = null;
      encoder.once("crash", () => {
        encoderCrashed = true;
        if (!recording) return;
        recording.crashed = true;
        void recording.session.send("Page.stopScreencast").catch(constVoid);
      });
      try {
        await encoder.evaluate(ServerBrowserPage.recordingEncoderScript(recordingFrameRate));
        // Seed idle pages before returning so an immediate stop has a frame to encode.
        const firstFrame = await captureRecordingFrame(tab, () =>
          ServerBrowserPage.captureViewport(tab.cdp, {
            format: "jpeg",
            quality: RECORDING_SCREENCAST.quality,
          }),
        );
        if (firstFrame) {
          await encoder.evaluate(
            ([data, width]) =>
              (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
            firstFrame,
          );
        }
        const opened = await tab.page.context().newCDPSession(tab.page);
        session = opened;
        const framesInFlight = new Set<Promise<void>>();
        // Chrome withholds frames while acks are outstanding, so ack on arrival and let a
        // slow encoder skip to the newest frame instead of throttling the capture.
        let pendingFrame: { data: string; width: number | undefined; changes: number } | null =
          null;
        const deliverPending = async () => {
          while (pendingFrame) {
            const next = pendingFrame;
            pendingFrame = null;
            let width = next.width;
            if (next.changes !== tab.desktopViewportChanges) continue;
            if (width === undefined && !tab.dialog) {
              await (tab.desktopViewportNext ?? tab.desktopViewportRead);
              if (next.changes !== tab.desktopViewportChanges) continue;
              if (tab.desktopViewportStale && !tab.dialog) await measureDesktopViewport(tab);
              if (next.changes !== tab.desktopViewportChanges) continue;
              width = recordingCssWidth(tab);
            }
            if (width === undefined) continue;
            const accepted = await encoder
              .evaluate(
                ([data, width]) =>
                  (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
                [next.data, width] as const,
              )
              .catch(() => !encoderCrashed);
            if (!accepted) {
              pendingFrame = null;
              await opened.send("Page.stopScreencast").catch(constVoid);
            }
          }
        };
        opened.on("Page.screencastFrame", (frame) => {
          void opened
            .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
            .catch(constVoid);
          const delivering = framesInFlight.size > 0;
          pendingFrame = {
            data: frame.data,
            width: recordingCssWidth(tab, frame.metadata.deviceWidth),
            changes: tab.desktopViewportChanges,
          };
          if (delivering) return;
          const delivered: Promise<void> = deliverPending().finally(() =>
            framesInFlight.delete(delivered),
          );
          framesInFlight.add(delivered);
        });
        await opened.send("Page.startScreencast", RECORDING_SCREENCAST);
        if (tab.closing) throw new Error("The tab closed while the recording started.");
        if (encoderCrashed) throw recorderCrashed("while the recording started");
        recording = {
          encoder,
          session: opened,
          startedAt: new Date().toISOString(),
          framesInFlight,
          screencastParams: Promise.resolve(),
          crashed: false,
        };
        tab.recording = recording;
        return recording;
      } catch (cause) {
        await encoder.close().catch(constVoid);
        await session?.detach().catch(constVoid);
        throw encoderCrashed ? recorderCrashed("while the recording started") : cause;
      }
    }).finally(() => {
      if (tab.recordingStart === started) tab.recordingStart = null;
    });
    tab.recordingStart = started;
    return started;
  };

  // Like viewers, recordings queue a restart behind any unanswered stop even
  // after the snapshot stops waiting for that session.
  const setRecordingScreencast = (tab: ServerTab, recording: Recording, paused: boolean) => {
    recording.screencastParams = recording.screencastParams.then(async () => {
      if (tab.recording !== recording || recording.crashed || (!paused && tab.capturing > 0))
        return;
      await recording.session
        .send(
          paused ? "Page.stopScreencast" : "Page.startScreencast",
          paused ? undefined : RECORDING_SCREENCAST,
        )
        .catch(constVoid);
    });
    return recording.screencastParams;
  };

  // A stalled viewer or recording keeps its own late answer; the capture goes on without it.
  const settleScreencasts = async (pending: ReadonlyArray<Promise<unknown> | undefined>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      Promise.all(pending).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), SCREENCAST_SETTLE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    return settled;
  };

  const withScreencastsPaused = <A>(tab: ServerTab, capture: () => Promise<A>): Promise<A> =>
    withCaptureLock(tab, async () => {
      tab.capturing += 1;
      const recording = tab.recording;
      try {
        await settleScreencasts([
          ...[...tab.viewers].map((viewer) => viewer.pause()),
          recording ? setRecordingScreencast(tab, recording, true) : undefined,
        ]);
        return await capture();
      } finally {
        tab.capturing -= 1;

        await settleScreencasts([
          ...[...tab.viewers].map((viewer) => viewer.resume()),
          recording && tab.recording === recording
            ? setRecordingScreencast(tab, recording, false)
            : undefined,
        ]);
      }
    });

  const stopRecording = (tab: ServerTab) =>
    withCaptureLock(tab, async () => {
      const recording = tab.recording;
      if (!recording) {
        throw new ServerBrowserPage.ServerBrowserOperationError({
          tag: "PreviewAutomationRecordingNotActiveError",
          message: "No recording is active for this tab.",
        });
      }
      const crashedBeforeStop = recording.crashed;
      try {
        if (crashedBeforeStop) throw recorderCrashed("during the recording");
        if (!(await settleScreencasts([setRecordingScreencast(tab, recording, true)]))) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: "The recording's screencast stop timed out; the recording was discarded.",
          });
        }
        await Promise.all(recording.framesInFlight);
        // A screencast can miss the last paint when the page goes idle.
        if (!tab.closing && !tab.dialog) {
          const finalFrame = await captureRecordingFrame(tab, () =>
            ServerBrowserPage.captureFinalRecordingFrame(tab.cdp, RECORDING_SCREENCAST.quality),
          );
          if (finalFrame) {
            await recording.encoder
              .evaluate(
                ([data, width]) =>
                  (globalThis as unknown as EncoderWindow).__t3Recorder.frame(data, width),
                finalFrame,
              )
              .catch(constVoid);
          }
        }
        const { mimeType, count, bytes } = await recording.encoder.evaluate(() =>
          (globalThis as unknown as EncoderWindow).__t3Recorder.stop(),
        );
        // Checked before the transfer so an oversized video never lands in this process.
        if (bytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationRecordingTooLargeError",
            message: "The recording is larger than the attachment limit.",
          });
        }
        if (!mimeType || bytes === 0) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: "The recording captured no frames.",
          });
        }
        const extension = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
        const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${NodeCrypto.randomUUID()}-${extension}`;
        const path = NodePath.join(config.attachmentsDir, `${pendingId}.${extension}`);
        await NodeFSP.mkdir(config.attachmentsDir, { recursive: true });
        if (bytes >= RECORDING_BINARY_EXPORT_MIN_BYTES) {
          const stagedPath = `${path}.partial`;
          try {
            const [download] = await Promise.all([
              recording.encoder.waitForEvent("download", {
                timeout: RECORDING_DOWNLOAD_TIMEOUT_MS,
              }),
              recording.encoder.evaluate(() =>
                (globalThis as unknown as EncoderWindow).__t3Recorder.download(),
              ),
            ]);
            await download.saveAs(stagedPath);
            if ((await NodeFSP.stat(stagedPath)).size !== bytes) {
              throw new Error("The recording download is incomplete.");
            }
            await NodeFSP.rename(stagedPath, path);
          } finally {
            await NodeFSP.rm(stagedPath, { force: true }).catch(constVoid);
          }
        } else {
          const chunks: Array<Buffer> = [];
          for (let index = 0; index < count; index += 1) {
            const chunk = await recording.encoder.evaluate(
              (chunkIndex) =>
                (globalThis as unknown as EncoderWindow).__t3Recorder.chunk(chunkIndex),
              index,
            );
            chunks.push(Buffer.from(chunk, "base64"));
          }
          const data = Buffer.concat(chunks);
          if (data.byteLength !== bytes) throw new Error("The recording transfer is incomplete.");
          await NodeFSP.writeFile(path, data);
        }
        return {
          id: pendingId,
          tabId: tab.tabId,
          path,
          mimeType: mimeType.split(";")[0]!,
          sizeBytes: bytes,
          createdAt: new Date().toISOString(),
          uploadedAttachmentId: pendingId,
        };
      } catch (cause) {
        throw !crashedBeforeStop && recording.crashed
          ? recorderCrashed("while the recording was finishing")
          : cause;
      } finally {
        await retireRecording(tab, recording);
      }
    });

  // Retire before cleanup so a late queued restart cannot revive this
  // recording. Cleanup acknowledgements must not keep the capture lock.
  const retireRecording = async (tab: ServerTab, recording: Recording) => {
    tab.recording = null;
    await settleScreencasts([
      recording.session.detach().catch(constVoid),
      recording.encoder.close().catch(constVoid),
    ]);
  };

  let pointerSequence = 0;
  const pointerFor =
    (tab: ServerTab): ServerBrowserPage.PointerReporter =>
    async ({ x, y }, phase) => {
      const encoder = tab.recording?.encoder;
      const hasActiveViewer = [...tab.viewers].some((viewer) => !viewer.paused);

      if (!hasActiveViewer && !encoder && !tab.desktop) return;
      const show = (next: "move" | "click") => {
        const sequence = ++pointerSequence;
        for (const viewer of tab.viewers) {
          if (!viewer.paused) viewer.push({ _tag: "pointer", phase: next, x, y, sequence });
        }
        if (tab.desktop)
          runFork(
            desktopChannel.pointer(
              { threadId: tab.threadId, tabId: tab.tabId },
              { phase: next, x, y },
            ),
          );
        return encoder
          ?.evaluate(
            ([px, py, click]) =>
              (globalThis as unknown as EncoderWindow).__t3Recorder?.cursor(px, py, click),
            [x, y, next === "click"] as const,
          )
          .catch(constVoid);
      };
      // A recording dispatches only once its cursor glide lands, so the video and the page agree.
      // The glide starts when the encoder page runs the call, so the wait starts after it has.
      // A closing or stalled encoder never answers, so that wait is capped at one glide.
      const glideMs = encoder ? ServerBrowserPage.RECORDING_CURSOR_GLIDE_MS : AGENT_CURSOR_MOVE_MS;
      await Promise.race([show("move"), sleepUntil(Date.now() + glideMs)]);
      await sleepUntil(Date.now() + glideMs);
      if (phase !== "click") return;
      void show("click");
      await sleepUntil(Date.now() + AGENT_CURSOR_CLICK_LEAD_MS);
    };

  const takeSnapshot = async (
    tab: ServerTab,
    input: PreviewAutomationSnapshotInput | undefined,
  ) => {
    const rendering = {
      ...tab,
      renderScale: tab.desktop ? "display" : RENDER_SCALE,
      fullScreenshot: input?.fullScreenshot,
      scope: input?.scope,
      rootLocator: input?.rootLocator,
      interactiveOnly: input?.interactiveOnly,
      includeBoxes: input?.includeBoxes,
      includeVisibleText: input?.includeVisibleText,
      diagnosticsMode: input?.diagnosticsMode,
      diff: input?.diff,
    } as const;
    const snapshot = await withScreencastsPaused(tab, () =>
      input?.pixelsRequired === false
        ? ServerBrowserPage.snapshotMetadata(rendering)
        : ServerBrowserPage.snapshot(rendering),
    );
    const loadError = loadErrorOf(tab);
    return loadError ? { ...snapshot, url: loadError.url, loadError } : snapshot;
  };

  const handoffWaiters = new Map<
    string,
    (outcome: PreviewAutomationHandoffResult["outcome"]) => void
  >();

  const handoffStatus = async (tab: ServerTab) => {
    if (tab.closing) return { url: null, title: null };
    return {
      url: ServerBrowserPage.withoutDataPayload(tab.page.url()),
      title: await withinStatusDeadline(
        tab.page.title().catch(() => ""),
        () => "",
      ).then((title) => title || null),
    };
  };

  const handoffKind = (value: unknown): PreviewHandoffKind =>
    value === "login" || value === "captcha" || value === "approval" ? value : "other";

  const requestHandoff = async (
    tab: ServerTab,
    input: {
      readonly kind?: PreviewHandoffKind | undefined;
      readonly reason: string;
      readonly timeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<PreviewAutomationHandoffResult> => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (handoffWaiters.has(key)) {
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "A handoff is already pending for this tab. Wait for it to finish.",
      });
    }
    const handoff: PreviewHandoffState = {
      id: NodeCrypto.randomUUID(),
      kind: input.kind ?? "other",
      reason: input.reason,
      requestedAt: new Date().toISOString(),
    };
    const timeoutMs = Math.min(300_000, Math.max(1, input.timeoutMs ?? 60_000));
    tab.handoff = handoff;
    let outcome!: PreviewAutomationHandoffResult["outcome"];
    try {
      await runPromise(manager.setHandoff({ threadId: tab.threadId, tabId: tab.tabId, handoff }));
      outcome = await new Promise<PreviewAutomationHandoffResult["outcome"]>((resolve) => {
        let settled = false;
        const settle = (value: PreviewAutomationHandoffResult["outcome"]) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          tab.controlListeners.delete(listener);
          input.signal?.removeEventListener("abort", onAbort);
          handoffWaiters.delete(key);
          resolve(value);
        };
        // Taking control is not finishing: the human still needs time to sign in. Only a
        // release after a take (or an explicit resolve) ends the handoff.
        let humanTook = false;
        const listener = () => {
          if (tab.closing) settle("cancelled");
          else if (tab.control.controller !== null) humanTook = true;
          else if (humanTook) settle("resumed");
        };
        const onAbort = () => settle("cancelled");
        const timer = setTimeout(() => settle("timed_out"), timeoutMs);
        tab.controlListeners.add(listener);
        input.signal?.addEventListener("abort", onAbort, { once: true });
        handoffWaiters.set(key, settle);
        // A takeover or close may have landed between the ownership check and this registration.
        listener();
        if (input.signal?.aborted) onAbort();
      });
    } finally {
      tab.handoff = null;
      await runPromise(
        manager.setHandoff({ threadId: tab.threadId, tabId: tab.tabId, handoff: null }),
      ).catch(constVoid);
    }
    const { url, title } = await handoffStatus(tab);
    return { resumed: outcome === "resumed", outcome, url, title };
  };

  const resolveHandoff = Effect.fn("ServerBrowser.resolveHandoff")(function* (
    threadId: string,
    tabId: string,
    outcome: "resumed" | "cancelled",
  ) {
    if (yield* webExtension.hasTab(threadId, tabId))
      return yield* webExtension.resolveHandoff(threadId, tabId, outcome);
    const settle = handoffWaiters.get(tabKey(threadId, tabId));
    if (!settle) return false;
    settle(outcome);
    return true;
  });

  /** Runs a script against the tab's page; every hop validates what the untrusted script sent. */
  const scriptHostFor = (
    tab: ServerTab,
    deadlineMs: number,
    signal: AbortSignal,
    agentSessionId: string,
  ): BrowserBackend.BrowserTabDriver => {
    const remaining = () => Math.max(1, Math.floor(deadlineMs - performance.now()));
    const string = (value: unknown, name: string) => {
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`${name} must be a non-empty string.`);
      }
      return value;
    };
    const optionalString = (value: unknown, name: string) =>
      value === undefined ? undefined : string(value, name);
    const numbers = (value: unknown) => {
      // A bare string is the common shorthand for a locator.
      if (typeof value === "string") return { locator: string(value, "locator") };
      if (typeof value !== "object" || value === null) throw new Error("A target is required.");
      const record = value as Record<string, unknown>;
      const number = (key: "x" | "y") => {
        const raw = record[key];
        if (raw === undefined) return undefined;
        if (typeof raw !== "number" || !Number.isFinite(raw))
          throw new Error(`${key} must be a number.`);
        return raw;
      };
      return {
        ...(optionalString(record.locator, "locator") === undefined
          ? {}
          : { locator: record.locator as string }),
        ...(optionalString(record.selector, "selector") === undefined
          ? {}
          : { selector: record.selector as string }),
        ...(number("x") === undefined ? {} : { x: number("x")! }),
        ...(number("y") === undefined ? {} : { y: number("y")! }),
      };
    };
    const timeoutOf = (value: unknown) => {
      const raw =
        typeof value === "object" && value !== null
          ? (value as Record<string, unknown>).timeoutMs
          : undefined;
      return typeof raw === "number" && Number.isFinite(raw)
        ? Math.max(1, Math.min(remaining(), Math.floor(raw)))
        : remaining();
    };
    /**
     * Each page action takes the input queue only for as long as it runs. A script that holds
     * the whole queue would deadlock a human takeover while `page.handoff` waits for them.
     */
    const withAgent = <A>(operation: () => Promise<A>): Promise<A> => {
      const generation = tab.control.generation;
      return tab.control.agent(
        agentSessionId,
        async () => {
          if (tab.dialog)
            throw new BrowserControlInterrupted({
              message:
                "A browser dialog is pending. Read preview_status and use preview_dialog first.",
              reason: "dialogPending",
            });
          // A redirect could land a script on a privileged page; never drive one.
          if (tab.externalCdp !== null)
            ExternalChromiumBackend.assertExternalCdpUrlAllowed(tab.page.url());
          tab.agentOperating = true;
          updateFileChooserInterception(tab);
          try {
            return await operation();
          } finally {
            tab.agentOperating = false;
            updateFileChooserInterception(tab);
            if (generation !== tab.control.generation) ServerBrowserPage.invalidateRefs(tab.page);
          }
        },
        deadlineMs,
      );
    };
    const clickOptions = (value: unknown) => {
      const record = (typeof value === "object" && value !== null ? value : {}) as Record<
        string,
        unknown
      >;
      const button = record.button;
      if (button !== undefined && button !== "left" && button !== "right" && button !== "middle")
        throw new Error("button must be 'left', 'right', or 'middle'.");
      const clickCount = record.clickCount;
      if (
        clickCount !== undefined &&
        (typeof clickCount !== "number" ||
          !Number.isInteger(clickCount) ||
          clickCount < 1 ||
          clickCount > 3)
      )
        throw new Error("clickCount must be an integer from 1 to 3.");
      return {
        ...(button === undefined ? {} : { button: button as "left" | "right" | "middle" }),
        ...(clickCount === undefined ? {} : { clickCount: clickCount as number }),
      };
    };

    return {
      goto: async (url, options) =>
        withAgent(async () => {
          const target = normalizePreviewUrl(string(url, "url"));
          if (tab.externalCdp !== null) ExternalChromiumBackend.assertExternalCdpUrlAllowed(target);
          await navigate(tab, target, options?.readiness ?? "load", timeoutOf(options));
          return handoffStatus(tab);
        }),
      snapshot: (options) =>
        withAgent(() =>
          takeSnapshot(tab, {
            ...(options?.scope === undefined ? {} : { scope: options.scope }),
            ...(options?.rootLocator === undefined ? {} : { rootLocator: options.rootLocator }),
            ...(options?.interactiveOnly === undefined
              ? {}
              : { interactiveOnly: options.interactiveOnly }),
            ...(options?.diff === undefined ? {} : { diff: options.diff }),
            // The low-token default is no visible text; repeating the page would crowd the result cap.
            ...(options?.includeVisibleText === undefined
              ? {}
              : { includeVisibleText: options.includeVisibleText }),
            pixelsRequired: false,
          }),
        ),
      click: async (target, options) => {
        const { button, clickCount } = clickOptions(options);
        await withAgent(() =>
          recordAction(tab, "click", () =>
            ServerBrowserPage.click(
              tab.page,
              {
                ...numbers(target),
                ...(button === undefined ? {} : { button }),
                ...(clickCount === undefined ? {} : { clickCount }),
                timeoutMs: timeoutOf(options),
              },
              pointerFor(tab),
            ),
          ),
        );
        return null;
      },
      fill: async (target, text, options) => {
        await withAgent(() =>
          recordAction(tab, "type", () =>
            ServerBrowserPage.type(tab.page, {
              ...numbers(target),
              text: typeof text === "string" ? text : string(text, "text"),
              clear: options?.clear ?? true,
              timeoutMs: timeoutOf(options),
            }),
          ),
        );
        return null;
      },
      press: async (key, modifiers) => {
        await withAgent(() =>
          recordAction(tab, "press", () =>
            ServerBrowserPage.press(tab.page, {
              key: string(key, "key"),
              ...(modifiers === undefined
                ? {}
                : {
                    modifiers: (Array.isArray(modifiers) ? modifiers : []).filter(
                      (modifier): modifier is "Alt" | "Control" | "Meta" | "Shift" =>
                        modifier === "Alt" ||
                        modifier === "Control" ||
                        modifier === "Meta" ||
                        modifier === "Shift",
                    ),
                  }),
            }),
          ),
        );
        return null;
      },
      select: async (target, values) => {
        if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
          throw new Error("values must be an array of strings.");
        }
        return withAgent(() =>
          recordAction(tab, "select", () =>
            ServerBrowserPage.select(tab.page, {
              ...numbers(target),
              values: values as ReadonlyArray<string>,
              timeoutMs: remaining(),
            }),
          ),
        );
      },
      scroll: (options) => {
        if (typeof options !== "object" || options === null) {
          throw new Error("scroll needs deltaX or deltaY.");
        }
        return withAgent(() =>
          recordAction(tab, "scroll", () =>
            ServerBrowserPage.scroll(tab.page, {
              ...(typeof options.deltaX === "number" ? { deltaX: options.deltaX } : {}),
              ...(typeof options.deltaY === "number" ? { deltaY: options.deltaY } : {}),
              ...(typeof options.locator === "string" ? { locator: options.locator } : {}),
              ...(typeof options.selector === "string" ? { selector: options.selector } : {}),
            }),
          ),
        );
      },
      waitFor: (options) =>
        withAgent(() =>
          recordAction(tab, "waitFor", () =>
            ServerBrowserPage.waitFor(tab.page, {
              ...(typeof options?.locator === "string" ? { locator: options.locator } : {}),
              ...(typeof options?.selector === "string" ? { selector: options.selector } : {}),
              ...(typeof options?.text === "string" ? { text: options.text } : {}),
              ...(typeof options?.urlIncludes === "string"
                ? { urlIncludes: options.urlIncludes }
                : {}),
              timeoutMs: timeoutOf(options),
            }),
          ),
        ),
      eval: (expression) =>
        withAgent(() =>
          ServerBrowserPage.evaluate(
            tab.cdp,
            { expression: string(expression, "expression") },
            remaining(),
          ),
        ),
      // Deliberately outside the queue: the human must be able to take the tab while this waits.
      handoff: (reason, kind) =>
        requestHandoff(tab, {
          reason: string(reason, "reason").slice(0, 500),
          ...(kind === undefined ? {} : { kind: handoffKind(kind) }),
          timeoutMs: remaining(),
          signal,
        }),
    };
  };

  const recordAction = <A>(tab: ServerTab, action: string, run: () => Promise<A>): Promise<A> => {
    const event: {
      -readonly [K in keyof PreviewAutomationActionEvent]: PreviewAutomationActionEvent[K];
    } = {
      id: NodeCrypto.randomUUID(),
      action,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    pushBounded(tab.actionTimeline, event, ACTION_TIMELINE_LIMIT);
    return run().then(
      (result) => {
        event.status = "succeeded";
        event.completedAt = new Date().toISOString();
        return result;
      },
      (cause: unknown) => {
        event.status = "failed";
        event.completedAt = new Date().toISOString();
        event.error = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
        throw cause;
      },
    );
  };

  const requireTab = async (request: PreviewAutomationRequest) => {
    if (!request.agentSessionId)
      throw new BrowserControlInterrupted({
        message: "The agent session is missing. Reconnect the provider.",
      });
    const owned = [...tabs.values()].filter(
      (tab) => tab.threadId === request.threadId && tab.control.agentId === request.agentSessionId,
    );
    if (!request.tabIdExplicit && owned.length > 1)
      throw new BrowserControlInterrupted({
        message:
          "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status tabs.",
        reason: "tabRequired",
      });
    const tab =
      request.tabId === undefined
        ? latestThreadTab(request.threadId, request.agentSessionId)
        : await runPromise(
            findTab(request.threadId, request.tabId).pipe(Effect.orElseSucceed(constVoid)),
          );
    if (!tab) {
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationTabNotFoundError",
        message: "No server preview tab is open for this thread. Call preview_open first.",
      });
    }
    if (!READ_OPERATIONS.has(request.operation) && !tab.control.agentMayAct(request.agentSessionId))
      throw new BrowserControlInterrupted({
        message:
          "This tab belongs to another agent session. You can read it, but open your own tab to act.",
        reason: "agentMismatch",
      });
    return tab;
  };

  const markUsed = (request: PreviewAutomationRequest) => {
    const now = Date.now();
    for (const tab of tabs.values()) {
      if (
        tab.threadId === request.threadId &&
        (tab.control.agentId === request.agentSessionId || tab.tabId === request.tabId)
      )
        tab.usedAt = now;
    }
  };

  const runOperation = async (
    request: PreviewAutomationRequest,
    deadlineMs: number,
  ): Promise<unknown> => {
    const input = request.input;
    if (request.operation !== "open") {
      const extensionTab =
        request.tabId !== undefined
          ? await runPromise(webExtension.hasTab(request.threadId, request.tabId))
          : latestThreadTab(request.threadId, request.agentSessionId) === undefined &&
            (await runPromise(webExtension.latestTabId(request.threadId))) !== undefined;
      if (extensionTab)
        return runPromise(
          webExtension.runOperation({
            threadId: request.threadId,
            ...(request.tabId === undefined ? {} : { tabId: request.tabId }),
            operation: request.operation,
            input,
            ...(request.agentSessionId === undefined
              ? {}
              : { agentSessionId: request.agentSessionId }),
            timeoutMs: request.timeoutMs,
          }),
        );
    }
    switch (request.operation) {
      case "status":
        return statusWithTitle(
          request.tabId === undefined
            ? latestThreadTab(request.threadId, request.agentSessionId)
            : tabs.get(tabKey(request.threadId, request.tabId)),
          request.agentSessionId,
        );
      case "open": {
        if (!request.agentSessionId)
          throw new BrowserControlInterrupted({
            message: "The agent session is missing. Reconnect the provider.",
          });
        const open = input as PreviewAutomationOpenInput;
        const url = open.url === undefined ? undefined : normalizePreviewUrl(open.url);
        const extensionTarget = await runPromise(
          webExtension.resolveOpenTarget({
            ...(open.profileId === undefined ? {} : { profileId: open.profileId }),
            ...(url === undefined ? {} : { url }),
          }),
        );
        if (extensionTarget !== null) {
          return await runPromise(
            webExtension.openTab({
              threadId: request.threadId,
              ...(url === undefined ? {} : { url }),
              ...(open.profileId === undefined ? {} : { profileId: open.profileId }),
              ...(request.agentSessionId === undefined
                ? {}
                : { agentSessionId: request.agentSessionId }),
            }),
          );
        }
        const externalTarget =
          extensionTarget === null
            ? await runPromise(
                externalChromium.resolveOpenTarget({
                  ...(open.profileId === undefined ? {} : { profileId: open.profileId }),
                  ...(url === undefined ? {} : { url }),
                }),
              )
            : null;
        if (externalTarget !== null && url !== undefined)
          ExternalChromiumBackend.assertExternalCdpUrlAllowed(url);
        const reuse = open.reuseExistingTab ?? true;
        // A tab can only serve this open when it belongs to the same backend: a built-in tab does
        // not carry the user's sign-ins and an external CDP tab is not the built-in browser.
        const matchesTargetBackend = (tab: ServerTab) =>
          (tab.externalCdp?.backendId ?? null) === (externalTarget?.backendId ?? null);
        if (
          reuse &&
          !request.tabIdExplicit &&
          [...tabs.values()].filter(
            (tab) =>
              tab.threadId === request.threadId &&
              tab.control.agentId === request.agentSessionId &&
              matchesTargetBackend(tab),
          ).length > 1
        )
          throw new BrowserControlInterrupted({
            message: "Multiple tabs are open. Pass tabId or reuseExistingTab=false.",
            reason: "tabRequired",
          });

        const foundCandidate =
          reuse && request.tabId !== undefined
            ? await runPromise(
                findTab(request.threadId, request.tabId).pipe(
                  Effect.catchTags({
                    ServerBrowserTabNotFoundError: () => Effect.void,
                  }),
                ),
              )
            : undefined;
        // An explicit tabId keeps its old semantics; an implicit reuse must hit this open's backend.
        const found =
          foundCandidate !== undefined &&
          (request.tabIdExplicit || matchesTargetBackend(foundCandidate))
            ? foundCandidate
            : undefined;
        if (reuse && request.tabIdExplicit && !found) {
          const { sessions } = await runPromise(
            manager.list({ threadId: ThreadId.make(request.threadId) }),
          );
          const desktop = sessions.some(
            (session) => session.tabId === request.tabId && session.runtime !== "server",
          );
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: desktop ? "PreviewAutomationExecutionError" : "PreviewAutomationTabNotFoundError",
            message: desktop
              ? "This tab belongs to the desktop runtime. This environment's server browser cannot control desktop tabs. Omit tabId to open a server tab instead."
              : "The requested server preview tab does not exist.",
          });
        }
        // Reusing another session's tab requires explicit tabId; reading it grants no implicit takeover.
        const existing =
          found && (request.tabIdExplicit || found.control.agentId === request.agentSessionId)
            ? found
            : undefined;
        const navigationTimeout = Math.min(request.timeoutMs, NAVIGATION_TIMEOUT_MS);
        const profileId =
          existing || externalTarget !== null ? undefined : resolveOpenProfile(open.profileId);
        if (!existing) closeIdleAgentTabs();
        const tab =
          existing ??
          (await runPromise(
            openTab(
              {
                threadId: request.threadId,
                ...(url ? { url } : {}),
                ...(profileId === undefined ? {} : { profileId }),
                ...(externalTarget === null
                  ? {}
                  : {
                      backendId: externalTarget.backendId,
                      backendKind: "external-cdp" as const,
                      supportedOperations: EXTERNAL_CDP_SUPPORTED_OPERATIONS,
                    }),
                runtime: "server",
                reveal: false,
                automationOwner: request.agentSessionId,
              },
              { reclaimIdleSlot: true },
            ),
          ));
        if (existing?.dialog)
          throw new BrowserControlInterrupted({
            message:
              "A browser dialog is pending. Read preview_status and use preview_dialog first.",
            reason: "dialogPending",
          });
        return tab.control.agent(
          request.agentSessionId,
          async () => {
            // A new tab's first page may already be asking for sign-in; report it.
            if (tab.dialog && (existing || tab.dialog.type !== "auth"))
              throw new BrowserControlInterrupted({
                message:
                  "A browser dialog is pending. Read preview_status and use preview_dialog first.",
                reason: "dialogPending",
              });
            if (existing) {
              if (url) await navigate(tab, url, "load", navigationTimeout);
            } else {
              // A failed open returns no tabId; a leftover hidden tab would block later reuse.
              await Promise.resolve(tab.initialNavigation)
                .then(async () => {
                  if (url && tab.dialog?.type !== "auth") {
                    await settleOnAuth(tab, () =>
                      tab.page.waitForLoadState("load", { timeout: navigationTimeout }),
                    ).catch(constVoid);
                  }
                  assertNavigationSucceeded(tab);
                })
                .catch(async (cause: unknown) => {
                  // Playwright rejects downloads too; their tab must survive to save the file.
                  if (cause instanceof Error && cause.message.includes("Download is starting")) {
                    throw cause;
                  }
                  await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
                  dropTab(tab, false);
                  throw cause;
                });
            }
            const reveal = open.open ?? open.show;
            let shown: Promise<void> | undefined;
            if (reveal !== false) {
              await runPromise(
                manager.requestReveal({
                  threadId: tab.threadId,
                  tabId: tab.tabId,
                  force: reveal === true,
                }),
              );
              // Only an explicit show is sure to reach a client; desktop tabs are visible without a viewer.
              const remainingMs = deadlineMs - performance.now();
              if (reveal === true && tab.viewers.size === 0 && tab.desktop === null)
                shown = awaitViewer(tab, Math.min(REVEAL_VIEWER_WAIT_MS, remainingMs));
              // A desktop panel reports the revealed tab shown a few hops after the reveal.
              else if (reveal === true && !isVisible(tab))
                shown = runPromise(
                  desktopChannel.awaitShown(
                    tab,
                    Math.max(0, Math.min(REVEAL_DESKTOP_SHOWN_WAIT_MS, remainingMs)),
                  ),
                ).then(constVoid);
            }
            await shown;
            return statusWithTitle(tab, request.agentSessionId);
          },
          deadlineMs,
        );
      }
      case "recordingStop": {
        if (
          !request.tabIdExplicit &&
          [...tabs.values()].filter(
            (candidate) =>
              candidate.threadId === request.threadId &&
              candidate.control.agentId === request.agentSessionId,
          ).length > 1
        )
          throw new BrowserControlInterrupted({
            message:
              "Multiple tabs belong to this agent session. Pass a tabId from preview_open or preview_status tabs.",
            reason: "tabRequired",
          });
        const recordings = [...tabs.values()].filter(
          (candidate) =>
            candidate.threadId === request.threadId &&
            candidate.control.agentMayAct(request.agentSessionId ?? "") &&
            (candidate.recording || candidate.recordingStart),
        );
        const targetTabId =
          request.tabId ?? latestThreadTab(request.threadId, request.agentSessionId)?.tabId;
        const tab =
          recordings.find((candidate) => candidate.tabId === targetTabId) ??
          (!request.tabIdExplicit && recordings.length === 1 ? recordings[0] : undefined);
        if (!tab) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationRecordingNotActiveError",
            message: "No recording is active for this thread.",
          });
        }
        // A stop cannot act twice (a retry finds no recording);
        // dropping a late one would leave capture running.
        return tab.control.agent(request.agentSessionId ?? "", () => stopRecording(tab));
      }
    }
    const tab = await requireTab(request);
    const agentSessionId = request.agentSessionId!;
    // Closing must unblock an action waiting on a dialog, without queueing behind it.
    if (request.operation === "close") {
      if (tab.control.agentId === null)
        throw new BrowserControlInterrupted({
          message: "This tab has no agent owner. Ask the user to close it in the browser panel.",
          reason: "unclaimedTab",
        });
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted({
          message: "A human controls this tab.",
          reason: "humanControl",
        });
      await runPromise(manager.close({ threadId: tab.threadId, tabId: tab.tabId }));
      dropTab(tab, false);
      return {};
    }
    // Resolve dialogs outside the queue, with ownership checked, to unblock waiting clicks.
    if (request.operation === "dialog") {
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted({
          message: "A human controls this tab.",
          reason: "humanControl",
        });
      const response = input as PreviewAutomationDialogInput;
      if (tab.dialog?.type === "auth" && response.accept)
        throw new BrowserControlInterrupted({
          message: "Enter HTTP sign-in credentials in the Browser panel.",
          reason: "dialogPending",
        });
      const { accept, promptText, authChallengeId } = response;
      await resolveDialog(tab, { accept, promptText, authChallengeId });
      return statusWithTitle(tab, request.agentSessionId);
    }
    // Handoff must not hold the input queue: the human needs the tab while the agent waits.
    if (request.operation === "handoff") {
      if (!tab.control.agentMayAct(agentSessionId))
        throw new BrowserControlInterrupted({
          message: "This tab belongs to another agent.",
          reason: "agentMismatch",
        });
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted({
          message: "A human already controls this tab.",
          reason: "humanControl",
        });
      const handoffInput = input as PreviewAutomationHandoffInput;
      return requestHandoff(tab, {
        kind: handoffInput.kind,
        reason: handoffInput.reason,
        timeoutMs: handoffInput.timeoutMs,
      });
    }
    // A script holds the queue only around each page action, so a handoff inside it can let a
    // human take the tab; holding the queue for the whole script would deadlock that takeover.
    if (request.operation === "run") {
      if (!tab.control.agentMayAct(agentSessionId))
        throw new BrowserControlInterrupted({
          message: "This tab belongs to another agent.",
          reason: "agentMismatch",
        });
      if (tab.control.controller !== null)
        throw new BrowserControlInterrupted({
          message: "A human controls this tab.",
          reason: "humanControl",
        });
      if (tab.dialog)
        throw new BrowserControlInterrupted({
          message: "A browser dialog is pending. Read preview_status and use preview_dialog first.",
          reason: "dialogPending",
        });
      return executeTabOperation(tab, request, deadlineMs);
    }

    if (READ_OPERATIONS.has(request.operation) && !tab.control.agentCanActNow(agentSessionId)) {
      return tab.control.observe(async () => {
        if (tab.dialog)
          throw new BrowserControlInterrupted({
            message: "A browser dialog is pending. Read preview_status.",
            reason: "dialogPending",
          });
        return executeTabOperation(tab, request, deadlineMs);
      });
    }
    return tab.control.agent(
      agentSessionId,
      async () => {
        if (tab.dialog)
          throw new BrowserControlInterrupted({
            message:
              "A browser dialog is pending. Read preview_status and use preview_dialog first.",
            reason: "dialogPending",
          });
        const generation = tab.control.generation;
        tab.agentOperating = !READ_OPERATIONS.has(request.operation);
        updateFileChooserInterception(tab);
        try {
          return await executeTabOperation(tab, request, deadlineMs);
        } finally {
          tab.agentOperating = false;
          updateFileChooserInterception(tab);
          if (generation !== tab.control.generation) ServerBrowserPage.invalidateRefs(tab.page);
        }
      },
      deadlineMs,
    );
  };

  const executeTabOperation = async (
    tab: ServerTab,
    request: PreviewAutomationRequest,
    deadlineMs: number,
  ) => {
    const input = request.input;
    if (tab.externalCdp !== null && EXTERNAL_CDP_INTERACTION_OPERATIONS.has(request.operation))
      ExternalChromiumBackend.assertExternalCdpUrlAllowed(tab.page.url());
    switch (request.operation) {
      case "navigate": {
        const navigateInput = input as PreviewAutomationNavigateInput;
        const targetUrl = resolveNavigationUrl(navigateInput);
        if (tab.externalCdp !== null)
          ExternalChromiumBackend.assertExternalCdpUrlAllowed(targetUrl);
        await recordAction(tab, "navigate", () =>
          navigate(
            tab,
            targetUrl,
            navigateInput.readiness ?? "load",
            navigateInput.timeoutMs ?? request.timeoutMs,
          ),
        );
        return statusWithTitle(tab, request.agentSessionId);
      }
      case "resize": {
        const setting = resolvePreviewViewport(input as PreviewAutomationResizeInput);
        const from = fixedViewportSize(tab.setting);
        const to = fixedViewportSize(setting);
        const drawn = tab.desktopResize.promise;
        await runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        if (!tab.desktop) {
          return {
            tabId: tab.tabId,
            setting,
            viewport: tab.page.viewportSize() ?? UNATTACHED_FILL_VIEWPORT,
          };
        }
        const changed =
          tab.desktopResizeUndrawn || from?.width !== to?.width || from?.height !== to?.height;
        const remainingMs = () => Math.max(0, deadlineMs - performance.now());
        const within = <A>(promise: Promise<A>, ms: number) =>
          runPromise(
            Effect.promise(() => promise).pipe(
              Effect.timeoutOption(ms),
              Effect.map(Option.getOrNull),
            ),
          );
        // The desktop draws the new size after the session update; its page resize says it has.
        // Half the time left keeps room for the read, which runs even if nothing was drawn,
        // because a page can keep another size than the one asked for.
        let undrawn = false;
        if (changed) {
          // Electron resizes no hidden guest it does not paint; a pending capture makes the desktop paint it.
          let waiting = true;
          void (async () => {
            while (waiting && !tab.closing) {
              await tab.cdp.send("Page.captureScreenshot", DESKTOP_PAINT_CAPTURE);
            }
          })().catch(constVoid);
          try {
            undrawn =
              (await within(
                drawn.then(() => true),
                Math.min(DESKTOP_RESIZE_WAIT_MS, remainingMs() / 2),
              )) === null;
          } finally {
            waiting = false;
          }
        }
        const changes = tab.desktopViewportChanges;
        const measured = await within(measureDesktopViewport(tab), remainingMs());
        // A window that does not paint, such as a minimized one, never draws the new size.
        // Fill asks for no size, so only a fixed one can be missed.
        tab.desktopResizeUndrawn =
          undrawn &&
          to !== null &&
          (measured?.width !== to.width || measured?.height !== to.height);
        if (tab.desktopResizeUndrawn) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message:
              "The desktop did not draw the page at the new size. Show or restore the T3 Code window and try again.",
          });
        }
        // Only a read after the draw, with no page resize or load during it, measures this resize.
        return {
          tabId: tab.tabId,
          setting,
          ...(measured && tab.desktopViewportChanges === changes ? { viewport: measured } : {}),
        };
      }
      case "setColorScheme": {
        const { colorScheme } = input as PreviewAutomationSetColorSchemeInput;
        const snapshot = await runPromise(
          manager.adjust({ threadId: tab.threadId, tabId: tab.tabId, colorScheme }),
        );
        await applyRendering(tab, snapshot);
        return { tabId: tab.tabId, colorScheme };
      }
      case "snapshot":
        return takeSnapshot(tab, input as PreviewAutomationSnapshotInput | undefined);
      case "run": {
        const runInput = input as PreviewAutomationRunInput;
        const controller = new AbortController();
        tab.scriptAborts.add(controller);
        try {
          const result = await recordAction(tab, "run", () =>
            ScriptRunner.runScript({
              script: runInput.script,
              timeoutMs: runInput.timeoutMs,
              signal: controller.signal,
              host: scriptHostFor(tab, deadlineMs, controller.signal, request.agentSessionId!),
            }),
          );
          const { url, title } = await handoffStatus(tab);
          return { ...result, url: url ?? "", title: title ?? "" };
        } catch (cause) {
          if (isScriptTimeout(cause)) {
            throw new ServerBrowserPage.ServerBrowserOperationError({
              tag: "PreviewAutomationTimeoutError",
              message: cause.message,
              detail: { timeoutMs: cause.timeoutMs },
              cause,
            });
          }
          if (isScriptAborted(cause)) {
            throw new BrowserControlInterrupted({
              message: "Browser control changed while the script ran.",
              reason: "interrupted",
            });
          }
          throw cause;
        } finally {
          tab.scriptAborts.delete(controller);
        }
      }
      case "click": {
        // Time spent queued behind other work on this tab counts against the broker's deadline.
        const clickInput = {
          ...(input as PreviewAutomationClickInput),
          timeoutMs: Math.max(1, Math.floor(deadlineMs - performance.now())),
        };
        await recordAction(tab, "click", () =>
          ServerBrowserPage.click(tab.page, clickInput, pointerFor(tab)),
        );
        return undefined;
      }
      case "hover":
        return recordAction(tab, "hover", () =>
          ServerBrowserPage.hover(tab.page, input as PreviewAutomationHoverInput, pointerFor(tab)),
        );
      case "select":
        return recordAction(tab, "select", () =>
          ServerBrowserPage.select(tab.page, input as PreviewAutomationSelectInput),
        );
      case "drag":
        return recordAction(tab, "drag", () =>
          ServerBrowserPage.drag(tab.page, input as PreviewAutomationDragInput, pointerFor(tab)),
        );
      case "upload":
        return recordAction(tab, "upload", () =>
          uploadFiles(tab, input as PreviewAutomationUploadInput),
        );
      case "type": {
        // As for click: typing stops at the broker's deadline instead of running on after the reply.
        const typeInput = {
          ...(input as PreviewAutomationTypeInput),
          timeoutMs: Math.max(1, Math.floor(deadlineMs - performance.now())),
        };
        return recordAction(tab, "type", () => ServerBrowserPage.type(tab.page, typeInput));
      }
      case "press":
        return recordAction(tab, "press", () =>
          ServerBrowserPage.press(tab.page, input as PreviewAutomationPressInput),
        );
      case "scroll":
        return recordAction(tab, "scroll", () =>
          ServerBrowserPage.scroll(tab.page, input as PreviewAutomationScrollInput),
        );
      case "evaluate":
        return ServerBrowserPage.evaluate(
          tab.cdp,
          input as PreviewAutomationEvaluateInput,
          request.timeoutMs,
        );
      case "waitFor":
        return ServerBrowserPage.waitFor(tab.page, input as PreviewAutomationWaitForInput);
      case "recordingStart": {
        const recording = await startRecording(tab);
        return { tabId: tab.tabId, recording: true, startedAt: recording.startedAt };
      }
    }
  };

  const handleRequest = (connectionId: string, request: PreviewAutomationRequest) =>
    Effect.tryPromise({
      try: async () => {
        if (isPrivateBrowserThread(request.threadId)) {
          throw new ServerBrowserPage.ServerBrowserOperationError({
            tag: "PreviewAutomationTabNotFoundError",
            message: "The requested server preview tab does not exist.",
          });
        }
        return runOperation(request, performance.now() + request.timeoutMs).finally(() =>
          markUsed(request),
        );
      },
      catch: ServerBrowserPage.toOperationError,
    }).pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (error) => ({
          ok: false as const,
          error: {
            _tag: error.tag,
            message: error.message,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
          },
        }),
      }),
      Effect.flatMap((outcome) =>
        broker.respond({
          clientId: SERVER_HOST_CLIENT_ID,
          connectionId,
          requestId: request.requestId,
          ...outcome,
        }),
      ),
      Effect.ignore,
    );

  const mirrorManagerEvent = (event: PreviewEvent) =>
    Effect.promise(async () => {
      if (
        event.type === "opened" &&
        event.snapshot.runtime === "server" &&
        event.snapshot.backendKind !== "extension"
      ) {
        const key = tabKey(event.snapshot.threadId, event.snapshot.tabId);
        if (event.snapshot.automationOwner === undefined || pendingTabs.has(key) || tabs.has(key))
          await ensureTab(event.snapshot).catch(constVoid);
        return;
      }
      const key = tabKey(event.threadId, event.tabId);
      const tab = tabs.get(key);
      if (event.type === "closed") {
        humanTakenTabs.delete(key);
        desktopChannel.clearHumanInput(event);
        if (!tab && pendingTabs.has(key)) closedPendingTabs.add(key);
      }
      if (!tab) return;
      if (event.type === "closed") {
        closedSessions.add(key);
        dropTab(tab, false);
        closedSessions.delete(key);
        return;
      }
      if (event.type === "resized") {
        const setting = event.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT;
        // Desktop tabs record the setting at once, so status need not wait behind an agent action.
        if (tab.desktop) tab.setting = setting;
        await tab.control
          .system(async () => {
            const applied = tab.desktop ? tab.desktopSetting : tab.setting;
            if (!viewportSettingsEqual(setting, applied)) await applySetting(tab, setting);
            await applyRendering(tab, event.snapshot);
            const request = event.request;
            if (request?.clear === "cookies") await tab.cdp.send("Network.clearBrowserCookies");
            if (request?.clear === "cache") await tab.cdp.send("Network.clearBrowserCache");
            if (request?.hardReload) {
              tab.pendingInitialRequestUrl = null;
              await leaveBusyPage(tab, tab.cdp);
              await tab.cdp.send("Page.reload", { ignoreCache: true });
            }
          })
          .catch((cause: unknown) =>
            runFork(Effect.logWarning("server preview could not apply a tab setting", { cause })),
          );
      }
    });

  const releaseViewerInput = async (viewer: ViewerState, session: CDPSession) => {
    for (const { key, code } of viewer.pressedKeys.values()) {
      await session.send("Input.dispatchKeyEvent", { type: "keyUp", key, code }).catch(constVoid);
    }
    viewer.pressedKeys.clear();
    for (const [button, point] of viewer.pressedButtons) {
      await session
        .send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button,
          ...point,
          buttons: 0,
          clickCount: 1,
        })
        .catch(constVoid);
    }
    viewer.pressedButtons.clear();
    const press = viewer.selectPress;
    viewer.selectPress = null;
    if (press) releaseSelectHandle(viewer, session, press);
    withdrawSelectMenu(viewer);
  };

  const releaseSelectHandle = (viewer: ViewerState, session: CDPSession, objectId: string) => {
    if (objectId === viewer.selectPress || objectId === viewer.selectMenu?.objectId) return;
    void session.send("Runtime.releaseObject", { objectId }).catch(constVoid);
  };

  const withdrawSelectMenu = (viewer: ViewerState) => {
    const offer = viewer.selectMenu;
    if (!offer) return;
    viewer.selectMenu = null;
    viewer.push({ _tag: "selectMenuClosed", id: offer.id });
    releaseSelectHandle(viewer, offer.session, offer.objectId);
  };

  // Chromium draws a select's popup outside the page, where the screencast never sees it, and on
  // a desktop host it is a native menu CDP cannot dismiss, so the press must not open it.
  const guardSelectPress = async (session: CDPSession, x: number, y: number) => {
    const { result } = await session.send("Runtime.evaluate", {
      expression: `(${GUARD_SELECT_AT_POINT_SCRIPT})(${x}, ${y}, ${SELECT_MENU_OPTION_LIMIT})`,
    });
    return result.objectId ?? null;
  };

  // Offered after the release, so options a page adds or replaces on mousedown or click count.
  const offerSelectMenu = async (session: CDPSession, viewer: ViewerState, objectId: string) => {
    const described = await session
      .send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: OFFER_SELECT_MENU_SCRIPT,
        arguments: [{ value: SELECT_MENU_LABEL_LIMIT }, { value: SELECT_MENU_OPTION_LIMIT }],
        returnByValue: true,
      })
      .catch(() => null);
    const menu = described?.result.value as Omit<
      Extract<ServerBrowserViewerOutput, { _tag: "selectMenu" }>,
      "_tag" | "id"
    > | null;
    if (!menu) return;
    const previous = viewer.selectMenu;
    viewer.selectMenu = { id: NodeCrypto.randomUUID(), objectId, session };
    if (previous) releaseSelectHandle(viewer, previous.session, previous.objectId);
    viewer.push({ _tag: "selectMenu", id: viewer.selectMenu.id, ...menu });
  };

  const dispatchViewerInput = async (
    tab: ServerTab,
    session: CDPSession,
    viewer: ViewerState,
    raw: unknown,
  ) => {
    const message = asRecord(raw);
    if (!message) return;
    const modifiers = modifiersOf(message);
    switch (message.type) {
      case "mouse": {
        const action = message.action;
        const left = message.button === "left";
        if (left && action === "down") {
          const stale = viewer.selectPress;
          viewer.selectPress = null;
          if (stale) releaseSelectHandle(viewer, session, stale);
          if (!tab.dialog) {
            viewer.selectPress = await guardSelectPress(
              session,
              num(message.x),
              num(message.y),
            ).catch(() => null);
          }
        }
        const guarded = left && action === "down" ? viewer.selectPress : null;
        const type =
          action === "down" ? "mousePressed" : action === "up" ? "mouseReleased" : "mouseMoved";
        const button = ["none", "left", "middle", "right"].includes(String(message.button))
          ? (message.button as "none" | "left" | "middle" | "right")
          : "none";
        try {
          await session.send("Input.dispatchMouseEvent", {
            type,
            x: num(message.x),
            y: num(message.y),
            button,
            buttons: num(message.buttons),
            clickCount: num(message.clickCount, type === "mouseMoved" ? 0 : 1),
            modifiers,
          });
        } finally {
          if (guarded) {
            await session
              .send("Runtime.callFunctionOn", {
                objectId: guarded,
                functionDeclaration: "function () { this.stop(); }",
              })
              .catch(constVoid);
          }
        }
        if (button !== "none") {
          if (action === "down")
            viewer.pressedButtons.set(button, { x: num(message.x), y: num(message.y) });
          else if (action === "up") viewer.pressedButtons.delete(button);
        }
        const press = left && action === "up" ? viewer.selectPress : null;
        if (press) {
          viewer.selectPress = null;
          await offerSelectMenu(session, viewer, press);
          releaseSelectHandle(viewer, session, press);
        }
        return;
      }
      case "wheel":
        viewer.scrolledAt = Date.now();
        // The offered options sit where the select was; a scroll moves it away from them.
        withdrawSelectMenu(viewer);
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: num(message.x),
          y: num(message.y),
          deltaX: num(message.deltaX),
          deltaY: num(message.deltaY),
          modifiers,
        });
        return;
      case "key": {
        const key = typeof message.key === "string" ? message.key : "";
        const code = typeof message.code === "string" ? message.code : "";
        const text = typeof message.text === "string" ? message.text : undefined;
        if (message.action === "up") {
          await session.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers });
          viewer.pressedKeys.delete(code || key);
          return;
        }
        const command = editingCommand(key, modifiers);
        const copying =
          !tab.desktop && (command?.commands[0] === "copy" || command?.commands[0] === "cut");

        // Copy keys get disjoint millisecond windows so each frame's copy belongs to one key.
        if (copying)
          while (Date.now() <= tab.copyKeyedUntil) await sleepUntil(tab.copyKeyedUntil + 1);
        const since = Date.now();
        await session.send("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          code,
          modifiers,
          ...(text ? { text, unmodifiedText: text } : {}),
          ...command,
          windowsVirtualKeyCode: num(
            message.keyCode,
            key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
          ),
        });
        viewer.pressedKeys.set(code || key, { key, code });
        if (!copying) return;
        const until = Date.now();
        tab.copyKeyedUntil = until;
        // A busy frame answers late; its read must not hold later input.
        const read = tab.copyReads.then(async () => {
          const copied = await takeCopiedText(tab, since, until);
          if (copied) viewer.push({ _tag: "clipboard", text: copied });
        });
        tab.copyReads = read;
        return () => read;
      }
      case "text":
        if (typeof message.text === "string" && message.text.length > 0) {
          await session.send("Input.insertText", { text: cutText(message.text, 10_000) });
        }
        return;
      case "resize": {
        const width = Math.min(Math.round(num(message.width)), 3840);
        const height = Math.min(Math.round(num(message.height)), 2160);
        if (width < 100 || height < 100) return;
        viewer.requestedSize = { width, height, order: ++viewerResizeOrder };
        if (tab.setting._tag !== "fill") return;
        if (tab.desktop) {
          offerViewerSize(tab, { width, height });
          return;
        }
        const current = tab.page.viewportSize();
        if (current?.width === width && current.height === height) return;
        await tab.page.setViewportSize({ width, height });
        await applyZoom(tab);
        await broadcastViewport(tab);
        return;
      }
      case "viewport": {
        const setting = decodeViewportSetting(message.setting);
        await runPromise(
          manager.resize({ threadId: tab.threadId, tabId: tab.tabId, viewport: setting }),
        );
        await applySetting(tab, setting);
        return;
      }
      // A stalled navigation must not block a corrected URL or further viewer input; only the
      // bounded wait for a page script that never yields comes first.
      case "navigate":
        if (typeof message.url === "string") {
          const url = normalizePreviewUrl(message.url);
          tab.pendingInitialRequestUrl = null;
          await leaveBusyPage(tab, session);
          tab.control.trackUntilHandoff(
            settleOnAuth(tab, () => tab.page.goto(url, VIEWER_NAVIGATION_OPTIONS)),
          );
        }
        return;
      case "history":
        tab.pendingInitialRequestUrl = null;
        await leaveBusyPage(tab, session);
        tab.control.trackUntilHandoff(
          settleOnAuth(tab, () =>
            num(message.delta) < 0
              ? tab.page.goBack(VIEWER_NAVIGATION_OPTIONS)
              : tab.page.goForward(VIEWER_NAVIGATION_OPTIONS),
          ),
        );
        return;
      case "stopLoading": {
        const generation = tab.navigationGeneration;
        tab.stoppedGeneration = generation;
        await session.send("Page.stopLoading");
        // Stopping a committed document need not emit Playwright's load or requestfailed events.
        settleStoppedNavigation(tab, generation);
        return;
      }
      case "reload":
        tab.pendingInitialRequestUrl = null;
        if (tab.crash) {
          tab.control.trackUntilHandoff(
            tab.page.goto(tab.crashedUrl ?? tab.crash.url, VIEWER_NAVIGATION_OPTIONS),
          );
          return;
        }
        await leaveBusyPage(tab, session);
        if (message.ignoreCache === true) {
          await session.send("Page.reload", { ignoreCache: true });
          return;
        }
        tab.control.trackUntilHandoff(
          settleOnAuth(tab, () => tab.page.reload(VIEWER_NAVIGATION_OPTIONS)),
        );
        return;
      case "selectMenu": {
        const offer = viewer.selectMenu;
        if (!offer || message.id !== offer.id || typeof message.index !== "number") return;
        viewer.selectMenu = null;
        await session
          .send("Runtime.callFunctionOn", {
            objectId: offer.objectId,
            functionDeclaration: CHOOSE_SELECT_OPTION_SCRIPT,
            arguments: [{ value: message.index }],
            userGesture: true,
          })
          .catch(constVoid);
        releaseSelectHandle(viewer, session, offer.objectId);
        return;
      }
      case "probe": {
        const x = num(message.x);
        const y = num(message.y);
        const result = await session.send("Runtime.evaluate", {
          expression: `(${EDITABLE_AT_POINT_SCRIPT})(${x}, ${y})`,
          returnByValue: true,
        });
        viewer.push({ _tag: "probe", x, y, editable: result.result.value === true });
        return;
      }
    }
  };

  const attachViewer: ServerBrowser["Service"]["attachViewer"] = Effect.fn(
    "ServerBrowser.attachViewer",
  )(function* (input) {
    if (
      isPrivateBrowserThread(input.threadId) &&
      (!input.canOperate ||
        input.sessionId === undefined ||
        privateSessions.get(input.threadId)?.sessionId !== input.sessionId)
    ) {
      return yield* new ServerBrowserTabNotFoundError({
        threadId: input.threadId,
        tabId: input.tabId,
      });
    }
    if (yield* webExtension.hasTab(input.threadId, input.tabId)) {
      const output = yield* Queue.make<ServerBrowserViewerOutput>({
        capacity: VIEWER_OUTPUT_LIMIT,
        strategy: "dropping",
      });
      let lastSize: { width: number; height: number } | null = null;
      const viewerId = yield* webExtension
        .addViewer({
          threadId: input.threadId,
          tabId: input.tabId,
          paused: input.paused === true,
          maxWidth: input.maxWidth,
          maxHeight: input.maxHeight,
          quality: input.quality,
          push: (frame) => {
            if (lastSize?.width !== frame.width || lastSize?.height !== frame.height) {
              lastSize = { width: frame.width, height: frame.height };
              Queue.offerUnsafe(output, {
                _tag: "viewport",
                width: frame.width,
                height: frame.height,
              });
            }
            Queue.offerUnsafe(output, {
              _tag: "frame",
              data: Buffer.from(frame.data, "base64"),
              ack: Effect.void,
            });
          },
          // `ServerBrowserStream` closes on `gone`; without it a dropped tab hangs the viewer.
          onGone: () => {
            Queue.offerUnsafe(output, { _tag: "gone" });
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ServerBrowserTabNotFoundError({
                threadId: input.threadId,
                tabId: input.tabId,
                cause,
              }),
          ),
        );
      Queue.offerUnsafe(output, {
        _tag: "control",
        canOperate: false,
        controller: "agent",
        generation: 0,
        dialog: null,
      });
      // Q3: an extension tab is the user's own browser. Remote viewers may watch and pause,
      // but input stays local; the agent guides the user through preview_handoff instead.
      return {
        output,
        input: () => Effect.void,
        setPaused: (paused) => webExtension.setViewerPaused(viewerId, paused),
        setFrameCap: () => Effect.void,
      };
    }
    const tab = yield* findTab(input.threadId, input.tabId);
    const output = yield* Queue.make<ServerBrowserViewerOutput>({
      capacity: VIEWER_OUTPUT_LIMIT,
      strategy: "dropping",
    });
    const session = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => tab.page.context().newCDPSession(tab.page),
        catch: (cause) => new ServerBrowserLaunchError({ cause }),
      }),
      (session) =>
        Effect.promise(() => {
          return session
            .send("Page.stopScreencast")
            .catch(constVoid)
            .then(() => session.detach())
            .catch(constVoid);
        }),
    );
    const quality = Math.min(100, Math.max(1, Math.round(input.quality)));
    // Chromium may drop the final frame during a burst; send a still when it settles.
    let framesInFlight = 0;
    let nextAckAt = 0;
    const ackTurn = () => {
      const ackAt = Math.max(Date.now(), nextAckAt);
      nextAckAt = ackAt + SCREENCAST_ACK_INTERVAL_MS;
      return sleepUntil(ackAt);
    };
    let mayHaveDropped = false;
    let motion = false;
    const recentFrames: Array<number> = [];
    let lastFrameData: Buffer | null = null;
    const isDuplicateFrame = (data: Buffer) =>
      data.byteLength > 0 && lastFrameData !== null && data.equals(lastFrameData);
    let screencastParams = Promise.resolve();
    let screencastScale = 1;
    let streamPaused = input.paused === true;
    let streamGeneration = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let viewerClosed = false;
    let liveFrameGeneration = 0;
    let maxWidth = Math.max(1, Math.round(input.maxWidth));
    let maxHeight = Math.max(1, Math.round(input.maxHeight));
    const startScreencast = (scale: number) => {
      screencastScale = scale;
      screencastParams = screencastParams.then(async () => {
        if (tab.capturing > 0 || streamPaused || viewerClosed) return;
        await session.send("Page.stopScreencast").catch(constVoid);
        if (tab.capturing > 0 || streamPaused || viewerClosed) return;
        await session
          .send("Page.startScreencast", {
            format: "jpeg",
            quality: screencastScale < 1 ? Math.min(quality, SCREENCAST_MOTION_QUALITY) : quality,
            maxWidth: Math.max(1, Math.round(maxWidth * screencastScale)),
            maxHeight: Math.max(1, Math.round(maxHeight * screencastScale)),
          })
          .catch(constVoid);
      });
      return screencastParams;
    };
    const pushFrame = (data: Buffer, ack: Effect.Effect<void>) => {
      if (isDuplicateFrame(data)) {
        runFork(ack);
        return "duplicate" as const;
      }
      if (Queue.offerUnsafe(output, { _tag: "frame", data, ack })) {
        if (data.byteLength > 0) lastFrameData = data;
        return "queued" as const;
      }
      runFork(ack);
      return "dropped" as const;
    };
    const scheduleSettle = () => {
      if (viewerClosed || streamPaused) return;
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (viewerClosed || streamPaused || (!motion && !mayHaveDropped)) return;
        mayHaveDropped = false;
        if (motion) {
          motion = false;
          recentFrames.length = 0;
          void startScreencast(1);
        }
        void pushStill(true);
      }, SCREENCAST_SETTLE_MS);
    };
    const pushStill = async (crispRecovery: boolean) => {
      const requestedGeneration = liveFrameGeneration;
      const requestedStreamGeneration = streamGeneration;
      let captureGeneration = requestedGeneration;
      const data = await withCaptureLock(tab, () => {
        if (
          viewerClosed ||
          streamPaused ||
          streamGeneration !== requestedStreamGeneration ||
          (!crispRecovery && liveFrameGeneration !== requestedGeneration)
        ) {
          return Promise.resolve(null);
        }
        captureGeneration = liveFrameGeneration;
        return ServerBrowserPage.captureViewport(session, {
          format: "jpeg",
          quality,
          timeoutMs: VIEWER_STILL_TIMEOUT_MS,
          ...(tab.dialog === null ? { maxWidth, maxHeight } : {}),
        });
      }).catch(() => null);
      if (viewerClosed || streamPaused || streamGeneration !== requestedStreamGeneration || !data) {
        return;
      }
      if (liveFrameGeneration !== captureGeneration) {
        if (crispRecovery) {
          if (settleTimer !== null) {
            mayHaveDropped = true;
          } else {
            void pushStill(true);
          }
        }
        return;
      }
      if (pushFrame(Buffer.from(data, "base64"), Effect.void) === "dropped" && !crispRecovery) {
        mayHaveDropped = true;
        scheduleSettle();
      }
    };
    const viewer: ViewerState = {
      id: NodeCrypto.randomUUID(),
      canOperate: input.canOperate,
      pressedKeys: new Map(),
      pressedButtons: new Map(),
      selectPress: null,
      selectMenu: null,
      push: (next) => {
        // Dropped frames must still release Chromium.
        if (Queue.offerUnsafe(output, next)) return;
        if (next._tag === "frame") {
          runFork(next.ack);
          if (!viewerClosed && !streamPaused) {
            mayHaveDropped = true;
            if (settleTimer === null) scheduleSettle();
          }
        }
        // State a stalled viewer cannot miss compacts its backlog. It runs
        // synchronously so an older compaction can never land after a newer one.
        else if (
          [
            "gone",
            "reconnect",
            "control",
            "viewport",
            "fileChooser",
            "selectMenu",
            "selectMenuClosed",
          ].includes(next._tag)
        ) {
          const dropped = runSyncExit(Queue.clear(output));
          if (dropped._tag === "Failure") return;
          const items = [...dropped.value, next];
          // Without its latest size and control the viewer cannot map input at all.
          const state = (["control", "viewport"] as const).flatMap(
            (tag) => items.findLast((item) => item._tag === tag) ?? [],
          );
          // Everything else is one-time; if it no longer fits, the oldest goes first.
          const rest = items.filter(
            (item) => item._tag !== "frame" && item._tag !== "control" && item._tag !== "viewport",
          );
          for (const item of [...rest.slice(state.length - VIEWER_OUTPUT_LIMIT), ...state])
            Queue.offerUnsafe(output, item);
          let droppedFrame = false;
          for (const item of dropped.value) {
            if (item._tag === "frame") {
              droppedFrame = true;
              lastFrameData = null;
              runFork(item.ack);
            }
          }
          if (droppedFrame && !viewerClosed && !streamPaused) {
            mayHaveDropped = true;
            if (settleTimer === null) scheduleSettle();
          }
        }
      },
      pause: () => {
        screencastParams = screencastParams.then(() =>
          session.send("Page.stopScreencast").then(constVoid, constVoid),
        );
        return screencastParams;
      },
      resume: () => startScreencast(screencastScale),
      paused: streamPaused,
      scrolledAt: 0,
      requestedSize: null,
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        tab.viewers.add(viewer);
        tab.viewerAttached?.resolve();
        tab.viewerAttached = null;
        reportLiveTabs();
      }),
      () =>
        Effect.promise(async () => {
          await tab.control.disconnect(viewer.id, async () => {
            await releaseViewerInput(viewer, session);
            viewer.requestedSize = null;
          });
          tab.viewers.delete(viewer);
          if (tab.desktop && !tab.closing) await applySetting(tab, tab.setting);
          broadcastControl(tab);
          reportLiveTabs();
        }),
    );
    if (input.canOperate && tab.control.agentId === null && tab.control.controller === null) {
      yield* Effect.promise(() => tab.control.take(viewer.id));
    }
    broadcastControl(tab);
    pushFileChooser(tab);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        viewerClosed = true;
        if (settleTimer !== null) clearTimeout(settleTimer);
        settleTimer = null;
      }),
    );
    session.on("Page.screencastFrame", (frame) => {
      if (viewerClosed || streamPaused) {
        void session
          .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
          .catch(constVoid);
        return;
      }
      const hadInFlight = framesInFlight > 0;
      framesInFlight += 1;
      const data = Buffer.from(frame.data, "base64");
      const ack = Effect.promise(() =>
        ackTurn().then(() => {
          framesInFlight -= 1;
          return session
            .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
            .catch(constVoid);
        }),
      );
      liveFrameGeneration += 1;
      // Set before the duplicate return: Chromium may drop the changed frame behind a duplicate.
      if (hadInFlight) mayHaveDropped = true;
      if (isDuplicateFrame(data)) {
        runFork(ack);
        if (!motion || settleTimer === null) scheduleSettle();
        return;
      }
      const arrivedAt = Date.now();
      recentFrames.push(arrivedAt);
      while (recentFrames[0]! < arrivedAt - SCREENCAST_MOTION_WINDOW_MS) recentFrames.shift();
      if (!motion && recentFrames.length >= SCREENCAST_MOTION_FRAMES) {
        motion = true;
        void startScreencast(0.5);
      } else if (
        motion &&
        recentFrames.length <= 2 &&
        arrivedAt - viewer.scrolledAt > SCREENCAST_SETTLE_MS
      ) {
        motion = false;
        // The arriving frame is still downscaled; ensure settle sends a crisp still if idle.
        mayHaveDropped = true;
        recentFrames.length = 0;
        void startScreencast(1);
      }
      if (pushFrame(data, ack) === "dropped") mayHaveDropped = true;
      scheduleSettle();
    });
    void broadcastViewport(tab).catch(constVoid);
    if (!streamPaused) {
      // A hidden desktop page can stall capture; it must not hold the viewer's WebSocket handshake.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const generationBeforeStart = liveFrameGeneration;
          yield* Effect.promise(() => startScreencast(1));
          // An idle page does not repaint for a new screencast, so the viewer
          // starts from a still unless a live frame beat it.
          if (!viewerClosed && !streamPaused && liveFrameGeneration === generationBeforeStart) {
            yield* Effect.promise(() => pushStill(false));
          }
        }),
      );
    }
    const setPaused: ServerBrowserViewer["setPaused"] = Effect.fn("ServerBrowser.setPaused")(
      (paused: boolean) =>
        Effect.promise(async () => {
          if (viewerClosed || streamPaused === paused) return;
          streamPaused = paused;
          viewer.paused = paused;
          streamGeneration += 1;
          const currentStreamGeneration = streamGeneration;
          if (paused) {
            if (settleTimer !== null) {
              clearTimeout(settleTimer);
              settleTimer = null;
            }
            motion = false;
            mayHaveDropped = false;
            recentFrames.length = 0;
            screencastScale = 1;
            lastFrameData = null;
            const stopping = viewer.pause();
            const releasing =
              tab.control.controller === viewer.id
                ? tab.control
                    .human(viewer.id, () => releaseViewerInput(viewer, session))
                    .catch(constVoid)
                : Promise.resolve();
            await Promise.all([stopping, releasing]);
            return;
          }
          lastFrameData = null;
          const generationBeforeStart = liveFrameGeneration;
          await startScreencast(1);
          if (
            !viewerClosed &&
            !streamPaused &&
            streamGeneration === currentStreamGeneration &&
            liveFrameGeneration === generationBeforeStart
          ) {
            void pushStill(false);
          }
        }),
    );
    const setFrameCap: ServerBrowserViewer["setFrameCap"] = Effect.fn("ServerBrowser.setFrameCap")(
      (nextWidth: number, nextHeight: number) =>
        Effect.promise(async () => {
          nextWidth = Math.max(1, Math.round(nextWidth));
          nextHeight = Math.max(1, Math.round(nextHeight));
          if (viewerClosed || (nextWidth === maxWidth && nextHeight === maxHeight)) return;
          maxWidth = nextWidth;
          maxHeight = nextHeight;
          if (streamPaused) return;
          const currentStreamGeneration = streamGeneration;
          const generationBeforeStart = liveFrameGeneration;
          await startScreencast(screencastScale);
          if (
            !viewerClosed &&
            !streamPaused &&
            streamGeneration === currentStreamGeneration &&
            liveFrameGeneration === generationBeforeStart
          ) {
            void pushStill(false);
          }
        }),
    );
    return {
      output,
      setPaused,
      setFrameCap,
      input: (raw: unknown) =>
        Effect.promise(async () => {
          if (!viewer.canOperate) return;
          const message = asRecord(raw);
          if (!message) return;
          try {
            if (message.type === "takeControl") {
              const taking = tab.control.take(viewer.id);
              if (tab.control.agentId !== null && tab.control.controller === viewer.id) {
                humanTakenTabs.add(tabKey(tab.threadId, tab.tabId));
              }
              broadcastControl(tab);
              await taking;
              pushFileChooser(tab);
            } else if (message.type === "releaseControl") {
              const releasing = tab.control.release(viewer.id, async () => {
                await releaseViewerInput(viewer, session);
                viewer.requestedSize = null;
                // The released viewer's size no longer applies to a hidden desktop tab.
                if (tab.desktop && !tab.closing) await applySetting(tab, tab.setting);
              });
              broadcastControl(tab);
              await releasing;
            } else if (
              message.type === "dialog" &&
              tab.control.controller === viewer.id &&
              typeof message.accept === "boolean"
            ) {
              await resolveDialog(tab, {
                accept: message.accept,
                ...(typeof message.promptText === "string"
                  ? { promptText: message.promptText }
                  : {}),
                ...(typeof message.authChallengeId === "string"
                  ? { authChallengeId: message.authChallengeId }
                  : {}),
                ...(typeof message.username === "string" ? { username: message.username } : {}),
                ...(typeof message.password === "string" ? { password: message.password } : {}),
              });
            } else {
              const dispatch = async (input: Record<string, unknown>) => {
                await dispatchViewerInput(tab, session, viewer, input);
              };
              if (
                message.type === "mouse" &&
                message.action === "move" &&
                message.button === "none" &&
                message.buttons === 0
              ) {
                await tab.control.humanLatest(
                  viewer.id,
                  `hover:${modifiersOf(message)}`,
                  message,
                  dispatch,
                );
              } else if (message.type === "wheel") {
                // A reversal stays separate so scrolling clamped at an edge behaves as if unmerged.
                await tab.control.humanLatest(
                  viewer.id,
                  `wheel:${num(message.x)}:${num(message.y)}:${modifiersOf(message)}:${Math.sign(num(message.deltaX))}:${Math.sign(num(message.deltaY))}`,
                  message,
                  dispatch,
                  (waiting, next) => ({
                    ...next,
                    deltaX: num(waiting.deltaX) + num(next.deltaX),
                    deltaY: num(waiting.deltaY) + num(next.deltaY),
                  }),
                );
              } else {
                const copyRead = await tab.control.human(viewer.id, () =>
                  dispatchViewerInput(tab, session, viewer, message),
                );
                await copyRead?.();
              }
            }
          } catch {
            broadcastControl(tab);
          }
        }),
    } satisfies ServerBrowserViewer;
  });

  // Subscribe before forking: a forked stream subscribes only once it runs, so a tab opened
  // right after startup would publish its `opened` event to no one and never load.
  const managerEvents = yield* manager.subscribeEvents;
  yield* Stream.fromSubscription(managerEvents).pipe(
    Stream.runForEach(mirrorManagerEvent),
    Effect.forkScoped,
  );
  if (
    !PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment) &&
    (yield* PreviewBrowserHost.sandboxBlocked)
  ) {
    yield* Effect.logWarning(
      `This host blocks the sandbox T3's browser runs in, so browser tabs and HTML previews will not start. Run \`${setupCommand}\` once to allow it.`,
    );
  }

  yield* desktopChannel.detached.pipe(
    Stream.runForEach((key) =>
      Effect.sync(() => {
        const tab = tabs.get(tabKey(key.threadId, key.tabId));
        if (tab?.desktop) dropTab(tab, false);
      }),
    ),
    Effect.forkScoped,
  );
  // The desktop keeps the tabs an agent uses focused until its turn ends, not just per command.
  yield* Stream.fromSubscription(agentTurns).pipe(
    Stream.runForEach(({ threadId, active }) =>
      (active
        ? FiberMap.remove(agentTabRetirements, threadId)
        : FiberMap.run(
            agentTabRetirements,
            threadId,
            Effect.sleep(AGENT_TAB_CLOSE_DELAY).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  const { sessions } = yield* manager.list({ threadId });
                  if (yield* agentActivity.active(threadId)) return;
                  for (const session of sessions) {
                    if (
                      session.automationOwner === undefined ||
                      session.backendKind === "extension" ||
                      isHumanTab(session)
                    )
                      continue;
                    const tab = tabs.get(tabKey(threadId, session.tabId));
                    if (tab) {
                      if (isRetirableAgentTab(tab)) dropTab(tab, true);
                    } else {
                      runFork(
                        manager.close({ threadId, tabId: session.tabId }).pipe(Effect.ignore),
                      );
                    }
                  }
                }),
              ),
              Effect.ignore,
            ),
          )
      ).pipe(
        Effect.andThen(desktopChannel.turn(threadId, active)),
        Effect.andThen(webExtension.notifyTurn(threadId, active)),
      ),
    ),
    Effect.forkScoped,
  );
  // Reconnect returned pages immediately so all clients keep receiving URL and title changes.
  yield* desktopChannel.attached.pipe(
    Stream.runForEach((key) =>
      Effect.gen(function* () {
        if (tabs.has(tabKey(key.threadId, key.tabId))) return;
        const { sessions } = yield* manager.list({ threadId: ThreadId.make(key.threadId) });
        const snapshot = sessions.find(
          (session) =>
            session.tabId === key.tabId &&
            session.runtime === "server" &&
            session.backendKind !== "extension",
        );
        if (snapshot) yield* Effect.promise(() => ensureTab(snapshot).catch(constVoid));
      }).pipe(Effect.ignore),
    ),
    Effect.forkScoped,
  );
  yield* Effect.sync(closeIdleAgentTabs).pipe(
    Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)),
    Effect.forkScoped,
  );
  const environmentId = yield* environment.getEnvironmentId;
  const hostSession = broker
    .connect(
      {
        clientId: SERVER_HOST_CLIENT_ID,
        environmentId,
        supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
      },
      { preferred: true },
    )
    .pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.runForEach((event) => {
            if (event.type === "connected") {
              hostConnectionId = event.connectionId;
              return Effect.sync(reportLiveTabs);
            }
            return handleRequest(event.connectionId, event.request).pipe(
              Effect.forkScoped,
              Effect.asVoid,
            );
          }),
        ),
      ),
    );
  // The broker disconnects timed-out hosts, including slow first installs. Reconnect.
  yield* hostSession.pipe(
    Effect.exit,
    Effect.andThen(Effect.sleep(HOST_RECONNECT_DELAY)),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await contexts.close();
    }),
  );

  const clearProfile = (profileId: string) =>
    Effect.tryPromise({
      try: () => contexts.clearProfile(profileId),
      catch: (cause) => new PreviewClearProfileError({ profileId, cause }),
    });

  const openPrivateTab = Effect.fn("ServerBrowser.openPrivateTab")(
    function* (url: string, sessionId: string, persistentProfileId?: string) {
      const threadId = ThreadId.make(`${PRIVATE_BROWSER_THREAD_PREFIX}${NodeCrypto.randomUUID()}`);
      const directory = yield* Context.get(
        fileServices,
        FileSystem.FileSystem,
      ).makeTempDirectoryScoped({ prefix: "t3-browser-login-" });
      const { context, port } = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            persistentProfileId === undefined
              ? contexts.openDebugContext(directory)
              : contexts.withContext(persistentProfileId, undefined, async (context) => ({
                  context,
                  port: 0,
                })),
          catch: (cause) => new ServerBrowserLaunchError({ cause }),
        }),
        ({ context }) =>
          persistentProfileId === undefined
            ? Effect.promise(() => context.close().catch(constVoid))
            : Effect.void,
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => privateSessions.set(threadId, { sessionId, context })),
        () =>
          Effect.sync(() => {
            privateSessions.delete(threadId);
          }),
      );
      yield* Effect.addFinalizer(() => manager.close({ threadId }).pipe(Effect.ignore));
      const page = yield* Effect.tryPromise({
        try: async () =>
          persistentProfileId === undefined
            ? (context.pages()[0] ?? context.newPage())
            : context.newPage(),
        catch: (cause) => new ServerBrowserLaunchError({ cause }),
      });
      const tab = yield* openTab({
        threadId,
        url,
        runtime: "server",
        reveal: false,
        beforePublish: (snapshot) => adoptedPages.set(tabKey(threadId, snapshot.tabId), { page }),
      });
      return { threadId, tabId: tab.tabId, port };
    },
    Effect.mapError((cause) => new ServerBrowserLaunchError({ cause })),
  );

  // Refresh before reading so a browser started with remote debugging shows up without a restart.
  const listBackends: ServerBrowser["Service"]["listBackends"] = Effect.fn(
    "ServerBrowser.listBackends",
  )(function* () {
    yield* externalChromium.refresh.pipe(Effect.ignore);
    const base = yield* webExtension.listBackends;
    const external = yield* externalChromium.summaries;
    const externalById = new Map(external.map((backend) => [backend.id, backend]));
    const merged = base.backends.map((backend) => {
      const detail = externalById.get(backend.id);
      return detail === undefined ? backend : { ...backend, ...detail };
    });
    for (const backend of external) {
      if (!merged.some((candidate) => candidate.id === backend.id)) merged.push(backend);
    }
    return { backends: merged, defaultBackendId: base.defaultBackendId };
  });

  const probeChromiumCdp: ServerBrowser["Service"]["probeChromiumCdp"] = (endpoint) =>
    externalChromium.probeEndpoint(endpoint);

  const cookieReader = yield* BrowserCookieReader;
  const readPlaywrightCookies = Effect.fn("ServerBrowser.readPlaywrightCookies")(function* (
    urls: ReadonlyArray<string>,
    profileId?: string,
  ) {
    if (urls.length === 0) return {};
    const effectiveProfileId = profileId ?? DEFAULT_BROWSER_PROFILE_ID;
    if (effectiveProfileId === INCOGNITO_BROWSER_PROFILE_ID) return {};
    const installed = yield* previewBrowser.installed;
    if (Option.isNone(installed)) return {};
    const hasProfile = yield* Effect.promise(() => contexts.hasProfile(effectiveProfileId)).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!hasProfile) return {};
    return yield* Effect.tryPromise({
      try: () =>
        contexts.withContext(effectiveProfileId, undefined, async (context) => {
          const result: Record<string, string> = {};
          for (const rawUrl of urls) {
            const parsed = URL.parse(rawUrl);
            if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) continue;
            const entries = await context.cookies([parsed.href]).catch(() => []);
            const header = formatCookieHeader(entries);
            if (header.length > 0) result[rawUrl] = header;
          }
          return result;
        }),
      catch: () => ({}),
    }).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map((value) => Option.getOrElse(value, () => ({}))),
      Effect.orElseSucceed(() => ({})),
    );
  });
  yield* Effect.acquireRelease(cookieReader.registerFallback(readPlaywrightCookies), () =>
    cookieReader.registerFallback(null),
  );

  return ServerBrowser.of({
    attachViewer,
    clearProfile,
    openPrivateTab,
    profileReporter,
    openDownload,
    answerFileChooser,
    resolveHandoff,
    listBackends,
    probeChromiumCdp,
  });
});

export const layer = Layer.effect(ServerBrowser, make);
