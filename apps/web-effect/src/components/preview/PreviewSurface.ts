import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Renderer from "effect/ui/Renderer";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import {
  previewStreamControlLabel,
  previewStreamDownloadUrl,
  previewStreamHostSetupMessage,
  uploadPreviewStreamFiles,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import {
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  PREVIEW_VIEWPORT_MAX_DIMENSION,
  PREVIEW_VIEWPORT_MIN_DIMENSION,
  PREVIEW_ZOOM_LEVELS,
  DiscoveredLocalServer,
  PreviewAppearancePreference,
  PreviewSessionSnapshot,
  type PreviewViewportSetting,
  type PreviewZoomFactor,
} from "@t3tools/contracts/preview";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { PREVIEW_VIEWPORT_PRESETS } from "@t3tools/shared/previewViewport";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { resolveHandledCommand, shortcutLabelForCommand } from "../../lib/keybindings.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  EllipsisVertical,
  ExternalLink,
  Link2,
  Minus,
  MousePointerClick,
  PictureInPicture2,
  Plus,
  RefreshCw,
  RotateCcw,
  Unlink2,
} from "lucide";

import {
  badgeClass,
  Button,
  CodeBlock,
  Empty,
  LinkButton,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Input,
  NativeSelect,
  Toast,
} from "../../ui/index.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { Icons } from "../Icons.ts";
import * as DesktopPreviewHost from "../../services/desktop/DesktopPreviewHost.ts";
import { hostsNatively } from "../../services/desktop/DesktopPreviewHost.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { HostedBrowserEvent, HostedBrowserPage } from "../desktop/preview/hostedBrowserPage.ts";
import { makeAnnotationVoice } from "../desktop/speech/annotationVoice.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips, WithTooltip } from "../panel/chrome.ts";
import { PanelIcons } from "../panel/panelIcons.ts";
import { FindBar } from "../FindBar.ts";
import { CopyText, CopyTextReportingFailure } from "../panel/clipboard.ts";
import { BrowserAction } from "../../domain/preview.ts";
import {
  FileChooser,
  ServerBrowserCommand,
  ServerBrowserEvent,
  StreamServerBrowser,
} from "./serverBrowser.ts";
import {
  browserHistoryKey,
  recentEntries,
  recordsHistory,
  StampVisit,
  StoredBrowserHistory,
} from "./browserHistory.ts";
import {
  BrowserFavicons,
  CapturedFavicon,
  faviconFor,
  recordFavicon,
  saveFavicons,
  StampFavicon,
} from "./browserFavicons.ts";
import { PreviewEmptyState } from "./PreviewEmptyState.ts";
import { sortPreviewServers } from "./previewServers.ts";
import { PreviewFileNotShown, PreviewUnreachable } from "./PreviewUnreachable.ts";
import { PreviewComposerInbox } from "./PreviewComposerInbox.ts";
import {
  previewAnnotationContextRecord,
  previewAnnotationScreenshot,
} from "./previewAnnotation.ts";
import { resolveAddressBar, snapshotTitle, snapshotUrl } from "./previewUrl.ts";
import {
  draftSize,
  editMatches,
  effectiveViewport,
  hostedViewportRect,
  keyboardResize,
  lockedViewportAspectRatio,
  ResizeDirection,
  SizeDraft,
  typedDimension,
  VIEWPORT_RESIZE_RAIL,
  ViewportEdit,
  viewportSettingKey,
} from "./browserViewport.ts";
import {
  MeasurePageArea,
  ViewportDragEvent,
  ViewportResizeHandles,
} from "./ViewportResizeHandles.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

/** The fields that ask the page for `action`; its mount runs it once and reports `HandledCommand`. */
const command = (model: { readonly commandSeq: number }, action: BrowserAction) => ({
  commandSeq: model.commandSeq + 1,
  command: { seq: model.commandSeq + 1, action },
});

export const PreviewSurfaceProps = Schema.Struct({
  threadId: ThreadId,
  /** The app's `preview.find` (shortcut or palette) for this tab; answered by HandledFindRequest. */
  findRequest: Schema.optional(Schema.NullOr(Schema.Number)),
  snapshot: PreviewSessionSnapshot,
  /** The user's keymap, which the preview's own shortcuts follow. */
  keybindings: ResolvedKeybindingsConfig,
  /** apps/web's history project key: the project group whose browser history this tab uses. */
  historyProjectKey: Schema.optional(Schema.String),
  /** The thread's scoped key (`environmentId:threadId`), which apps/web files under its project. */
  historyThreadKey: Schema.optional(Schema.String),
  /** The thread's project (`env:projectId`), under which captured favicons are kept. */
  faviconProjectKey: Schema.optional(Schema.String),
  /** The host this device reaches the thread's environment at; null while not connected. */
  environmentHostname: Schema.optional(Schema.NullOr(Schema.String)),
  /** The project scripts' `previewUrl`s, whose live servers a blank tab lists first. */
  configuredUrls: Schema.optional(Schema.Array(Schema.String)),
  /** Another tab of this thread the panel shows is headless where this one is not, or the reverse. */
  otherHeadlessTab: Schema.optional(Schema.Boolean),
});
export type PreviewSurfaceProps = typeof PreviewSurfaceProps.Type;

const PREVIEW_SHORTCUTS: ReadonlySet<string> = new Set([
  "preview.find",
  "preview.refresh",
  "preview.zoomIn",
  "preview.zoomOut",
  "preview.resetZoom",
  "preview.focusUrl",
]);

const UrlRef = Html.ref("PreviewSurfaceUrl", "input");

/** What a preview shortcut, typed here or forwarded by the desktop, does to this surface. */
const previewCommandMessage = (command: string): PreviewSurfaceMessage | undefined => {
  switch (command) {
    case "preview.refresh":
      return PreviewSurfaceMessage.PressedReload();
    case "preview.zoomIn":
      return PreviewSurfaceMessage.PickedMoreItem({ value: "zoom-in" });
    case "preview.zoomOut":
      return PreviewSurfaceMessage.PickedMoreItem({ value: "zoom-out" });
    case "preview.resetZoom":
      return PreviewSurfaceMessage.PickedMoreItem({ value: "zoom-reset" });
    case "preview.focusUrl":
      return PreviewSurfaceMessage.PressedFocusUrl();
    case "preview.find":
      return PreviewSurfaceMessage.PressedFind();
    default:
      return undefined;
  }
};

// Find on page is Chromium's, so only a tab the desktop draws in its own webview has it.
const FindInPage = Command.make(
  "t3/PreviewFindInPage",
  {
    args: {
      tabId: Schema.String,
      text: Schema.String,
      forward: Schema.Boolean,
      newSession: Schema.Boolean,
    },
  },
  ({ tabId, text, forward, newSession }) =>
    Effect.promise(() =>
      (
        desktopBridge?.preview?.findInPage(tabId, text, { forward, newSession }) ??
        Promise.resolve()
      ).catch(() => undefined),
    ).pipe(Effect.as(Component.noop)),
);

const StopFindInPage = Command.make(
  "t3/PreviewStopFindInPage",
  { args: { tabId: Schema.String } },
  ({ tabId }) =>
    Effect.promise(() =>
      (desktopBridge?.preview?.stopFindInPage(tabId) ?? Promise.resolve()).catch(() => undefined),
    ).pipe(Effect.as(Component.noop)),
);

/** apps/web's preview.focusUrl: the address with its text selected, ready to replace. */
const FocusUrl = Command.make("t3/PreviewFocusUrl", { args: {} }, () =>
  Effect.gen(function* () {
    const refs = yield* Renderer.Refs;
    const node = yield* refs.lookup(UrlRef);
    // TestHost nodes are not DOM elements.
    if (Option.isSome(node) && typeof node.value.select === "function") {
      node.value.focus();
      node.value.select();
    }
    return Component.noop;
  }),
);

const Control = Schema.Struct({
  canOperate: Schema.Boolean,
  controller: Schema.Literals(["agent", "you", "another-viewer", "unclaimed"]),
  dialog: Schema.NullOr(
    Schema.Struct({
      dialogId: Schema.optionalKey(Schema.String),
      type: Schema.String,
      message: Schema.String,
      defaultValue: Schema.String,
    }),
  ),
});

const CaptureKind = Schema.Literals(["screenshot", "recording"]);

const SavedArtifact = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  /** A recording past the usual cap keeps the recorder's bytes, so a chat can upload them. */
  blob: Schema.optional(Schema.instanceOf(Blob)),
});
type SavedArtifact = typeof SavedArtifact.Type;

const AttachFailure = UiSchema.TaggedEnum({
  WrongChat: {},
  Unsupported: {},
  TooLarge: { name: Schema.String, maxBytes: Schema.Number },
  Failed: { message: Schema.String },
});

export const PreviewSurfaceModel = Schema.Struct({
  /** apps/web's PreviewFindBar: a new `request` refocuses it; counts are Chromium's. */
  find: Schema.NullOr(
    Schema.Struct({
      request: Schema.Number,
      query: Schema.String,
      active: Schema.Number,
      matches: Schema.Number,
      counted: Schema.Boolean,
    }),
  ),
  /** The URL field while it has focus, as apps/web's draft; null shows the page's own URL. */
  urlDraft: Schema.NullOr(Schema.String),
  /** apps/web's Details toggle on the "can't be reached" page. */
  errorDetails: Schema.Boolean,
  /** The chrome's ask of the page, until its mount reports it handled. */
  command: Schema.NullOr(ServerBrowserCommand),
  /** The last `seq` given to a command. */
  commandSeq: Schema.Number,
  control: Schema.NullOr(Control),
  hostSetup: Schema.NullOr(
    Schema.Struct({ need: Schema.Literals(["sandbox", "libraries"]), command: Schema.String }),
  ),
  refused: Schema.Boolean,
  /** Why the server's browser cannot start, until Try again. */
  unavailable: Schema.NullOr(Schema.String),
  /** Bumped by Try again; a new key reconnects the stream. */
  attempt: Schema.Number,
  deviceToolbarOpen: Schema.Boolean,
  /** apps/web's useBrowserViewportResize: a resize shown until the server takes it. */
  viewportEdit: Schema.NullOr(ViewportEdit),
  /** Bumped by each edit and commit; a commit that settles clears only its own edit. */
  editVersion: Schema.Number,
  /** Viewports sent and not yet settled, whose acknowledgement keeps a newer edit. */
  inFlightViewports: Schema.Array(Schema.String),
  /** Arrow-key resizes wait for a pause before they are sent. */
  keyboardResizePending: Schema.Boolean,
  /** The device toolbar's size fields while they differ from the viewport. */
  sizeDraft: Schema.NullOr(SizeDraft),
  /** The locked aspect ratio, as chosen; null while unlocked. */
  aspectRatio: Schema.NullOr(Schema.Number),
  /** The page area's size, which places a desktop page and its resize handles. */
  pageArea: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
  moreMenuOpen: Schema.Boolean,
  appearanceMenuOpen: Schema.Boolean,
  promptText: Schema.String,
  notice: Schema.NullOr(Schema.String),
  download: Schema.NullOr(Schema.Struct({ fileName: Schema.String, url: Schema.String })),
  error: Schema.NullOr(Schema.String),
  /** Live local servers a blank page offers to open, as apps/web's empty browser tab. */
  servers: Schema.Array(DiscoveredLocalServer),
  /** Whether the desktop app draws this environment's tabs in its own webviews; null until known. */
  desktopHosted: Schema.NullOr(Schema.Boolean),
  /** The desktop app, whose own tabs keep cookies apart from a server's under one profile name. */
  desktop: Schema.Boolean,
  /** The environment's label when it is not this app's own, and its machine kind. */
  place: Schema.Struct({ label: Schema.NullOr(Schema.String), machine: EnvironmentMachineKind }),
  tooltip: OpenTooltip,
  /** The page's file picker, which this viewer answers while it has control. */
  fileChooser: Schema.NullOr(FileChooser),
  /** The chooser whose files are uploading, by its upload URL; the picker stays until it lands. */
  uploadingChooser: Schema.NullOr(Schema.String),
  /** apps/web's annotation mode, while the page draws its picker. */
  picking: Schema.Boolean,
  /** What the last annotation left to say; it reached the composer otherwise. */
  pickOutcome: Schema.NullOr(Schema.Literals(["cropDropped", "noComposer"])),
  recording: Schema.Boolean,
  /** The desktop's webview has a page in it, which annotating and capturing need. */
  pageAttached: Schema.Boolean,
  /** apps/web's saved-capture toast, inline: the file, and what attaching it did. */
  capture: Schema.NullOr(
    Schema.Struct({
      kind: CaptureKind,
      artifact: SavedArtifact,
      attaching: Schema.Boolean,
      pathCopied: Schema.Boolean,
      attachFailure: Schema.NullOr(AttachFailure),
    }),
  ),
});
export type PreviewSurfaceModel = typeof PreviewSurfaceModel.Type;

export const PreviewSurfaceMessage = UiSchema.TaggedEnum({
  /** The desktop captured the page's favicon. */
  CapturedFavicon: { favicon: CapturedFavicon },
  StampedFavicon: { favicon: CapturedFavicon, now: Schema.Number },
  UpdatedUrl: { value: Schema.String },
  SubmittedUrl: {},
  PressedUrlKey: { key: Schema.String },
  FocusedUrl: {},
  BlurredUrl: {},
  StampedVisit: { url: Schema.String, at: Schema.Number },
  PressedRemoveRecent: { url: Schema.String },
  ToggledErrorDetails: {},
  PressedDownloadFile: { id: Schema.String, fileName: Schema.String },
  PressedBack: {},
  PressedForward: {},
  PressedReload: {},
  PressedFocusUrl: {},
  PressedFind: {},
  ReceivedFindRequest: { seq: Schema.Number },
  ChangedFindQuery: { value: Schema.String },
  PressedFindStep: { forward: Schema.Boolean },
  ClosedFind: {},
  ReceivedFindResult: { active: Schema.Number, matches: Schema.Number },
  PressedStop: {},
  PressedToggleControl: {},
  ToggledDeviceToolbar: {},
  PickedPreset: { value: Schema.String },
  PressedRotate: {},
  UpdatedViewportSize: { axis: Schema.Literals(["width", "height"]), value: Schema.String },
  SubmittedViewportSize: {},
  LeftDeviceToolbar: {},
  PressedAspectLock: {},
  PressedResizeKey: { direction: ResizeDirection, key: Schema.String, shift: Schema.Boolean },
  ElapsedResizeKeys: {},
  DraggedViewport: { direction: ResizeDirection, event: ViewportDragEvent },
  SettledViewportCommit: {
    key: Schema.String,
    version: Schema.Number,
    failure: Schema.NullOr(Schema.String),
  },
  MeasuredPageArea: { width: Schema.Number, height: Schema.Number },
  OpenedMoreMenu: {},
  DismissedMoreMenu: {},
  OpenedAppearanceMenu: {},
  DismissedAppearanceMenu: {},
  PickedMoreItem: { value: Schema.String },
  UpdatedPrompt: { value: Schema.String },
  PressedAnswerDialog: { accept: Schema.Boolean },
  PressedChooseFiles: {},
  PickedChooserFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  PressedCancelChooser: {},
  SettledChooserUpload: { uploadUrl: Schema.String, failure: Schema.NullOr(Schema.String) },
  ReportedBrowser: { event: ServerBrowserEvent },
  PressedTryAgain: {},
  PressedSaveDownload: {},
  PressedFloat: {},
  FailedPreviewCommand: { message: Schema.String },
  HandledBrowserCommand: { seq: Schema.Number },
  FailedBrowserCommand: { seq: Schema.Number, message: Schema.String },
  ReceivedServers: { servers: Schema.Array(DiscoveredLocalServer) },
  ReceivedDesktopHosted: { hosted: Schema.Boolean, desktop: Schema.Boolean },
  ReceivedPlace: { label: Schema.NullOr(Schema.String), machine: EnvironmentMachineKind },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  PressedServer: { url: Schema.String },
  PressedPick: {},
  FinishedPick: { outcome: Schema.Literals(["done", "cancelled", "cropDropped", "noComposer"]) },
  FailedPick: { message: Schema.String },
  PressedCapture: { record: Schema.Boolean },
  SavedCapture: { kind: CaptureKind, artifact: SavedArtifact },
  FailedCapture: {
    step: Schema.Literals(["screenshot", "startRecording", "stopRecording"]),
    message: Schema.String,
  },
  ReceivedRecording: { recording: Schema.Boolean },
  ReceivedPageAttached: { attached: Schema.Boolean },
  PressedAttachCapture: {},
  AttachedCapture: { failure: Schema.NullOr(AttachFailure) },
  PressedCopyCapturePath: {},
  /** The copy's outcome: null once copied, else the sentence saying why it was refused. */
  CopiedCapturePath: { failure: Schema.NullOr(Schema.String) },
  ElapsedPathCopied: {},
  PressedRevealCapture: {},
  DismissedCapture: {},
});
export type PreviewSurfaceMessage = typeof PreviewSurfaceMessage.Type;

export const PreviewSurfaceEvents = UiSchema.TaggedEnum({
  /** The page opened a popup, which the server runs as another tab. */
  RequestedShowTab: { tabId: Schema.String },
  /** Floats this tab over the chat; the thread view hosts the mini player. */
  RequestedFloat: { tabId: Schema.String },
  HandledFindRequest: { seq: Schema.Number },
});
export type PreviewSurfaceEvents = typeof PreviewSurfaceEvents.Type;

const AdjustRequest = Schema.Struct({
  zoomFactor: Schema.optionalKey(Schema.Literals(PREVIEW_ZOOM_LEVELS)),
  colorScheme: Schema.optionalKey(PreviewAppearancePreference),
  hardReload: Schema.optionalKey(Schema.Boolean),
  clear: Schema.optionalKey(Schema.Literals(["cookies", "cache"])),
});

class AdjustPreview extends Command.Service<AdjustPreview>()("t3/preview/AdjustPreview", {
  args: {
    threadId: ThreadId,
    tabId: Schema.String,
    adjust: AdjustRequest,
    viewport: Schema.NullOr(Schema.Unknown),
  },
  success: Schema.Union([PreviewSurfaceMessage, Component.Noop]),
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, tabId, adjust, viewport }) =>
        (viewport !== null
          ? preview.resize({ threadId, tabId, viewport: viewport as PreviewViewportSetting })
          : preview.adjust({ threadId, tabId, ...adjust })
        ).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              PreviewSurfaceMessage.FailedPreviewCommand({
                message: PreviewApi.previewErrorText(error),
              }),
          }),
        );
    }),
  );
}

const zoomStep = (current: PreviewZoomFactor, direction: 1 | -1): PreviewZoomFactor => {
  const index = PREVIEW_ZOOM_LEVELS.indexOf(current);
  const next =
    PREVIEW_ZOOM_LEVELS[Math.min(PREVIEW_ZOOM_LEVELS.length - 1, Math.max(0, index + direction))];
  return next ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
};

const presetValue = (viewport: PreviewViewportSetting | undefined) =>
  viewport === undefined || viewport._tag === "fill"
    ? "responsive"
    : viewport._tag === "preset"
      ? viewport.presetId
      : "custom";

const clampDimension = (value: number) =>
  Math.min(
    PREVIEW_VIEWPORT_MAX_DIMENSION,
    Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, Math.round(value)),
  );

const liveUrl = (snapshot: PreviewSessionSnapshot) => {
  const url = snapshotUrl(snapshot);
  return url === "about:blank" ? "" : url;
};

/** Records a visit unless the tab is incognito, as apps/web's isHistoryProfile. */
const stampVisit = (snapshot: PreviewSessionSnapshot, url: string) =>
  recordsHistory(snapshot.profileId)
    ? [
        StampVisit.make({ url }).pipe(
          Command.map((visit) => PreviewSurfaceMessage.StampedVisit(visit)),
        ),
      ]
    : [];

/** apps/web's browserDefaults.profileId: the default profile, never incognito. */
const defaultProfileId = (
  settings: ClientSettings | null,
  profiles: ReturnType<typeof resolveBrowserProfiles>,
) =>
  profiles.find(
    (profile) => profile.id === settings?.browserDefaultProfileId && profile.kind !== "incognito",
  )?.id ?? DEFAULT_BROWSER_PROFILE_ID;

export const PreviewSurfaceNoDeps = Html.component({
  name: "PreviewSurface",
  props: PreviewSurfaceProps,
  model: PreviewSurfaceModel,
  message: PreviewSurfaceMessage,
  events: PreviewSurfaceEvents,
  reads: {
    now: AppClock,
    i18n: I18n,
    favicons: BrowserFavicons,
    history: {
      provider: StoredBrowserHistory,
      select: (_model, props) =>
        browserHistoryKey(props.historyThreadKey ?? null, props.historyProjectKey),
    },
  },
  queries: {
    settings: { query: LiveClientSettings, args: () => ({}), restore: false },
  },
  restore: false,
}).make({
  init: ($) =>
    $.set({
      urlDraft: null,
      errorDetails: false,
      command: null,
      commandSeq: 0,
      control: null,
      hostSetup: null,
      refused: false,
      unavailable: null,
      attempt: 0,
      deviceToolbarOpen: false,
      viewportEdit: null,
      editVersion: 0,
      inFlightViewports: [],
      keyboardResizePending: false,
      sizeDraft: null,
      aspectRatio: null,
      pageArea: null,
      moreMenuOpen: false,
      appearanceMenuOpen: false,
      promptText: "",
      notice: null,
      download: null,
      error: null,
      servers: [],
      desktopHosted: null,
      desktop: false,
      place: { label: null, machine: "server" },
      find: null,
      tooltip: null,
      fileChooser: null,
      uploadingChooser: null,
      picking: false,
      pickOutcome: null,
      recording: false,
      pageAttached: false,
      capture: null,
    }),
  update: {
    CapturedFavicon: ($, { favicon }) =>
      $.run(
        StampFavicon.make({ favicon }).pipe(
          Command.map((stamped) => PreviewSurfaceMessage.StampedFavicon(stamped)),
        ),
      ),
    // apps/web's usePreviewBridge: each capture is kept for the thread's project.
    StampedFavicon: ($, { favicon, now }) => {
      const before = $.reads.favicons;
      const after = recordFavicon(
        before,
        $.props.threadId,
        $.props.faviconProjectKey ?? null,
        favicon,
        now,
        $.props.environmentHostname ?? null,
      );
      return after === before
        ? $
        : $.run(
            BrowserFavicons.set(after),
            ...(after.byKey === before.byKey ? [] : [saveFavicons(after)]),
          );
    },
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    UpdatedUrl: ($, { value }) => $.evolve({ urlDraft: value }),
    // apps/web's address bar: focus shows the live URL selected, ready to replace.
    FocusedUrl: ($) =>
      $.evolve({
        urlDraft: $.model.urlDraft ?? liveUrl($.props.snapshot),
      }).run(HtmlCommand.select(UrlRef, () => Component.noop)),
    BlurredUrl: ($) => $.evolve({ urlDraft: null }),
    SubmittedUrl: ($) => {
      const result = resolveAddressBar(
        $.model.urlDraft ?? "",
        Option.getOrNull(AsyncResult.value($.queries.settings)),
      );
      switch (result._tag) {
        case "Empty":
          return $;
        case "Invalid": {
          const m = messagesFor($.reads.i18n.locale);
          return $.send(
            Toast.Owner,
            Toast.add({
              id: "preview-address-invalid",
              variant: "error",
              title: m(msg("Could not open this address")),
              description: m(result.reason),
            }),
          );
        }
        case "Url":
          return $.evolve({
            urlDraft: null,
            ...command($.model, BrowserAction.Navigate({ url: result.url })),
          }).run(
            HtmlCommand.blur(UrlRef, () => Component.noop),
            ...stampVisit($.props.snapshot, result.url),
          );
      }
    },
    PressedUrlKey: ($, { key }) =>
      key === "Escape"
        ? $.evolve({ urlDraft: null }).run(HtmlCommand.blur(UrlRef, () => Component.noop))
        : $,
    StampedVisit: ($, { url, at }) =>
      $.run(
        StoredBrowserHistory.set(
          browserHistoryKey($.props.historyThreadKey ?? null, $.props.historyProjectKey),
          {
            _tag: "Visited",
            url,
            at,
          },
        ),
      ),
    PressedRemoveRecent: ($, { url }) =>
      $.run(
        StoredBrowserHistory.set(
          browserHistoryKey($.props.historyThreadKey ?? null, $.props.historyProjectKey),
          {
            _tag: "Removed",
            url,
          },
        ),
      ),
    ToggledErrorDetails: ($) => $.evolve({ errorDetails: !$.model.errorDetails }),
    PressedDownloadFile: ($, { id, fileName }) =>
      $.run(
        DownloadFile.make({
          threadId: $.props.threadId,
          tabId: $.props.snapshot.tabId,
          id,
          fileName,
        }),
      ),
    PressedBack: ($) =>
      $.evolve({
        ...command($.model, BrowserAction.History({ delta: -1 })),
      }),
    PressedForward: ($) => $.evolve({ ...command($.model, BrowserAction.History({ delta: 1 })) }),
    PressedReload: ($) =>
      $.evolve({
        errorDetails: false,
        ...command($.model, BrowserAction.Reload({ ignoreCache: false })),
      }),
    PressedStop: ($) => $.evolve({ ...command($.model, BrowserAction.StopLoading()) }),
    PressedToggleControl: ($) =>
      $.evolve({
        ...command(
          $.model,
          $.model.control?.controller === "you"
            ? BrowserAction.ReleaseControl()
            : BrowserAction.TakeControl(),
        ),
      }),
    ToggledDeviceToolbar: ($) => {
      const open = !$.model.deviceToolbarOpen;
      const step = $.evolve({ deviceToolbarOpen: open, sizeDraft: null, aspectRatio: null });
      // Closing the toolbar returns the page to the panel's size, as in apps/web.
      return open ? step : step.run(resizeCommand($.props, { _tag: "fill" }));
    },
    PickedPreset: ($, { value }) => {
      if (value === "responsive") {
        return $.evolve({ sizeDraft: null, aspectRatio: null }).run(
          resizeCommand($.props, { _tag: "fill" }),
        );
      }
      const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === value);
      // A locked ratio takes the preset's own.
      const locked = lockedRatio($.props, $.model);
      return preset
        ? $.evolve({
            sizeDraft: null,
            aspectRatio: locked === null ? null : preset.width / preset.height,
          }).run(
            resizeCommand($.props, {
              _tag: "preset",
              width: preset.width,
              height: preset.height,
              presetId: preset.id,
            }),
          )
        : $;
    },
    PressedRotate: ($) => {
      const viewport = shownViewport($.props, $.model);
      if (viewport === null) return $;
      // apps/web: typed sizes that apply are what turns.
      const locked = lockedRatio($.props, $.model);
      const typed = draftSize(viewport, $.model.sizeDraft, locked);
      const source =
        typed.valid && (typed.width !== viewport.width || typed.height !== viewport.height)
          ? ({ _tag: "freeform", width: typed.width, height: typed.height } as const)
          : viewport;
      return $.evolve({
        sizeDraft: null,
        aspectRatio: locked === null ? null : 1 / locked,
      }).run(
        resizeCommand($.props, {
          ...source,
          width: clampDimension(source.height),
          height: clampDimension(source.width),
        }),
      );
    },
    UpdatedViewportSize: ($, { axis, value }) => {
      const viewport = shownViewport($.props, $.model);
      if (viewport === null) return $;
      const locked = lockedRatio($.props, $.model);
      return $.evolve({
        aspectRatio: locked,
        sizeDraft: typedDimension(viewport, $.model.sizeDraft, axis, value, locked),
      });
    },
    SubmittedViewportSize: ($) => applySizeDraft($),
    // apps/web's toolbar blur: leaving it applies typed sizes, and an untouched field keeps the
    // viewport another client may have changed since.
    LeftDeviceToolbar: ($) => applySizeDraft($),
    PressedAspectLock: ($) => {
      const viewport = shownViewport($.props, $.model);
      if (viewport === null) return $;
      if (lockedRatio($.props, $.model) !== null) return $.evolve({ aspectRatio: null });
      const typed = draftSize(viewport, $.model.sizeDraft, null);
      if (!typed.valid) return $;
      const aspectRatio = typed.width / typed.height;
      // A typed size is applied with the lock; otherwise the lock would fall back to the old ratio.
      return typed.width === viewport.width && typed.height === viewport.height
        ? $.evolve({ aspectRatio })
        : commitViewportEdit(
            $,
            { width: typed.width, height: typed.height, direction: "east" },
            { sizeDraft: null, aspectRatio },
          );
    },
    PressedResizeKey: ($, { direction, key, shift }) => {
      const locked = lockedRatio($.props, $.model);
      const next = keyboardResize({
        viewport: $.props.snapshot.viewport ?? { _tag: "fill" },
        edit: $.model.viewportEdit,
        inFlight: $.model.inFlightViewports,
        direction,
        key,
        shift,
        aspectRatio: locked,
      });
      if (next === null) return $;
      // An in-flight commit settling must not clear this newer edit.
      return $.evolve({
        viewportEdit: next,
        editVersion: (version) => version + 1,
        keyboardResizePending: true,
        aspectRatio: locked,
      }).run(WaitResizeKeys.make({}));
    },
    ElapsedResizeKeys: ($) => {
      const edit = $.model.viewportEdit;
      const viewport = $.props.snapshot.viewport ?? { _tag: "fill" };
      if (!$.model.keyboardResizePending || edit === null || !editMatches(edit, viewport)) {
        return $.evolve({ keyboardResizePending: false });
      }
      return commitViewportEdit($, edit, { keyboardResizePending: false });
    },
    DraggedViewport: ($, { direction, event }) =>
      ViewportDragEvent.match(event, {
        Moved: ({ width, height }) =>
          $.evolve({
            viewportEdit: {
              width,
              height,
              sourceKey: viewportSettingKey($.props.snapshot.viewport ?? { _tag: "fill" }),
              // A commit still in flight from an earlier resize may land mid-drag.
              ackKeys: [...$.model.inFlightViewports],
              direction,
            },
            editVersion: (version) => version + 1,
            keyboardResizePending: false,
          }),
        Finished: () => {
          const edit = $.model.viewportEdit;
          const viewport = $.props.snapshot.viewport ?? { _tag: "fill" };
          if (
            edit === null ||
            viewport._tag === "fill" ||
            !editMatches(edit, viewport) ||
            (edit.width === viewport.width && edit.height === viewport.height)
          ) {
            return $.evolve({ viewportEdit: null });
          }
          return commitViewportEdit($, edit);
        },
        Cancelled: () => $.evolve({ viewportEdit: null, editVersion: (version) => version + 1 }),
      }),
    SettledViewportCommit: ($, { key, version, failure }) => {
      const index = $.model.inFlightViewports.indexOf(key);
      return $.evolve({
        inFlightViewports:
          index === -1 ? $.model.inFlightViewports : $.model.inFlightViewports.toSpliced(index, 1),
        ...($.model.editVersion === version ? { viewportEdit: null } : {}),
        ...(failure === null ? {} : { error: failure }),
      });
    },
    MeasuredPageArea: ($, size) => $.evolve({ pageArea: size }),
    PressedFocusUrl: ($) => $.run(FocusUrl.make({})),
    PressedFind: ($) => {
      if ($.model.desktopHosted !== true || !hostsNatively($.props.snapshot)) {
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "preview-find-unavailable",
            variant: "info",
            title: messagesFor($.reads.i18n.locale)(
              msg("Find on page isn't available for this page"),
            ),
          }),
        );
      }
      const find = $.model.find;
      return $.evolve({
        moreMenuOpen: false,
        find: {
          request: (find?.request ?? 0) + 1,
          query: find?.query ?? "",
          active: find?.active ?? 0,
          matches: find?.matches ?? 0,
          counted: find?.counted ?? false,
        },
      });
    },
    ReceivedFindRequest: ($, { seq }) => $.emit(PreviewSurfaceEvents.HandledFindRequest({ seq })),
    ChangedFindQuery: ($, { value }) => {
      const find = $.model.find;
      if (find === null) return $;
      const tabId = $.props.snapshot.tabId;
      return value.length === 0
        ? $.evolve({ find: { ...find, query: value, counted: false } }).run(
            StopFindInPage.make({ tabId }),
          )
        : $.evolve({ find: { ...find, query: value } }).run(
            FindInPage.make({ tabId, text: value, forward: true, newSession: true }),
          );
    },
    PressedFindStep: ($, { forward }) => {
      const find = $.model.find;
      if (find === null || find.query.length === 0) return $;
      return $.run(
        FindInPage.make({
          tabId: $.props.snapshot.tabId,
          text: find.query,
          forward,
          newSession: false,
        }),
      );
    },
    ClosedFind: ($) =>
      $.model.find === null
        ? $
        : $.evolve({ find: null }).run(StopFindInPage.make({ tabId: $.props.snapshot.tabId })),
    // Chromium reports -1 for a field an update leaves unchanged.
    ReceivedFindResult: ($, { active, matches }) => {
      const find = $.model.find;
      if (find === null) return $;
      return $.evolve({
        find: {
          ...find,
          active: active >= 0 ? active : find.active,
          matches: matches >= 0 ? matches : find.matches,
          counted: true,
        },
      });
    },
    OpenedMoreMenu: ($) => $.evolve({ moreMenuOpen: true }),
    DismissedMoreMenu: ($) => $.evolve({ moreMenuOpen: false, appearanceMenuOpen: false }),
    OpenedAppearanceMenu: ($) => $.evolve({ appearanceMenuOpen: true }),
    DismissedAppearanceMenu: ($) => $.evolve({ appearanceMenuOpen: false }),
    PickedMoreItem: ($, { value }) => {
      const zoom = $.props.snapshot.zoomFactor ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
      // The zoom row's buttons, and the shortcuts, leave the menu as it is.
      const zooming = value.startsWith("zoom-");
      if (value === "appearance") return $;
      const step = zooming ? $ : $.evolve({ moreMenuOpen: false, appearanceMenuOpen: false });
      const adjust = (request: typeof AdjustRequest.Type) =>
        step.run(
          AdjustPreview.make({
            threadId: $.props.threadId,
            tabId: $.props.snapshot.tabId,
            adjust: request,
            viewport: null,
          }),
        );
      switch (value) {
        case "hard-reload":
          // The desktop asks before leaving a page that blocks unload; the server asks only viewers.
          return $.model.desktopHosted === true && hostsNatively($.props.snapshot)
            ? step.evolve({ ...command($.model, BrowserAction.Reload({ ignoreCache: true })) })
            : adjust({ hardReload: true });
        case "zoom-in":
          return adjust({ zoomFactor: zoomStep(zoom, 1) });
        case "zoom-out":
          return adjust({ zoomFactor: zoomStep(zoom, -1) });
        case "zoom-reset":
          return adjust({ zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR });
        case "clear-cache":
          return adjust({ clear: "cache" });
        case "clear-cookies":
          return adjust({ clear: "cookies" });
        case "appearance:system":
        case "appearance:light":
        case "appearance:dark":
          return adjust({
            colorScheme: value.slice("appearance:".length) as "system" | "light" | "dark",
          });
        case "devtools":
          return step.run(
            OpenDevTools.make({ threadId: $.props.threadId, tabId: $.props.snapshot.tabId }),
          );
        case "device-toolbar":
          return step.evolve({ deviceToolbarOpen: !$.model.deviceToolbarOpen });
        default:
          return step;
      }
    },
    UpdatedPrompt: ($, { value }) => $.evolve({ promptText: value }),
    PressedAnswerDialog: ($, { accept }) =>
      $.evolve({
        ...command(
          $.model,
          BrowserAction.AnswerDialog({
            // The dialog the person saw: the server drops an answer once another has opened.
            dialogId: $.model.control?.dialog?.dialogId,
            accept,
            promptText: $.model.promptText,
          }),
        ),
      }),
    PressedChooseFiles: ($) => {
      const chooser = $.model.fileChooser;
      if (chooser === null || $.model.uploadingChooser === chooser.uploadUrl) return $;
      return $.run(
        HtmlFiles.pick(
          ({ files }) => PreviewSurfaceMessage.PickedChooserFiles({ files: [...files] }),
          {
            multiple: chooser.multiple,
            accept: chooser.accept
              .split(",")
              .map((type) => type.trim())
              .filter((type) => type.length > 0),
          },
        ),
      );
    },
    PickedChooserFiles: ($, { files }) => {
      const answer = files.length === 0 ? null : chooserAnswer($.model, files);
      return answer === null
        ? $
        : $.evolve({ uploadingChooser: answer.uploadUrl }).run(answer.command);
    },
    PressedCancelChooser: ($) => {
      const answer = chooserAnswer($.model, []);
      return answer === null
        ? $
        : $.evolve({ uploadingChooser: answer.uploadUrl }).run(answer.command);
    },
    // A rejected upload leaves the page's chooser open, so it stays offered until one succeeds.
    SettledChooserUpload: ($, { uploadUrl, failure }) => {
      const step = $.evolve({
        uploadingChooser: $.model.uploadingChooser === uploadUrl ? null : $.model.uploadingChooser,
        ...(failure === null && $.model.fileChooser?.uploadUrl === uploadUrl
          ? { fileChooser: null }
          : {}),
      });
      if (failure === null) return step;
      const m = messagesFor($.reads.i18n.locale);
      return step.send(
        Toast.Owner,
        Toast.add({
          id: "preview-file-chooser",
          variant: "error",
          title: m(msg("Could not send the files to the page")),
          ...(failure.length > 0 ? { description: failure } : {}),
        }),
      );
    },
    ReportedBrowser: ($, { event }) =>
      ServerBrowserEvent.match(event, {
        ChangedConnection: () => $.model,
        ChangedControl: (control) =>
          $.evolve({
            control,
            ...(control.dialog?.defaultValue !== $.model.control?.dialog?.defaultValue
              ? { promptText: control.dialog?.defaultValue ?? "" }
              : {}),
          }),
        LostControl: () => $.evolve({ control: null }),
        ChangedViewport: () => $.model,
        OpenedPopup: ({ tabId }) => $.emit(PreviewSurfaceEvents.RequestedShowTab({ tabId })),
        CopiedPageText: ({ text }) =>
          $.evolve({ notice: messagesFor($.reads.i18n.locale)(msg("The page copied text")) }).run(
            CopyText.make({ text }),
          ),
        Downloaded: (download) => $.evolve({ download }),
        ChangedFileChooser: ({ chooser }) => $.evolve({ fileChooser: chooser }),
        NeededHostSetup: (hostSetup) => $.evolve({ hostSetup }),
        BrowserUnavailable: ({ reason }) => $.evolve({ unavailable: reason }),
        RefusedAccess: () => $.evolve({ refused: true }),
        PaintedFirstFrame: () => $.model,
        HandledCommand: ({ seq }) =>
          $.model.command?.seq === seq ? $.evolve({ command: null }) : $.model,
      }),
    PressedTryAgain: ($) =>
      $.evolve({
        refused: false,
        hostSetup: null,
        unavailable: null,
        attempt: (n) => n + 1,
        control: null,
      }),
    PressedSaveDownload: ($) => {
      const download = $.model.download;
      if (download === null) return $;
      return $.evolve({ download: null }).run(SaveDownload.make(download));
    },
    PressedFloat: ($) =>
      $.emit(PreviewSurfaceEvents.RequestedFloat({ tabId: $.props.snapshot.tabId })),
    FailedPreviewCommand: ($, { message }) => $.evolve({ error: message }),
    HandledBrowserCommand: ($, { seq }) =>
      $.model.command?.seq === seq ? $.evolve({ command: null }) : $,
    FailedBrowserCommand: ($, { seq, message }) =>
      $.evolve({ error: message, ...($.model.command?.seq === seq ? { command: null } : {}) }),
    ReceivedServers: ($, { servers }) => $.evolve({ servers }),
    ReceivedDesktopHosted: ($, { hosted, desktop }) => $.evolve({ desktopHosted: hosted, desktop }),
    ReceivedPlace: ($, place) => $.evolve({ place }),
    PressedServer: ($, { url }) =>
      $.evolve({
        urlDraft: null,
        ...command($.model, BrowserAction.Navigate({ url })),
      }).run(...stampVisit($.props.snapshot, url)),
    PressedPick: ($) => {
      const target = { threadId: $.props.threadId, tabId: $.props.snapshot.tabId };
      // An interrupted pick asks the page to cancel its picker.
      return $.model.picking
        ? $.evolve({ picking: false }).run(Command.interrupt(PickElement))
        : $.evolve({ picking: true, pickOutcome: null, error: null }).run(
            PickElement.make({ ...target, locale: $.reads.i18n.locale }),
          );
    },
    FinishedPick: ($, { outcome }) =>
      $.evolve({
        picking: false,
        pickOutcome: outcome === "cropDropped" || outcome === "noComposer" ? outcome : null,
      }),
    FailedPick: ($, { message }) => $.evolve({ picking: false, error: message }),
    PressedCapture: ($, { record }) => {
      const target = { threadId: $.props.threadId, tabId: $.props.snapshot.tabId };
      if ($.model.recording) return $.run(StopRecording.make(target));
      return $.evolve({ error: null }).run(
        record ? StartRecording.make(target) : CaptureScreenshot.make(target),
      );
    },
    SavedCapture: ($, { kind, artifact }) =>
      $.evolve({
        capture: { kind, artifact, attaching: false, pathCopied: false, attachFailure: null },
      }),
    FailedCapture: ($, { step, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      const title =
        step === "screenshot"
          ? m(msg("Unable to capture screenshot"))
          : step === "startRecording"
            ? m(msg("Unable to start recording"))
            : m(msg("Unable to stop recording"));
      return $.evolve({ error: `${title}: ${message}` });
    },
    ReceivedRecording: ($, { recording }) => $.evolve({ recording }),
    ReceivedPageAttached: ($, { attached }) =>
      $.model.pageAttached === attached ? $.model : $.evolve({ pageAttached: attached }),
    PressedAttachCapture: ($) => {
      const capture = $.model.capture;
      if (capture === null || capture.attaching) return $;
      return $.evolve({ capture: { ...capture, attaching: true, attachFailure: null } }).run(
        AttachCapture.make({ threadId: $.props.threadId, artifact: capture.artifact }),
      );
    },
    AttachedCapture: ($, { failure }) =>
      $.model.capture === null
        ? $
        : $.evolve({ capture: { ...$.model.capture, attaching: false, attachFailure: failure } }),
    PressedCopyCapturePath: ($) => {
      const capture = $.model.capture;
      if (capture === null) return $;
      const m = messagesFor($.reads.i18n.locale);
      return $.run(
        CopyTextReportingFailure.make({ text: capture.artifact.path }).pipe(
          Command.map((failure) =>
            PreviewSurfaceMessage.CopiedCapturePath({
              failure: failure === null ? null : m(failure),
            }),
          ),
        ),
      );
    },
    // "Copied!" only once the copy landed; a refused copy gets its own notice, which never
    // replaces the attach result.
    CopiedCapturePath: ($, { failure }) => {
      const capture = $.model.capture;
      if (capture === null) return $;
      if (failure === null) {
        return $.evolve({ capture: { ...capture, pathCopied: true } }).run(WaitPathCopied.make({}));
      }
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "preview-capture-copy",
          variant: "error",
          title:
            capture.kind === "screenshot"
              ? m(msg("Unable to copy screenshot path"))
              : m(msg("Unable to copy recording path")),
          description: failure,
        }),
      );
    },
    ElapsedPathCopied: ($) =>
      $.model.capture === null
        ? $
        : $.evolve({ capture: { ...$.model.capture, pathCopied: false } }),
    PressedRevealCapture: ($) =>
      $.model.capture === null
        ? $
        : $.run(RevealCapture.make({ path: $.model.capture.artifact.path })),
    DismissedCapture: ($) => $.evolve({ capture: null, pickOutcome: null }),
  },
  subscriptions: ({ props, model }) => [
    // apps/web's usePreviewBridge records each capture for the thread's project.
    Subscription.make("favicons", [props.threadId, props.snapshot.tabId], ([threadId, tabId]) =>
      Stream.unwrap(
        Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
          host
            .favicons(threadId, tabId)
            .pipe(Stream.map((favicon) => PreviewSurfaceMessage.CapturedFavicon({ favicon }))),
        ),
      ),
    ),
    // A focused page swallows its own keys, so the desktop forwards these shortcuts as menu actions.
    Subscription.make("preview-menu-actions", props.snapshot.tabId, () =>
      Stream.unwrap(
        Effect.map(Effect.serviceOption(DesktopShell.DesktopShell), (shell) =>
          Option.isNone(shell)
            ? Stream.empty
            : shell.value.menuActions.pipe(
                Stream.map(previewCommandMessage),
                Stream.filter((message): message is PreviewSurfaceMessage => message !== undefined),
              ),
        ),
      ),
    ),
    props.findRequest != null &&
      Subscription.make("preview-find-request", props.findRequest, (seq) =>
        Stream.make(
          PreviewSurfaceMessage.PressedFind(),
          PreviewSurfaceMessage.ReceivedFindRequest({ seq }),
        ),
      ),
    model.find !== null &&
      Subscription.make("preview-find-results", props.snapshot.tabId, (tabId) =>
        Stream.callback<PreviewSurfaceMessage>((queue) =>
          Effect.acquireRelease(
            Effect.sync(
              () =>
                desktopBridge?.preview?.onFindResult((event) => {
                  if (event.tabId !== tabId) return;
                  Queue.offerUnsafe(
                    queue,
                    PreviewSurfaceMessage.ReceivedFindResult({
                      active: event.activeMatchOrdinal,
                      matches: event.matches,
                    }),
                  );
                }) ?? (() => {}),
            ),
            (unsubscribe) => Effect.sync(unsubscribe),
          ),
        ),
      ),
    Subscription.make("preview-recording", props.snapshot.tabId, (tabId) =>
      Stream.unwrap(
        Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
          host
            .recording(props.threadId, tabId)
            .pipe(
              Stream.map((recording) => PreviewSurfaceMessage.ReceivedRecording({ recording })),
            ),
        ),
      ),
    ),
    // apps/web's hasWebContents: a desktop tab has a page once its webview attaches one.
    Subscription.make("preview-page-attached", props.snapshot.tabId, (tabId) =>
      Stream.unwrap(
        Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
          host
            .pictureInPicture(props.threadId, tabId)
            .pipe(
              Stream.map(({ available }) =>
                PreviewSurfaceMessage.ReceivedPageAttached({ attached: available }),
              ),
            ),
        ),
      ),
    ),
    Subscription.make(
      "preview-desktop-hosted",
      Stream.fromEffect(
        Effect.gen(function* () {
          const preview = yield* PreviewApi.PreviewApi;
          const host = yield* DesktopPreviewHost.DesktopPreviewHost;
          const hosted = yield* host.hostsEnvironment(yield* preview.environmentId);
          return PreviewSurfaceMessage.ReceivedDesktopHosted({ hosted, desktop: host.desktop });
        }),
      ),
    ),
    Subscription.make(
      "preview-place",
      Stream.unwrap(
        Effect.gen(function* () {
          const environmentId = yield* (yield* PreviewApi.PreviewApi).environmentId;
          const environments = yield* Effect.serviceOption(Environments.Environments);
          const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
          const label = Option.isNone(environments)
            ? Stream.succeed<string | null>(null)
            : environments.value.entries.pipe(
                Stream.map((entries) => {
                  const entry = entries.find((item) => item.environmentId === environmentId);
                  return entry === undefined || entry.primary ? null : entry.label;
                }),
              );
          const machine = Option.isNone(servers)
            ? Stream.succeed(resolveEnvironmentMachineKind(null))
            : servers.value.config(environmentId).pipe(Stream.map(resolveEnvironmentMachineKind));
          return Stream.zipLatest(label, machine).pipe(
            Stream.changesWith((a, b) => a[0] === b[0] && a[1] === b[1]),
            Stream.map(([label, machine]) =>
              PreviewSurfaceMessage.ReceivedPlace({ label, machine }),
            ),
          );
        }),
      ),
    ),
    Subscription.make(
      "preview-servers",
      Stream.unwrap(
        Effect.map(PreviewApi.PreviewApi, (preview) =>
          preview.discoveredServers.pipe(
            Stream.map((servers) =>
              PreviewSurfaceMessage.ReceivedServers({ servers: [...servers] }),
            ),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const snapshot = props.snapshot;
    const status = snapshot.navStatus;
    const loading = status._tag === "Loading";
    const url = snapshotUrl(snapshot);
    const blank = url.length === 0 || url === "about:blank";
    const controlling = model.control?.controller === "you";
    // apps/web's native server tab: the desktop draws it in a webview, so no stream or control bar.
    const native = model.desktopHosted === true && hostsNatively(snapshot);
    const zoom = snapshot.zoomFactor ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
    const viewport = snapshot.viewport;
    const failed = status._tag === "LoadFailed" ? status : null;

    const tips: Tips<PreviewSurfaceMessage> = {
      openId: model.tooltip,
      onOpen: (id) => PreviewSurfaceMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => PreviewSurfaceMessage.RequestedCloseTooltip({ id }),
    };
    const navIcon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    const settings = Option.getOrNull(AsyncResult.value(h.queries.settings));
    const profiles = resolveBrowserProfiles(settings?.browserProfiles ?? []);
    const activeProfileId = snapshot.profileId ?? DEFAULT_BROWSER_PROFILE_ID;
    const activeProfileName =
      profiles.find((profile) => profile.id === activeProfileId)?.name ?? m(msg("Removed profile"));
    // Desktop and server browsers keep separate cookies under the same profile name; only the
    // desktop app shows both. Its native tabs are the desktop's; the rest stream from a server.
    const serverTab = !native;
    const tabInOtherBrowser =
      model.desktop && model.desktopHosted === true && props.otherHeadlessTab === true;
    const profileLocation = !model.desktop
      ? null
      : serverTab
        ? (model.place.label ?? m(msg("Server")))
        : m(msg("Desktop app"));
    const profileLabel =
      profileLocation === null ? activeProfileName : `${activeProfileName} · ${profileLocation}`;
    const urlFocused = model.urlDraft !== null;
    // apps/web's browser chrome, inline in the right panel.
    const chrome = h.div.class("relative").children(
      h.form
        .class("mb-3 flex h-7 min-h-7 shrink-0 items-center gap-1 bg-background px-2")
        .on("submit", () => PreviewSurfaceMessage.SubmittedUrl())
        .children(
          h.div
            .attr("role", "group")
            .attr("aria-label", m(msg("Navigation")))
            .class("flex items-center gap-0.5")
            .children(
              IconButton(h, tips, {
                id: "back",
                label: m(msg({ context: "browser navigation" })`Back`),
                onPress: PreviewSurfaceMessage.PressedBack(),
                disabled: !snapshot.canGoBack,
                size: "icon-xs",
                children: navIcon(ArrowLeft),
              }),
              IconButton(h, tips, {
                id: "forward",
                label: m(msg({ context: "browser navigation" })`Forward`),
                onPress: PreviewSurfaceMessage.PressedForward(),
                disabled: !snapshot.canGoForward,
                size: "icon-xs",
                children: navIcon(ArrowRight),
              }),
              // apps/web's RefreshIcon: the same button stops a load, its arrows turning meanwhile.
              IconButton(h, tips, {
                id: "reload",
                label: loading
                  ? m(msg({ context: "stop loading the page" })`Stop`)
                  : m(msg("Refresh")),
                onPress: loading
                  ? PreviewSurfaceMessage.PressedStop()
                  : PreviewSurfaceMessage.PressedReload(),
                disabled: blank,
                size: "icon-xs",
                children: LucideIcon(h, RefreshCw, { size: 14 }).attr(
                  "class",
                  loading
                    ? "pointer-events-none size-3.5 motion-safe:animate-spin"
                    : "pointer-events-none size-3.5",
                ),
              }),
            ),
          activeProfileId !== defaultProfileId(settings, profiles) || tabInOtherBrowser
            ? WithTooltip(h, tips, {
                id: "profile",
                label: profileLabel,
                trigger: (tooltip) =>
                  tooltip
                    .trigger(
                      // apps/web's Badge; a button so the tooltip has a focusable trigger.
                      h.button
                        .attr("type", "button")
                        .attr("data-slot", "badge")
                        .class(
                          badgeClass({ variant: "outline" }),
                          "max-w-28 shrink-0 cursor-default",
                        ),
                    )
                    .children(
                      h.span
                        .class("truncate")
                        .attr("dir", textDirection(activeProfileName))
                        .children(activeProfileName),
                      model.desktop && serverTab ? MachineIcon(h, model.place.machine, 12) : null,
                      profileLocation === null
                        ? null
                        : h.span.class("sr-only").children(`, ${profileLocation}`),
                    ),
              })
            : null,
          h.div
            .attr("role", "group")
            .class(
              "group/address relative inline-flex h-7 min-w-0 flex-1 items-center rounded-(--control-radius) border border-transparent bg-transparent text-foreground transition-shadow hover:bg-muted/40 has-[input:focus-visible]:border-ring has-[input:focus-visible]:bg-background has-[input:focus-visible]:ring-[3px] has-[input:focus-visible]:ring-ring/24 has-[input:focus-visible]:ring-inset",
            )
            .children(
              h.input
                .ref(UrlRef)
                .attr("type", "text")
                .attr("aria-label", m(msg("Search or enter URL")))
                .attr("placeholder", m(msg("Search or enter URL")))
                .attr("data-workspace-focus-default", "")
                .attr("data-preview-url-input", "")
                .attr("spellcheck", "false")
                .class(
                  "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder",
                )
                .value(model.urlDraft ?? (blank ? "" : url))
                .on("input", ({ value }) => PreviewSurfaceMessage.UpdatedUrl({ value }))
                .on("focus", () => PreviewSurfaceMessage.FocusedUrl())
                .on("blur", () => PreviewSurfaceMessage.BlurredUrl())
                .on(
                  "keydown",
                  ({ key, composing }) =>
                    key === "Escape" && !composing
                      ? PreviewSurfaceMessage.PressedUrlKey({ key })
                      : undefined,
                  { preventDefault: true },
                ),
              // apps/web's open-in-browser addon: shown on hover, gone while the field is edited.
              !urlFocused && !blank
                ? h.span
                    .class(
                      "pointer-events-none flex shrink-0 pe-0.5 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover/address:pointer-events-auto group-hover/address:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
                    )
                    .children(
                      WithTooltip(h, tips, {
                        id: "open-external",
                        label: m(msg("Open in system browser")),
                        trigger: (tooltip) =>
                          tooltip
                            .trigger(
                              LinkButton(h, { variant: "ghost", size: "icon-xs", href: url }),
                            )
                            .attr("aria-label", m(msg("Open in system browser")))
                            .children(navIcon(ExternalLink)),
                      }),
                    )
                : null,
            ),
          native ? PreviewTools(h, tips, model, { blank, unreachable: failed !== null, m }) : null,
          IconButton(h, tips, {
            id: "float",
            label: m(msg("Float preview over chat")),
            onPress: PreviewSurfaceMessage.PressedFloat(),
            // apps/web: nothing to float until a page loads, or while it can't be reached.
            disabled: (blank && !loading) || failed !== null,
            size: "icon-xs",
            children: navIcon(PictureInPicture2),
          }),
          MoreMenu(h, tips, {
            open: model.moreMenuOpen,
            deviceToolbarOpen: model.deviceToolbarOpen,
            colorScheme: snapshot.colorScheme ?? "system",
            zoom,
            native,
            find:
              native && !blank && failed === null
                ? {
                    shortcut: shortcutLabelForCommand("preview.find", {
                      keybindings: props.keybindings,
                      context: { previewFocus: true },
                    }),
                  }
                : null,
            appearanceOpen: model.appearanceMenuOpen,
            profileName: profileLabel,
            m,
          }),
        ),
      // apps/web's load progress: grows toward 90% while loading, then fills and fades.
      h.div
        .attr("aria-hidden", "true")
        .attr("style", "box-shadow: 0 0 6px 1px var(--color-ring)")
        .class(
          "pointer-events-none absolute bottom-0 left-0 z-10 h-0.5 w-full origin-left rounded-r-full bg-primary motion-reduce:[transition:none]",
          loading
            ? "block scale-x-90 opacity-100 [transition:scale_5300ms_cubic-bezier(0.1,0.5,0.2,1)] starting:scale-x-[0.04]"
            : "hidden scale-x-100 opacity-0 [transition:scale_150ms_ease-out,opacity_150ms_ease-out_220ms,display_370ms_allow-discrete]",
        ),
    );

    const presetOptions = [
      {
        value: "responsive",
        label: m(
          msg({ context: "browser viewport preset that follows the panel size" })`Responsive`,
        ),
      },
      ...(viewport?._tag === "freeform"
        ? [{ value: "custom", label: `${viewport.width} × ${viewport.height}` }]
        : []),
      ...PREVIEW_VIEWPORT_PRESETS.map((preset) => ({
        value: preset.id,
        label: `${preset.label} (${preset.detail})`,
      })),
    ];

    const sized = shownViewport(props, model);
    const locked = lockedRatio(props, model);
    const typed = sized === null ? null : draftSize(sized, model.sizeDraft, locked);
    const sizeField = (axis: "width" | "height", label: string) =>
      Input(h, {
        value: model.sizeDraft?.[axis] ?? String(sized?.[axis] ?? ""),
        onUpdate: (value) => PreviewSurfaceMessage.UpdatedViewportSize({ axis, value }),
        size: "compact",
        width: "w-14",
        monospace: true,
        invalid: typed?.valid === false,
      })
        .attr("type", "number")
        .attr("inputmode", "numeric")
        .attr("min", String(PREVIEW_VIEWPORT_MIN_DIMENSION))
        .attr("max", String(PREVIEW_VIEWPORT_MAX_DIMENSION))
        .attr("aria-label", label);
    const deviceToolbar = model.deviceToolbarOpen
      ? h.div
          .attr("role", "toolbar")
          .attr("aria-label", m(msg("Browser device toolbar")))
          .class(
            "flex h-9 shrink-0 items-center justify-center gap-1 border-b border-border bg-card px-2",
          )
          .on("focusout", ({ within }) =>
            within ? undefined : PreviewSurfaceMessage.LeftDeviceToolbar(),
          )
          .children(
            NativeSelect(h, {
              label: m(msg("Browser device preset")),
              value: presetValue(viewport),
              options: presetOptions,
              onChange: (value) => PreviewSurfaceMessage.PickedPreset({ value }),
              size: "sm",
            }).class("max-w-56"),
            sized === null || typed === null
              ? null
              : [
                  h.form
                    .attr("aria-label", m(msg("Viewport dimensions")))
                    .class("m-0 flex shrink-0 items-center gap-0.5 border-0 p-0")
                    .on("submit", () => PreviewSurfaceMessage.SubmittedViewportSize())
                    .children(
                      sizeField("width", m(msg("Viewport width"))),
                      h.span.class("text-xs text-muted-foreground").children("×"),
                      sizeField("height", m(msg("Viewport height"))),
                      // A form with two fields submits on Enter only when it has a submit button.
                      h.button
                        .attr("type", "submit")
                        .attr("tabindex", "-1")
                        .attr("aria-hidden", "true")
                        .class("sr-only"),
                    ),
                  WithTooltip(h, tips, {
                    id: "aspect-lock",
                    label:
                      locked === null ? m(msg("Lock aspect ratio")) : m(msg("Unlock aspect ratio")),
                    trigger: (tooltip) =>
                      Button(h, {
                        variant: locked === null ? "ghost" : "secondary",
                        size: "icon-xs",
                        onPress: PreviewSurfaceMessage.PressedAspectLock(),
                        disabled: !typed.valid,
                        element: tooltip.trigger(h.button),
                      })
                        .attr(
                          "aria-label",
                          locked === null
                            ? m(msg("Lock viewport aspect ratio"))
                            : m(msg("Unlock viewport aspect ratio")),
                        )
                        .attr("aria-pressed", locked === null ? "false" : "true")
                        .class("shrink-0")
                        .children(navIcon(locked === null ? Unlink2 : Link2)),
                  }),
                ],
            IconButton(h, tips, {
              id: "rotate",
              label: m(msg("Rotate viewport")),
              onPress: PreviewSurfaceMessage.PressedRotate(),
              disabled: sized === null,
              size: "icon-xs",
              children: PanelIcons.rotate(h, 13),
            }),
            IconButton(h, tips, {
              id: "close-device-toolbar",
              label: m(msg("Close device toolbar")),
              onPress: PreviewSurfaceMessage.ToggledDeviceToolbar(),
              size: "icon-xs",
              children: Icons.x(h, 12),
            }),
          )
      : null;

    const controlBar = h.div
      .class(
        "flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-2 py-1",
      )
      .children(
        h.span
          .attr("role", "status")
          .class("text-xs text-muted-foreground")
          .children(
            previewStreamControlLabel(
              model.control ? { ...model.control, generation: 0 } : null,
              m,
            ),
          ),
        model.control?.canOperate
          ? Button(h, {
              variant: "outline",
              size: "xs",
              disabled: model.control.controller === "another-viewer",
              onPress: PreviewSurfaceMessage.PressedToggleControl(),
            }).children(controlling ? m(msg("Release control")) : m(msg("Take control")))
          : null,
      );

    const dialog = model.control?.dialog;
    const dialogCard =
      dialog && controlling
        ? h.div
            .attr("role", "dialog")
            .attr("aria-label", m(msg("Browser dialog")))
            .class(
              "absolute inset-x-4 top-4 z-20 mx-auto flex max-w-sm flex-col gap-2 rounded-lg border border-border bg-popover p-3 text-sm text-popover-foreground shadow-lg",
            )
            .children(
              h.p.class("whitespace-pre-wrap").children(dialog.message),
              dialog.type === "prompt"
                ? h.input
                    .attr("aria-label", m(msg("Dialog response")))
                    .class(
                      "h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    )
                    .value(model.promptText)
                    .on("input", ({ value }) => PreviewSurfaceMessage.UpdatedPrompt({ value }))
                : null,
              h.div.class("flex justify-end gap-1.5").children(
                dialog.type === "alert"
                  ? null
                  : Button(h, {
                      variant: "ghost",
                      size: "xs",
                      onPress: PreviewSurfaceMessage.PressedAnswerDialog({ accept: false }),
                    }).children(m(msg("Cancel"))),
                Button(h, {
                  size: "xs",
                  onPress: PreviewSurfaceMessage.PressedAnswerDialog({ accept: true }),
                }).children(m(msg("Accept"))),
              ),
            )
        : dialog
          ? h.div
              .class(
                "absolute inset-x-4 top-4 z-20 mx-auto max-w-sm rounded-lg border border-border bg-popover p-3 text-xs text-muted-foreground shadow-lg",
              )
              .children(dialog.message, " ", m(msg("Take control to respond.")))
          : null;

    const chooser = model.fileChooser;
    const chooserBusy = chooser !== null && model.uploadingChooser === chooser.uploadUrl;
    const chooserCard =
      chooser !== null && controlling
        ? h.div
            .attr("role", "dialog")
            .attr("aria-label", m(msg("Choose files for the page")))
            .class(
              "absolute inset-x-2 top-2 z-10 flex flex-col gap-2 rounded-lg border border-border bg-background p-3 shadow-lg",
            )
            .children(
              h.p
                .class("text-sm")
                .children(
                  chooser.multiple
                    ? m(msg("The page asks for files."))
                    : m(msg("The page asks for a file.")),
                ),
              h.div.class("flex justify-end gap-2").children(
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  disabled: chooserBusy,
                  onPress: PreviewSurfaceMessage.PressedCancelChooser(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  size: "sm",
                  disabled: chooserBusy,
                  onPress: PreviewSurfaceMessage.PressedChooseFiles(),
                }).children(chooser.multiple ? m(msg("Choose files")) : m(msg("Choose file"))),
              ),
            )
        : null;

    const unavailablePage =
      model.unavailable === null
        ? null
        : h.div
            .class(
              "flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-background p-4 text-center",
            )
            .children(
              h.p
                .attr("role", "alert")
                .class("max-w-sm text-sm text-muted-foreground")
                .children(model.unavailable),
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: PreviewSurfaceMessage.PressedTryAgain(),
              }).children(m(msg("Try again"))),
            );
    const page = unavailablePage
      ? unavailablePage
      : model.hostSetup
        ? Empty(h, {
            size: "compact",
            title: m(msg("Browser connection was refused.")),
            description: previewStreamHostSetupMessage(model.hostSetup, m),
            children: [
              CodeBlock(h, { wrap: true }).children(model.hostSetup.command),
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: PreviewSurfaceMessage.PressedTryAgain(),
              }).children(m(msg("Try again"))),
            ],
          })
        : model.refused
          ? Empty(h, {
              size: "compact",
              title: m(msg("Browser connection was refused.")),
              children: [
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  onPress: PreviewSurfaceMessage.PressedTryAgain(),
                }).children(m(msg("Reconnect"))),
              ],
            })
          : failed?.download !== undefined
            ? h.div.class("flex min-h-0 flex-1 bg-background").children(
                PreviewFileNotShown(h, {
                  url: failed.url,
                  fileName: failed.download.fileName,
                  onDownload: native
                    ? null
                    : PreviewSurfaceMessage.PressedDownloadFile({
                        id: failed.download.id,
                        fileName: failed.download.fileName,
                      }),
                  m,
                }),
              )
            : failed
              ? h.div.class("flex min-h-0 flex-1 bg-background").children(
                  PreviewUnreachable(h, {
                    url: failed.url,
                    code: failed.code,
                    description: failed.description,
                    showDetails: model.errorDetails,
                    onToggleDetails: PreviewSurfaceMessage.ToggledErrorDetails(),
                    onReload: PreviewSurfaceMessage.PressedReload(),
                    m,
                  }),
                )
              : null;

    return (
      h.div
        .class("flex min-h-0 min-w-0 flex-1 flex-col bg-background")
        .attr("data-preview-tab", snapshot.tabId)
        // apps/web's previewFocus bindings, which the user's keymap can move.
        .on(
          "keydown",
          (press) => {
            if (press.composing || press.repeat) return undefined;
            const command = resolveHandledCommand(press, PREVIEW_SHORTCUTS, {
              keybindings: h.props.keybindings,
              context: { previewFocus: true },
            });
            return command === null ? undefined : previewCommandMessage(command);
          },
          { preventDefault: true },
        )
        .children(
          chrome,
          deviceToolbar,
          native ? null : controlBar,
          model.error !== null
            ? h.div
                .attr("role", "alert")
                .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
                .children(model.error)
            : null,
          CaptureStatus(h, model, m),
          model.notice !== null || model.download !== null
            ? h.div
                .attr("role", "status")
                .class("flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground")
                .children(
                  model.download
                    ? [
                        h.span.children(
                          m(msg`Downloaded ${{ fileName: model.download.fileName }}`),
                        ),
                        Button(h, {
                          variant: "outline",
                          size: "micro",
                          onPress: PreviewSurfaceMessage.PressedSaveDownload(),
                        }).children(m(msg({ context: "verb, saves a downloaded file" })`Save`)),
                      ]
                    : model.notice,
                )
            : null,
          h.div.class("relative flex min-h-0 flex-1 bg-background").children(
            model.find !== null && native ? PreviewFindBar(h, model.find, m) : null,
            page ??
              (model.desktopHosted === null
                ? null
                : native
                  ? h.div
                      .key(`native-area:${snapshot.tabId}`)
                      .class("relative min-h-0 min-w-0 flex-1 overflow-hidden")
                      .children(
                        h.div
                          .key(`native:${snapshot.tabId}`)
                          .attr("aria-label", snapshotTitle(snapshot) || m(msg("Browser page")))
                          .class("absolute overflow-hidden")
                          .style(nativePageStyle(props, model))
                          .onMount(
                            HostedBrowserPage({
                              threadId: props.threadId,
                              tabId: snapshot.tabId,
                              // A resize shows at once, before the server takes it.
                              snapshot: {
                                ...snapshot,
                                viewport: effectiveViewport(
                                  snapshot.viewport ?? { _tag: "fill" },
                                  model.viewportEdit,
                                ),
                              },
                              command: model.command,
                            }).pipe(
                              Mount.map((event) =>
                                HostedBrowserEvent.match(event, {
                                  FailedCommand: ({ seq, message }) =>
                                    PreviewSurfaceMessage.FailedBrowserCommand({ seq, message }),
                                  HandledCommand: ({ seq }) =>
                                    PreviewSurfaceMessage.HandledBrowserCommand({ seq }),
                                }),
                              ),
                            ),
                          ),
                        ViewportHandles(h, props, model, m),
                      )
                  : h.div
                      .key(`stream:${snapshot.tabId}:${model.attempt}`)
                      .attr("aria-label", snapshotTitle(snapshot) || m(msg("Browser page")))
                      .class("relative min-h-0 min-w-0 flex-1 overflow-hidden")
                      .onMount(
                        StreamServerBrowser({
                          threadId: props.threadId,
                          tabId: snapshot.tabId,
                          command: model.command,
                          inputLabel: m(msg("Browser page")),
                        }).pipe(
                          Mount.map((event) => PreviewSurfaceMessage.ReportedBrowser({ event })),
                        ),
                      )),
            chooserCard,
            dialogCard,
            // apps/web's PreviewEmptyState over a blank tab's page, which stays connected under it.
            blank && page === null && !loading
              ? h.div.class("absolute inset-0 z-10 flex bg-background").children(
                  PreviewEmptyState(h, {
                    servers: sortPreviewServers(model.servers, props.configuredUrls ?? []),
                    recents: recentEntries(h.reads.history),
                    onOpen: (next) => PreviewSurfaceMessage.PressedServer({ url: next }),
                    onRemoveRecent: (next) =>
                      PreviewSurfaceMessage.PressedRemoveRecent({ url: next }),
                    openDisabled: serverTab && !controlling,
                    now: appClockMs(h.reads.now),
                    m,
                    faviconFor: (url) =>
                      faviconFor(
                        h.reads.favicons,
                        props.threadId,
                        props.faviconProjectKey ?? null,
                        url,
                        props.environmentHostname ?? null,
                      ),
                  }),
                )
              : null,
          ),
        )
    );
  },
});

export const UploadChooserFiles = Command.make(
  "t3/preview/UploadChooserFiles",
  { args: { chooser: FileChooser, files: Schema.Array(Schema.instanceOf(File)) } },
  ({ chooser, files }) =>
    Effect.tryPromise({
      try: () => uploadPreviewStreamFiles(chooser, files),
      catch: (cause) => (cause instanceof Error ? cause.message : ""),
    }).pipe(
      Effect.match({
        onSuccess: () =>
          PreviewSurfaceMessage.SettledChooserUpload({
            uploadUrl: chooser.uploadUrl,
            failure: null,
          }),
        onFailure: (failure) =>
          PreviewSurfaceMessage.SettledChooserUpload({ uploadUrl: chooser.uploadUrl, failure }),
      }),
    ),
);

/** apps/web's answerFileChooser: the upload of the files, or none to cancel, one at a time. */
const chooserAnswer = (model: PreviewSurfaceModel, files: ReadonlyArray<File>) => {
  const chooser = model.fileChooser;
  return chooser === null || model.uploadingChooser === chooser.uploadUrl
    ? null
    : { uploadUrl: chooser.uploadUrl, command: UploadChooserFiles.make({ chooser, files }) };
};

/** The sized viewport shown, with a resize not yet taken; null while the page fills the panel. */
const shownViewport = (props: PreviewSurfaceProps, model: PreviewSurfaceModel) => {
  const shown = effectiveViewport(props.snapshot.viewport ?? { _tag: "fill" }, model.viewportEdit);
  return shown._tag === "fill" ? null : shown;
};

/** apps/web's lockedViewportAspectRatio for the server's current viewport. */
const lockedRatio = (props: PreviewSurfaceProps, model: PreviewSurfaceModel) =>
  lockedViewportAspectRatio(model.aspectRatio, props.snapshot.viewport ?? { _tag: "fill" });

export class CommitViewport extends Command.Service<CommitViewport>()("t3/preview/CommitViewport", {
  args: {
    threadId: ThreadId,
    tabId: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
    key: Schema.String,
    version: Schema.Number,
  },
  success: PreviewSurfaceMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, tabId, width, height, key, version }) =>
        preview.resize({ threadId, tabId, viewport: { _tag: "freeform", width, height } }).pipe(
          Effect.match({
            onSuccess: () =>
              PreviewSurfaceMessage.SettledViewportCommit({ key, version, failure: null }),
            onFailure: (error) =>
              PreviewSurfaceMessage.SettledViewportCommit({
                key,
                version,
                failure: PreviewApi.previewErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** apps/web's keyboard commit delay: arrow presses in quick succession send one resize. */
export const WaitResizeKeys = Command.make("t3/preview/WaitResizeKeys", { mode: "switch" }, () =>
  Effect.sleep("150 millis").pipe(Effect.as(PreviewSurfaceMessage.ElapsedResizeKeys())),
);

type PreviewStep = Component.Update<
  PreviewSurfaceModel,
  PreviewSurfaceMessage,
  PreviewSurfaceEvents,
  PreviewSurfaceProps
>;

/** Sends `size`, shown meanwhile; the commit's version clears it once settled, unless edited since. */
const commitViewportEdit = (
  $: PreviewStep,
  size: { readonly width: number; readonly height: number; readonly direction: ResizeDirection },
  patch: Partial<
    Pick<PreviewSurfaceModel, "sizeDraft" | "keyboardResizePending" | "aspectRatio">
  > = {},
) => {
  const version = $.model.editVersion + 1;
  const key = viewportSettingKey({ _tag: "freeform", width: size.width, height: size.height });
  return $.evolve({
    aspectRatio: lockedRatio($.props, $.model),
    ...patch,
    viewportEdit: {
      width: size.width,
      height: size.height,
      sourceKey: viewportSettingKey($.props.snapshot.viewport ?? { _tag: "fill" }),
      ackKeys: [...$.model.inFlightViewports],
      direction: size.direction,
    },
    editVersion: version,
    inFlightViewports: [...$.model.inFlightViewports, key],
  }).run(
    CommitViewport.make({
      threadId: $.props.threadId,
      tabId: $.props.snapshot.tabId,
      width: size.width,
      height: size.height,
      key,
      version,
    }),
  );
};

/** apps/web's applyCustomSize: typed sizes that the server takes and that change it are sent. */
const applySizeDraft = ($: PreviewStep) => {
  const viewport = shownViewport($.props, $.model);
  const draft = $.model.sizeDraft;
  if (viewport === null || draft === null) return $;
  const typed = draftSize(viewport, draft, lockedRatio($.props, $.model));
  if (!typed.valid || (typed.width === viewport.width && typed.height === viewport.height)) {
    return $.evolve({ sizeDraft: null });
  }
  return commitViewportEdit(
    $,
    { width: typed.width, height: typed.height, direction: "east" },
    { sizeDraft: null },
  );
};

/** The room a sized desktop page is centred in: the page area less its resize rails. */
const pageRoom = (area: { readonly width: number; readonly height: number }) => ({
  width: Math.max(1, area.width - VIEWPORT_RESIZE_RAIL * 2),
  height: Math.max(1, area.height - VIEWPORT_RESIZE_RAIL),
});

/** Where the desktop draws a sized page: inside the rails, so its handles sit by its edges. */
const nativePageRect = (props: PreviewSurfaceProps, model: PreviewSurfaceModel) => {
  const sized = shownViewport(props, model);
  if (sized === null || model.pageArea === null || !model.deviceToolbarOpen) return null;
  const rect = hostedViewportRect(pageRoom(model.pageArea), sized);
  return { ...rect, x: rect.x + VIEWPORT_RESIZE_RAIL };
};

const nativePageStyle = (props: PreviewSurfaceProps, model: PreviewSurfaceModel) => {
  const rect = nativePageRect(props, model);
  return rect === null
    ? { left: "0px", top: "0px", width: "100%", height: "100%" }
    : {
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      };
};

/**
 * apps/web's BrowserViewportResizeHandles around a sized desktop page. The layer measures the
 * page area, so only an open device toolbar measures it.
 */
const ViewportHandles = (
  h: Html.H<PreviewSurfaceMessage>,
  props: PreviewSurfaceProps,
  model: PreviewSurfaceModel,
  m: M,
) => {
  const sized = shownViewport(props, model);
  if (sized === null || !model.deviceToolbarOpen) return null;
  const viewport = props.snapshot.viewport ?? { _tag: "fill" };
  const edit =
    model.viewportEdit !== null && editMatches(model.viewportEdit, viewport)
      ? model.viewportEdit
      : null;
  const rect = nativePageRect(props, model);
  return h.div
    .key("viewport-handles")
    .class("pointer-events-none absolute inset-0 z-20")
    .onMount(
      MeasurePageArea({}).pipe(Mount.map((size) => PreviewSurfaceMessage.MeasuredPageArea(size))),
    )
    .children(
      rect === null || model.pageArea === null
        ? null
        : ViewportResizeHandles(h, {
            rect,
            drag: {
              start: { width: sized.width, height: sized.height },
              available: pageRoom(model.pageArea),
              scale: rect.width / sized.width,
              aspectRatio: lockedRatio(props, model),
            },
            active: edit?.direction ?? null,
            onKey: (direction, key, shift) =>
              key === "ArrowLeft" ||
              key === "ArrowRight" ||
              key === "ArrowUp" ||
              key === "ArrowDown"
                ? PreviewSurfaceMessage.PressedResizeKey({ direction, key, shift })
                : undefined,
            onDrag: (direction, event) =>
              PreviewSurfaceMessage.DraggedViewport({ direction, event }),
            m,
          }),
    );
};

const resizeCommand = (props: PreviewSurfaceProps, viewport: PreviewViewportSetting) =>
  AdjustPreview.make({
    threadId: props.threadId,
    tabId: props.snapshot.tabId,
    adjust: {},
    viewport,
  });

class OpenDevTools extends Command.Service<OpenDevTools>()("t3/preview/OpenDevTools", {
  args: { threadId: ThreadId, tabId: Schema.String },
  success: Schema.Union([PreviewSurfaceMessage, Component.Noop]),
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      return ({ threadId, tabId }) =>
        host.openDevTools(threadId, tabId).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              PreviewSurfaceMessage.FailedPreviewCommand({ message: error.message }),
          }),
        );
    }),
  );
}

/** apps/web's PreviewFileNotShown Download: the file the page's navigation fetched. */
class DownloadFile extends Command.Service<DownloadFile>()("t3/preview/DownloadFile", {
  args: { threadId: ThreadId, tabId: Schema.String, id: Schema.String, fileName: Schema.String },
  success: Schema.Union([PreviewSurfaceMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, tabId, id, fileName }) =>
        preview.streamAccess.pipe(
          Effect.map((access) => {
            const anchor = document.createElement("a");
            anchor.href = previewStreamDownloadUrl({ access, threadId, tabId }, id);
            anchor.download = fileName;
            anchor.click();
            return Component.noop;
          }),
          Effect.catch((error) =>
            Effect.succeed(
              PreviewSurfaceMessage.FailedPreviewCommand({
                message: PreviewApi.previewErrorText(error),
              }),
            ),
          ),
        );
    }),
  );
}

const SaveDownload = Command.make(
  "SaveDownload",
  { args: { fileName: Schema.String, url: Schema.String } },
  ({ fileName, url }) =>
    Effect.sync(() => {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      return Component.noop;
    }),
);

/** apps/web's PreviewMoreMenu, in its order. */
function MoreMenu(
  h: Html.H<PreviewSurfaceMessage>,
  tips: Tips<PreviewSurfaceMessage>,
  options: {
    readonly open: boolean;
    readonly appearanceOpen: boolean;
    readonly deviceToolbarOpen: boolean;
    readonly colorScheme: "system" | "light" | "dark";
    readonly zoom: PreviewZoomFactor;
    readonly native: boolean;
    /** Find on page, for a page the desktop draws; its shortcut's label when bound. */
    readonly find: { readonly shortcut: string | null } | null;
    readonly profileName: string;
    readonly m: M;
  },
) {
  const { m, native, find } = options;
  const items = [
    ...(find === null ? [] : [{ value: "find", label: m(msg("Find on page")) }]),
    { value: "hard-reload", label: m(msg("Hard reload")) },
    ...(native ? [{ value: "devtools", label: m(msg("Toggle DevTools")) }] : []),
    {
      value: "device-toolbar",
      label: options.deviceToolbarOpen
        ? m(msg("Hide device toolbar"))
        : m(msg("Show device toolbar")),
    },
    { value: "appearance", label: m(msg("Appearance")) },
    { value: "clear-cookies", label: m(msg("Clear cookies")) },
    { value: "clear-cache", label: m(msg("Clear cache")) },
  ];
  const zoomButton = (
    label: string,
    node: LucideIconNode,
    value: string,
    variant: "outline" | "ghost",
  ) =>
    Button(h, {
      variant,
      size: "icon-xs",
      onPress: PreviewSurfaceMessage.PickedMoreItem({ value }),
    })
      .attr("aria-label", label)
      .children(LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5"));
  return Menu.Root(h, {
    props: { open: options.open, items, side: "bottom", align: "end", sideOffset: 6 },
    onEmit: Menu.events(h, {
      onOpen: () => PreviewSurfaceMessage.OpenedMoreMenu(),
      onClose: () => PreviewSurfaceMessage.DismissedMoreMenu(),
      onPick: (value) =>
        value === "find"
          ? PreviewSurfaceMessage.PressedFind()
          : PreviewSurfaceMessage.PickedMoreItem({ value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        WithTooltip(h, tips, {
          id: "more",
          label: m(msg({ context: "more actions menu" })`More`),
          trigger: (tooltip) =>
            Button(h, {
              variant: "ghost",
              size: "icon-xs",
              element: tooltip.trigger(menu.trigger({ element: h.button })),
            })
              .attr("aria-label", m(msg("Preview menu")))
              .children(
                LucideIcon(h, EllipsisVertical, { size: 14 }).attr(
                  "class",
                  "pointer-events-none size-3.5",
                ),
              ),
        }),
        Menu.Popup(h, menu)
          .attr("aria-label", m(msg("Preview menu")))
          .children(
            find === null
              ? null
              : Menu.Item(h, menu, { value: "find" }).children(
                  m(msg("Find on page")),
                  find.shortcut === null ? null : Menu.Shortcut(h).children(find.shortcut),
                ),
            Menu.Item(h, menu, { value: "hard-reload" }).children(m(msg("Hard reload"))),
            native
              ? Menu.Item(h, menu, { value: "devtools" }).children(m(msg("Toggle DevTools")))
              : null,
            Menu.Item(h, menu, { value: "device-toolbar" }).children(
              options.deviceToolbarOpen
                ? m(msg("Hide device toolbar"))
                : m(msg("Show device toolbar")),
            ),
            Menu.Root(h, {
              key: "appearance",
              props: {
                open: options.appearanceOpen,
                parentItem: "appearance",
                items: [
                  {
                    value: "appearance:system",
                    label: m(msg({ context: "color scheme" })`System`),
                    checked: options.colorScheme === "system",
                  },
                  {
                    value: "appearance:light",
                    label: m(msg({ context: "color scheme" })`Light`),
                    checked: options.colorScheme === "light",
                  },
                  {
                    value: "appearance:dark",
                    label: m(msg({ context: "color scheme" })`Dark`),
                    checked: options.colorScheme === "dark",
                  },
                ],
              },
              onEmit: Menu.events(h, {
                onOpen: () => PreviewSurfaceMessage.OpenedAppearanceMenu(),
                onClose: () => PreviewSurfaceMessage.DismissedAppearanceMenu(),
                onPick: (value) => PreviewSurfaceMessage.PickedMoreItem({ value }),
              }),
              view: (submenu) =>
                h.div.class("contents").children(
                  Menu.SubmenuTrigger(h, menu, submenu, {
                    value: "appearance",
                    onOpen: PreviewSurfaceMessage.OpenedAppearanceMenu(),
                  }).children(m(msg("Appearance")), Menu.SubmenuChevron(h)),
                  Menu.Popup(h, submenu).children(
                    submenu
                      .radioGroup(h.div)
                      .children(
                        Menu.RadioItem(h, submenu, { value: "appearance:system" }).children(
                          m(msg({ context: "color scheme" })`System`),
                        ),
                        Menu.RadioItem(h, submenu, { value: "appearance:light" }).children(
                          m(msg({ context: "color scheme" })`Light`),
                        ),
                        Menu.RadioItem(h, submenu, { value: "appearance:dark" }).children(
                          m(msg({ context: "color scheme" })`Dark`),
                        ),
                      ),
                  ),
                ),
            }),
            Menu.Separator(h, menu),
            // apps/web's zoom row: one item whose buttons step the zoom without closing the menu.
            h.div
              .attr("role", "group")
              .attr("aria-label", m(msg("Zoom")))
              .class("flex min-h-8 items-center justify-between gap-2 px-2 py-1 text-sm sm:min-h-7")
              .children(
                h.span.children(m(msg("Zoom"))),
                h.span
                  .class("flex items-center gap-1")
                  .children(
                    zoomButton(m(msg("Zoom out")), Minus, "zoom-out", "outline"),
                    h.span
                      .class("min-w-12 text-center text-xs tabular-nums text-muted-foreground")
                      .children(`${Math.round(options.zoom * 100)}%`),
                    zoomButton(m(msg("Zoom in")), Plus, "zoom-in", "outline"),
                    zoomButton(m(msg("Reset zoom")), RotateCcw, "zoom-reset", "ghost"),
                  ),
              ),
            Menu.Separator(h, menu),
            h.div
              .class("max-w-64 px-2 py-1.5 text-xs font-medium text-muted-foreground")
              .children(
                h.span
                  .class("block wrap-anywhere")
                  .children(m(msg`Profile: ${{ profileName: options.profileName }}`)),
              ),
            Menu.Item(h, menu, { value: "clear-cookies" }).children(m(msg("Clear cookies"))),
            Menu.Item(h, menu, { value: "clear-cache" }).children(m(msg("Clear cache"))),
          ),
      ),
  });
}

/** apps/web's annotate and capture buttons, for pages the desktop app draws itself. */
function PreviewTools(
  h: Html.H<PreviewSurfaceMessage>,
  tips: Tips<PreviewSurfaceMessage>,
  model: PreviewSurfaceModel,
  options: { readonly blank: boolean; readonly unreachable: boolean; readonly m: M },
) {
  const { m } = options;
  // apps/web: nothing to annotate or capture until a page opens in the desktop's webview.
  const unavailable = options.blank || options.unreachable || !model.pageAttached;
  const pickDisabled = unavailable && !model.picking;
  const icon = (node: LucideIconNode, tone: string | null) =>
    LucideIcon(h, node, { size: 14 }).attr(
      "class",
      tone === null ? "pointer-events-none size-3.5" : `pointer-events-none size-3.5 ${tone}`,
    );
  return [
    WithTooltip(h, tips, {
      id: "pick",
      label: options.unreachable
        ? m(msg("Page didn't load. Pick is unavailable until the page renders"))
        : model.picking
          ? m(msg("Cancel annotation (Esc)"))
          : m(msg("Annotate elements, regions, and drawings")),
      trigger: (tooltip) =>
        Button(h, {
          variant: model.picking ? "secondary" : "ghost",
          size: "icon-xs",
          // Focusable while disabled: a natively disabled button gets no hover, so its reason
          // never shows.
          disabled: pickDisabled,
          focusableWhenDisabled: true,
          onPress: PreviewSurfaceMessage.PressedPick(),
          element: tooltip.trigger(h.button),
        })
          .attr(
            "aria-description",
            pickDisabled && options.unreachable
              ? m(msg("Page didn't load. Pick is unavailable until the page renders"))
              : undefined,
          )
          .attr(
            "aria-label",
            model.picking ? m(msg("Cancel annotation")) : m(msg("Annotate preview")),
          )
          .attr("aria-pressed", model.picking ? "true" : "false")
          .class("shrink-0")
          .children(icon(MousePointerClick, model.picking ? "text-primary" : null)),
    }),
    WithTooltip(h, tips, {
      id: "capture",
      label: model.recording
        ? m(msg("Stop recording"))
        : m(msg("Screenshot · Shift-click to record")),
      trigger: (tooltip) =>
        Button(h, {
          variant: model.recording ? "secondary" : "ghost",
          size: "icon-xs",
          disabled: unavailable && !model.recording,
          element: tooltip
            .trigger(h.button)
            .on("click", ({ shift }) => PreviewSurfaceMessage.PressedCapture({ record: shift })),
        })
          .attr(
            "aria-label",
            model.recording ? m(msg("Stop recording")) : m(msg("Capture screenshot")),
          )
          .class("relative shrink-0")
          .children(
            icon(Camera, model.recording ? "text-destructive" : null),
            model.recording
              ? h.span.class("absolute top-0.5 right-0.5 size-1.5 rounded-full bg-destructive")
              : null,
          ),
    }),
  ];
}

const revealLabel = (m: M) => {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform.toLowerCase();
  if (platform.includes("mac")) return m(msg("Reveal in Finder"));
  if (platform.includes("win")) return m(msg("Reveal in File Explorer"));
  return m(msg("Reveal in Files"));
};

/** apps/web's capture and annotation toasts, as a row under the page's chrome. */
function CaptureStatus(h: Html.H<PreviewSurfaceMessage>, model: PreviewSurfaceModel, m: M) {
  const capture = model.capture;
  if (capture === null && model.pickOutcome === null) return null;
  const dismiss = Button(h, {
    variant: "ghost-muted",
    size: "icon-micro",
    onPress: PreviewSurfaceMessage.DismissedCapture(),
  })
    .attr("aria-label", m(msg("Dismiss notification")))
    .children(Icons.x(h, 10));
  const row = (tone: "status" | "alert", title: string, description: string | null) =>
    h.div
      .attr("role", tone)
      .class(
        "flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 text-xs",
      )
      .children(
        h.div
          .class("flex min-w-0 flex-1 flex-col")
          .children(
            h.span
              .class(tone === "alert" ? "font-medium text-error" : "font-medium")
              .children(title),
            description === null
              ? null
              : h.span.class("text-muted-foreground").children(description),
          ),
      );
  if (capture === null) {
    return model.pickOutcome === "cropDropped"
      ? row(
          "alert",
          m(msg("Could not capture the picked element")),
          m(msg("The annotation was kept without the screenshot.")),
        ).children(dismiss)
      : row(
          "alert",
          m(msg("Unable to add to chat")),
          m(msg("Open the chat this capture came from and try again.")),
        ).children(dismiss);
  }
  const failure = capture.attachFailure;
  const failureText =
    failure === null
      ? null
      : failure._tag === "WrongChat"
        ? m(msg("Open the chat this capture came from and try again."))
        : failure._tag === "TooLarge"
          ? fileAttachmentTooLargeMessage(failure.name, failure.maxBytes, m)
          : failure._tag === "Unsupported"
            ? m(msg("This server does not support file attachments."))
            : failure.message;
  return row(
    failure === null ? "status" : "alert",
    failure !== null
      ? m(msg("Unable to add to chat"))
      : capture.kind === "screenshot"
        ? m(msg("Screenshot saved"))
        : m(msg("Recording saved")),
    failureText,
  ).children(
    h.div.class("flex shrink-0 items-center gap-1.5").children(
      Button(h, {
        variant: "outline",
        size: "xs",
        disabled: capture.pathCopied,
        onPress: PreviewSurfaceMessage.PressedCopyCapturePath(),
      }).children(capture.pathCopied ? m(msg("Copied!")) : m(msg("Copy path"))),
      Button(h, {
        variant: "outline",
        size: "xs",
        onPress: PreviewSurfaceMessage.PressedRevealCapture(),
      }).children(revealLabel(m)),
      Button(h, {
        size: "xs",
        disabled: capture.attaching,
        onPress: PreviewSurfaceMessage.PressedAttachCapture(),
      }).children(m(msg("Attach to chat"))),
      dismiss,
    ),
  );
}

const PreviewTarget = { threadId: ThreadId, tabId: Schema.String };
const CommandResult = Schema.Union([PreviewSurfaceMessage, Component.Noop]);

const savedArtifact = (artifact: SavedArtifact): SavedArtifact => ({
  id: artifact.id,
  path: artifact.path,
  mimeType: artifact.mimeType,
  sizeBytes: artifact.sizeBytes,
  ...(artifact.blob === undefined ? {} : { blob: artifact.blob }),
});

/** apps/web's handlePickElement: the annotation, and its cropped screenshot, go to the composer. */
class PickElement extends Command.Service<PickElement>()("t3/preview/PickElement", {
  args: { ...PreviewTarget, locale: Schema.String },
  success: PreviewSurfaceMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      const inbox = yield* PreviewComposerInbox;
      const annotationVoice = yield* makeAnnotationVoice;
      return ({ threadId, tabId, locale }) =>
        Effect.gen(function* () {
          const result = yield* host.pickElement(
            threadId,
            tabId,
            yield* inbox.accepting(threadId),
            yield* annotationVoice(locale),
          );
          if (result === null) return PreviewSurfaceMessage.FinishedPick({ outcome: "cancelled" });
          // The annotation goes without its crop when that failed, so the prompt claims no image.
          const screenshot = previewAnnotationScreenshot(result.annotation);
          const delivered = yield* inbox.deliver(threadId, {
            files: screenshot._tag === "Captured" ? [screenshot.file] : [],
            annotation: previewAnnotationContextRecord(result.annotation),
            send: result.submission === "send",
          });
          return PreviewSurfaceMessage.FinishedPick({
            outcome: !delivered
              ? "noComposer"
              : result.screenshotFailed === true || screenshot._tag === "Failed"
                ? "cropDropped"
                : "done",
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(PreviewSurfaceMessage.FailedPick({ message: error.message })),
          ),
        );
    }),
  );
}

class CaptureScreenshot extends Command.Service<CaptureScreenshot>()(
  "t3/preview/CaptureScreenshot",
  { args: PreviewTarget, success: PreviewSurfaceMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      return ({ threadId, tabId }) =>
        host.captureScreenshot(threadId, tabId).pipe(
          Effect.match({
            onSuccess: (artifact) =>
              PreviewSurfaceMessage.SavedCapture({
                kind: "screenshot",
                artifact: savedArtifact(artifact),
              }),
            onFailure: (error) =>
              PreviewSurfaceMessage.FailedCapture({ step: "screenshot", message: error.message }),
          }),
        );
    }),
  );
}

class StartRecording extends Command.Service<StartRecording>()("t3/preview/StartRecording", {
  args: PreviewTarget,
  success: CommandResult,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ threadId, tabId }) =>
        Stream.runHead(core.clientSettings).pipe(
          Effect.map(Option.getOrElse(() => DEFAULT_CLIENT_SETTINGS)),
          Effect.flatMap((settings) =>
            host.startRecording(threadId, tabId, {
              frameRate: settings.browserRecordingFrameRate,
              showKeyPresses: settings.browserRecordingShowKeyPresses,
              showMousePresses: settings.browserRecordingShowMousePresses,
            }),
          ),
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              PreviewSurfaceMessage.FailedCapture({
                step: "startRecording",
                message: error.message,
              }),
          }),
        );
    }),
  );
}

class StopRecording extends Command.Service<StopRecording>()("t3/preview/StopRecording", {
  args: PreviewTarget,
  success: CommandResult,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      return ({ threadId, tabId }) =>
        host.stopRecording(threadId, tabId).pipe(
          Effect.match({
            onSuccess: (artifact) =>
              artifact === null
                ? Component.noop
                : PreviewSurfaceMessage.SavedCapture({
                    kind: "recording",
                    artifact: savedArtifact(artifact),
                  }),
            onFailure: (error) =>
              PreviewSurfaceMessage.FailedCapture({
                step: "stopRecording",
                message: error.message,
              }),
          }),
        );
    }),
  );
}

/** apps/web's attachArtifactToChat: the saved file joins the draft of the chat it came from. */
class AttachCapture extends Command.Service<AttachCapture>()("t3/preview/AttachCapture", {
  args: { threadId: ThreadId, artifact: SavedArtifact },
  success: PreviewSurfaceMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      const inbox = yield* PreviewComposerInbox;
      // apps/web's attachmentLimitFor: the chat's server decides; until it answers, the app's cap.
      const fileLimit = yield* Ref.make<number | null>(PROVIDER_SEND_TURN_MAX_FILE_BYTES);
      const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      if (Option.isSome(serverConfig)) {
        yield* serverConfig.value.config.pipe(
          Stream.runForEach((config) => {
            const advertised = config.environment.capabilities.fileAttachments?.maxUploadBytes;
            return Ref.set(
              fileLimit,
              advertised === undefined ? null : clampFileAttachmentUploadBytes(advertised),
            );
          }),
          Effect.forkScoped,
        );
      }
      return ({ threadId, artifact }) =>
        Effect.gen(function* () {
          const name = artifact.path.split(/[\\/]/).pop() || "capture";
          if (!(yield* inbox.accepting(threadId))) {
            return PreviewSurfaceMessage.AttachedCapture({ failure: AttachFailure.WrongChat() });
          }
          const plan = captureAttachPlan(artifact, name, yield* Ref.get(fileLimit));
          if (plan._tag === "Refused") {
            return PreviewSurfaceMessage.AttachedCapture({ failure: plan.failure });
          }
          const file =
            plan._tag === "Recorded"
              ? plan.file
              : new File(
                  [new Uint8Array(yield* host.readArtifact(artifact.id, plan.maxBytes))],
                  name,
                  {
                    type: artifact.mimeType,
                  },
                );
          const delivered = yield* inbox.deliver(threadId, {
            files: [file],
            ...(plan._tag === "Recorded" ? { localPaths: [artifact.path] } : {}),
            annotation: null,
            send: false,
          });
          return PreviewSurfaceMessage.AttachedCapture({
            failure: delivered ? null : AttachFailure.WrongChat(),
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              PreviewSurfaceMessage.AttachedCapture({
                failure: AttachFailure.Failed({ message: error.message }),
              }),
            ),
          ),
        );
    }),
  );
}

/**
 * apps/web's attachArtifactToChat: a capture within the chat's limit is read back from its file
 * (checked first, so an oversized one never crosses IPC). One past it that kept the recorder's
 * bytes goes to the composer with its path: an agent that may read this machine's files gets the
 * path, any other an upload where the route takes the size.
 */
export const captureAttachPlan = (artifact: SavedArtifact, name: string, maxBytes: number | null) =>
  maxBytes !== null && artifact.sizeBytes <= maxBytes
    ? ({ _tag: "Read", maxBytes } as const)
    : artifact.blob !== undefined
      ? ({
          _tag: "Recorded",
          file: new File([artifact.blob], name, { type: artifact.mimeType }),
        } as const)
      : ({
          _tag: "Refused",
          failure:
            maxBytes === null
              ? AttachFailure.Unsupported()
              : AttachFailure.TooLarge({ name, maxBytes }),
        } as const);

class RevealCapture extends Command.Service<RevealCapture>()("t3/preview/RevealCapture", {
  args: { path: Schema.String },
  success: CommandResult,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopPreviewHost.DesktopPreviewHost;
      return ({ path }) =>
        host.revealArtifact(path).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              PreviewSurfaceMessage.FailedPreviewCommand({ message: error.message }),
          }),
        );
    }),
  );
}

export const WaitPathCopied = Command.make("WaitPathCopied", { mode: "switch" }, () =>
  Effect.sleep("2 seconds").pipe(Effect.as(PreviewSurfaceMessage.ElapsedPathCopied())),
);

export const PreviewSurface = PreviewSurfaceNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      AdjustPreview.layer,
      CommitViewport.layer,
      OpenDevTools.layer,
      DownloadFile.layer,
      LiveClientSettings.layer,
      PickElement.layer,
      CaptureScreenshot.layer,
      StartRecording.layer,
      StopRecording.layer,
      AttachCapture.layer,
      RevealCapture.layer,
    ),
  ),
);

/** apps/web's PreviewFindBar over the page: the query, its match count, and its steps. */
const PreviewFindBar = (
  h: Html.H<PreviewSurfaceMessage>,
  find: NonNullable<PreviewSurfaceModel["find"]>,
  m: M,
) => {
  const hasQuery = find.query.length > 0;
  return FindBar(h, {
    label: m(msg("Find in page")),
    query: find.query,
    countLabel:
      hasQuery && find.counted ? `${find.matches === 0 ? 0 : find.active}/${find.matches}` : "",
    noResults: hasQuery && find.counted && find.matches === 0,
    navigationDisabled: !find.counted || find.matches === 0,
    request: find.request,
    onQuery: (value) => PreviewSurfaceMessage.ChangedFindQuery({ value }),
    onStep: (forward) => PreviewSurfaceMessage.PressedFindStep({ forward }),
    onClose: PreviewSurfaceMessage.ClosedFind(),
    m,
  });
};
