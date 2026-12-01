import { Command, Component, Mount, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  previewStreamControlLabel,
  previewStreamHostSetupMessage,
} from "@t3tools/client-runtime/preview/server-browser-stream";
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
  ThreadId,
} from "@t3tools/contracts";
import { PREVIEW_VIEWPORT_PRESETS } from "@t3tools/shared/previewViewport";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import { ArrowLeft, ArrowRight, EllipsisVertical, PictureInPicture2, RotateCw, X } from "lucide";

import {
  Button,
  CodeBlock,
  Empty,
  LucideIcon,
  type LucideIconNode,
  Menu,
  NativeSelect,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import * as DesktopPreviewHost from "../desktop/preview/DesktopPreviewHost.ts";
import { hostsNatively } from "../desktop/preview/DesktopPreviewHost.ts";
import { HostedBrowserPage } from "../desktop/preview/hostedBrowserPage.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { PanelIcons } from "../panel/panelIcons.ts";
import { CopyText } from "../panel/clipboard.ts";
import {
  BrowserAction,
  ServerBrowserCommand,
  ServerBrowserEvent,
  StreamServerBrowser,
} from "./serverBrowser.ts";
import { LocalServers } from "./PreviewStart.ts";
import { normalizePreviewUrl, snapshotTitle, snapshotUrl } from "./previewUrl.ts";

export const PreviewSurfaceProps = Schema.Struct({
  threadId: ThreadId,
  snapshot: PreviewSessionSnapshot,
});
export type PreviewSurfaceProps = typeof PreviewSurfaceProps.Type;

const Control = Schema.Struct({
  canOperate: Schema.Boolean,
  controller: Schema.Literals(["agent", "you", "another-viewer", "unclaimed"]),
  dialog: Schema.NullOr(
    Schema.Struct({ type: Schema.String, message: Schema.String, defaultValue: Schema.String }),
  ),
});

export const PreviewSurfaceModel = Schema.Struct({
  /** The URL field while the user edits it; null shows the page's own URL. */
  urlDraft: Schema.NullOr(Schema.String),
  command: ServerBrowserCommand,
  control: Schema.NullOr(Control),
  hostSetup: Schema.NullOr(
    Schema.Struct({ need: Schema.Literals(["sandbox", "libraries"]), command: Schema.String }),
  ),
  refused: Schema.Boolean,
  /** Bumped by Try again; a new key reconnects the stream. */
  attempt: Schema.Number,
  deviceToolbarOpen: Schema.Boolean,
  moreMenuOpen: Schema.Boolean,
  promptText: Schema.String,
  notice: Schema.NullOr(Schema.String),
  download: Schema.NullOr(Schema.Struct({ fileName: Schema.String, url: Schema.String })),
  error: Schema.NullOr(Schema.String),
  /** Live local servers a blank page offers to open, as apps/web's empty browser tab. */
  servers: Schema.Array(DiscoveredLocalServer),
  /** Whether the desktop app draws this environment's tabs in its own webviews; null until known. */
  desktopHosted: Schema.NullOr(Schema.Boolean),
  tooltip: OpenTooltip,
});
export type PreviewSurfaceModel = typeof PreviewSurfaceModel.Type;

export const PreviewSurfaceMessage = UiSchema.TaggedEnum({
  UpdatedUrl: { value: Schema.String },
  SubmittedUrl: {},
  PressedUrlKey: { key: Schema.String },
  PressedBack: {},
  PressedForward: {},
  PressedReload: {},
  PressedStop: {},
  PressedToggleControl: {},
  ToggledDeviceToolbar: {},
  PickedPreset: { value: Schema.String },
  PressedRotate: {},
  OpenedMoreMenu: {},
  DismissedMoreMenu: {},
  PickedMoreItem: { value: Schema.String },
  UpdatedPrompt: { value: Schema.String },
  PressedAnswerDialog: { accept: Schema.Boolean },
  ReportedBrowser: { event: ServerBrowserEvent },
  PressedTryAgain: {},
  PressedSaveDownload: {},
  PressedFloat: {},
  FailedPreviewCommand: { message: Schema.String },
  ReceivedServers: { servers: Schema.Array(DiscoveredLocalServer) },
  ReceivedDesktopHosted: { hosted: Schema.Boolean },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  PressedServer: { url: Schema.String },
});
export type PreviewSurfaceMessage = typeof PreviewSurfaceMessage.Type;

export const PreviewSurfaceEvents = UiSchema.TaggedEnum({
  /** The page opened a popup, which the server runs as another tab. */
  RequestedShowTab: { tabId: Schema.String },
  /** Floats this tab over the chat; the thread view hosts the mini player. */
  RequestedFloat: { tabId: Schema.String },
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

// Chromium's net error label, shown as-is like apps/web.
const describeFailure = (code: number, description: string) =>
  description.length > 0 ? description : `ERR_${Math.abs(code) || "FAILED"}`;

export const PreviewSurfaceNoDeps = Html.component({
  name: "PreviewSurface",
  props: PreviewSurfaceProps,
  model: PreviewSurfaceModel,
  message: PreviewSurfaceMessage,
  events: PreviewSurfaceEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({
    urlDraft: null,
    command: { id: 0, action: null },
    control: null,
    hostSetup: null,
    refused: false,
    attempt: 0,
    deviceToolbarOpen: false,
    moreMenuOpen: false,
    promptText: "",
    notice: null,
    download: null,
    error: null,
    servers: [],
    desktopHosted: null,
    tooltip: null,
  }),
  update: {
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    UpdatedUrl: ($, { value }) => $.evolve({ urlDraft: value }),
    SubmittedUrl: ($) => {
      const url = normalizePreviewUrl($.model.urlDraft ?? "");
      if (url === null) return $.evolve({ urlDraft: null });
      return $.evolve({
        urlDraft: null,
        command: (command) => ({ id: command.id + 1, action: BrowserAction.Navigate({ url }) }),
      });
    },
    PressedUrlKey: ($, { key }) => (key === "Escape" ? $.evolve({ urlDraft: null }) : $),
    PressedBack: ($) =>
      $.evolve({
        command: (c) => ({ id: c.id + 1, action: BrowserAction.History({ delta: -1 }) }),
      }),
    PressedForward: ($) =>
      $.evolve({ command: (c) => ({ id: c.id + 1, action: BrowserAction.History({ delta: 1 }) }) }),
    PressedReload: ($) =>
      $.evolve({
        command: (c) => ({ id: c.id + 1, action: BrowserAction.Reload({ ignoreCache: false }) }),
      }),
    PressedStop: ($) =>
      $.evolve({ command: (c) => ({ id: c.id + 1, action: BrowserAction.StopLoading() }) }),
    PressedToggleControl: ($) =>
      $.evolve({
        command: (c) => ({
          id: c.id + 1,
          action:
            $.model.control?.controller === "you"
              ? BrowserAction.ReleaseControl()
              : BrowserAction.TakeControl(),
        }),
      }),
    ToggledDeviceToolbar: ($) => {
      const open = !$.model.deviceToolbarOpen;
      const step = $.evolve({ deviceToolbarOpen: open });
      // Closing the toolbar returns the page to the panel's size, as in apps/web.
      return open ? step : step.run(resizeCommand($.props, { _tag: "fill" }));
    },
    PickedPreset: ($, { value }) => {
      if (value === "responsive") return $.run(resizeCommand($.props, { _tag: "fill" }));
      const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === value);
      return preset
        ? $.run(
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
      const viewport = $.props.snapshot.viewport;
      if (viewport === undefined || viewport._tag === "fill") return $;
      return $.run(
        resizeCommand($.props, {
          ...viewport,
          width: clampDimension(viewport.height),
          height: clampDimension(viewport.width),
        }),
      );
    },
    OpenedMoreMenu: ($) => $.evolve({ moreMenuOpen: true }),
    DismissedMoreMenu: ($) => $.evolve({ moreMenuOpen: false }),
    PickedMoreItem: ($, { value }) => {
      const zoom = $.props.snapshot.zoomFactor ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
      const step = $.evolve({ moreMenuOpen: false });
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
          return adjust({ hardReload: true });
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
        command: (c) => ({
          id: c.id + 1,
          action: BrowserAction.AnswerDialog({ accept, promptText: $.model.promptText }),
        }),
      }),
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
        NeededHostSetup: (hostSetup) => $.evolve({ hostSetup }),
        RefusedAccess: () => $.evolve({ refused: true }),
        PaintedFirstFrame: () => $.model,
      }),
    PressedTryAgain: ($) =>
      $.evolve({ refused: false, hostSetup: null, attempt: (n) => n + 1, control: null }),
    PressedSaveDownload: ($) => {
      const download = $.model.download;
      if (download === null) return $;
      return $.evolve({ download: null }).run(SaveDownload.make(download));
    },
    PressedFloat: ($) =>
      $.emit(PreviewSurfaceEvents.RequestedFloat({ tabId: $.props.snapshot.tabId })),
    FailedPreviewCommand: ($, { message }) => $.evolve({ error: message }),
    ReceivedServers: ($, { servers }) => $.evolve({ servers }),
    ReceivedDesktopHosted: ($, { hosted }) => $.evolve({ desktopHosted: hosted }),
    PressedServer: ($, { url }) =>
      $.evolve({
        urlDraft: null,
        command: (command) => ({ id: command.id + 1, action: BrowserAction.Navigate({ url }) }),
      }),
  },
  subscriptions: () => [
    Subscription.make(
      "preview-desktop-hosted",
      Stream.fromEffect(
        Effect.gen(function* () {
          const preview = yield* PreviewApi.PreviewApi;
          const host = yield* DesktopPreviewHost.DesktopPreviewHost;
          const hosted = yield* host.hostsEnvironment(yield* preview.environmentId);
          return PreviewSurfaceMessage.ReceivedDesktopHosted({ hosted });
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

    const tips: Tips<PreviewSurfaceMessage> = {
      openId: model.tooltip,
      onOpen: (id) => PreviewSurfaceMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => PreviewSurfaceMessage.RequestedCloseTooltip({ id }),
    };
    const navIcon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    // apps/web's browser chrome, inline in the right panel.
    const chrome = h.form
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
              label: m(msg("Back", { $context: "browser navigation" })),
              onPress: PreviewSurfaceMessage.PressedBack(),
              disabled: !snapshot.canGoBack,
              size: "icon-xs",
              children: navIcon(ArrowLeft),
            }),
            IconButton(h, tips, {
              id: "forward",
              label: m(msg("Forward", { $context: "browser navigation" })),
              onPress: PreviewSurfaceMessage.PressedForward(),
              disabled: !snapshot.canGoForward,
              size: "icon-xs",
              children: navIcon(ArrowRight),
            }),
            loading
              ? IconButton(h, tips, {
                  id: "stop",
                  label: m(msg("Stop", { $context: "stop loading the page" })),
                  onPress: PreviewSurfaceMessage.PressedStop(),
                  size: "icon-xs",
                  children: navIcon(X),
                })
              : IconButton(h, tips, {
                  id: "reload",
                  label: m(msg("Refresh")),
                  onPress: PreviewSurfaceMessage.PressedReload(),
                  disabled: blank,
                  size: "icon-xs",
                  children: navIcon(RotateCw),
                }),
          ),
        h.div
          .attr("role", "group")
          .class(
            "relative inline-flex h-7 min-w-0 flex-1 items-center rounded-(--control-radius) border border-transparent bg-transparent text-foreground transition-shadow hover:bg-muted/40 has-[input:focus-visible]:border-ring has-[input:focus-visible]:bg-background has-[input:focus-visible]:ring-[3px] has-[input:focus-visible]:ring-ring/24 has-[input:focus-visible]:ring-inset",
          )
          .children(
            h.input
              .attr("type", "text")
              .attr("aria-label", m(msg("Search or enter URL")))
              .attr("placeholder", m(msg("Search or enter URL")))
              .attr("data-workspace-focus-default", "")
              .attr("spellcheck", "false")
              .class(
                "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder",
              )
              .value(model.urlDraft ?? (blank ? "" : url))
              .on("input", ({ value }) => PreviewSurfaceMessage.UpdatedUrl({ value }))
              .on("keydown", ({ key }) =>
                key === "Escape" ? PreviewSurfaceMessage.PressedUrlKey({ key }) : undefined,
              ),
          ),
        IconButton(h, tips, {
          id: "float",
          label: m(msg("Float preview over chat")),
          onPress: PreviewSurfaceMessage.PressedFloat(),
          size: "icon-xs",
          children: navIcon(PictureInPicture2),
        }),
        MoreMenu(
          h,
          model.moreMenuOpen,
          model.deviceToolbarOpen,
          snapshot.colorScheme ?? "system",
          zoom,
          native,
          m,
        ),
      );

    const presetOptions = [
      {
        value: "responsive",
        label: m(
          msg("Responsive", { $context: "browser viewport preset that follows the panel size" }),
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

    const deviceToolbar = model.deviceToolbarOpen
      ? h.div
          .attr("role", "toolbar")
          .attr("aria-label", m(msg("Browser device toolbar")))
          .class(
            "flex h-9 shrink-0 items-center justify-center gap-2 border-b border-border bg-card px-2",
          )
          .children(
            NativeSelect(h, {
              label: m(msg("Browser device preset")),
              value: presetValue(viewport),
              options: presetOptions,
              onChange: (value) => PreviewSurfaceMessage.PickedPreset({ value }),
              size: "sm",
            }).class("max-w-56"),
            viewport && viewport._tag !== "fill"
              ? h.span
                  .attr("aria-label", m(msg("Viewport dimensions")))
                  .class("font-mono text-[11px] text-muted-foreground tabular-nums")
                  .children(`${viewport.width} × ${viewport.height}`)
              : null,
            IconButton(h, tips, {
              id: "rotate",
              label: m(msg("Rotate viewport")),
              onPress: PreviewSurfaceMessage.PressedRotate(),
              disabled: viewport === undefined || viewport._tag === "fill",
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

    const failed = status._tag === "LoadFailed" ? status : null;

    const page = model.hostSetup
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
        : failed
          ? h.div.class("flex min-h-0 flex-1 overflow-y-auto bg-background").children(
              h.div.class("mx-auto flex w-full max-w-xl flex-1 flex-col px-8 py-12").children(
                h.h1
                  .class("mb-3 text-2xl font-semibold leading-tight text-foreground")
                  .children(m(msg("This site can’t be reached"))),
                h.p
                  .class("text-sm leading-relaxed text-muted-foreground")
                  .children(
                    h.span.class("font-semibold text-foreground").children(hostOf(failed.url)),
                    ": ",
                    describeFailure(failed.code, failed.description),
                  ),
                h.div.class("mt-auto flex items-center justify-end gap-2 pt-8").children(
                  Button(h, {
                    size: "sm",
                    onPress: PreviewSurfaceMessage.PressedReload(),
                  }).children(m(msg("Reload"))),
                ),
              ),
            )
          : null;

    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col bg-background")
      .attr("data-preview-tab", snapshot.tabId)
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
        model.notice !== null || model.download !== null
          ? h.div
              .attr("role", "status")
              .class("flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground")
              .children(
                model.download
                  ? [
                      h.span.children(
                        m(msg("Downloaded {fileName}", { fileName: model.download.fileName })),
                      ),
                      Button(h, {
                        variant: "outline",
                        size: "micro",
                        onPress: PreviewSurfaceMessage.PressedSaveDownload(),
                      }).children(m(msg("Save", { $context: "verb, saves a downloaded file" }))),
                    ]
                  : model.notice,
              )
          : null,
        h.div.class("relative flex min-h-0 flex-1 bg-background").children(
          page ??
            (model.desktopHosted === null
              ? null
              : native
                ? h.div
                    .key(`native:${snapshot.tabId}`)
                    .attr("aria-label", snapshotTitle(snapshot) || m(msg("Browser page")))
                    .class("relative min-h-0 min-w-0 flex-1 overflow-hidden")
                    .onMount(
                      HostedBrowserPage({
                        threadId: props.threadId,
                        tabId: snapshot.tabId,
                        snapshot,
                        command: model.command,
                      }).pipe(
                        Mount.map((event) =>
                          PreviewSurfaceMessage.FailedPreviewCommand({ message: event.message }),
                        ),
                      ),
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
          dialogCard,
          // A blank tab offers the live local servers over its empty page, as apps/web's does.
          blank && page === null && !loading && model.servers.length > 0
            ? h.div.class("absolute inset-0 z-10 bg-background").children(
                LocalServers(h, {
                  servers: model.servers,
                  onOpen: (serverUrl) => PreviewSurfaceMessage.PressedServer({ url: serverUrl }),
                  m,
                }),
              )
            : null,
        ),
      );
  },
});

const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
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

function MoreMenu(
  h: Html.H<PreviewSurfaceMessage>,
  open: boolean,
  deviceToolbarOpen: boolean,
  colorScheme: "system" | "light" | "dark",
  zoom: PreviewZoomFactor,
  native: boolean,
  m: MFunctionType,
) {
  const items = [
    { value: "hard-reload", label: m(msg("Hard reload")) },
    {
      value: "device-toolbar",
      label: deviceToolbarOpen ? m(msg("Hide device toolbar")) : m(msg("Show device toolbar")),
    },
    { value: "zoom-out", label: m(msg("Zoom out")) },
    { value: "zoom-reset", label: m(msg("Reset zoom")) },
    { value: "zoom-in", label: m(msg("Zoom in")) },
    {
      value: "appearance:system",
      label: m(msg("System", { $context: "color scheme" })),
      checked: colorScheme === "system",
    },
    {
      value: "appearance:light",
      label: m(msg("Light", { $context: "color scheme" })),
      checked: colorScheme === "light",
    },
    {
      value: "appearance:dark",
      label: m(msg("Dark", { $context: "color scheme" })),
      checked: colorScheme === "dark",
    },
    { value: "clear-cache", label: m(msg("Clear cache")) },
    { value: "clear-cookies", label: m(msg("Clear cookies")) },
    ...(native ? [{ value: "devtools", label: m(msg("Open DevTools")) }] : []),
  ];
  return Menu.Root(h, {
    props: { open, items, side: "bottom", align: "end" },
    onEmit: Menu.events(h, {
      onOpen: () => PreviewSurfaceMessage.OpenedMoreMenu(),
      onClose: () => PreviewSurfaceMessage.DismissedMoreMenu(),
      onPick: (value) => PreviewSurfaceMessage.PickedMoreItem({ value }),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg("Preview menu")))
          .children(
            LucideIcon(h, EllipsisVertical, { size: 14 }).attr(
              "class",
              "pointer-events-none size-3.5",
            ),
          ),
        Menu.Popup(h, menu)
          .attr("aria-label", m(msg("Preview menu")))
          .class("w-56")
          .children(
            Menu.Item(h, menu, { value: "hard-reload" }).children(m(msg("Hard reload"))),
            Menu.Item(h, menu, { value: "device-toolbar" }).children(
              deviceToolbarOpen ? m(msg("Hide device toolbar")) : m(msg("Show device toolbar")),
            ),
            Menu.Separator(h, menu),
            h.div
              .attr("role", "presentation")
              .class("flex items-center justify-between px-2 py-1 text-xs text-muted-foreground")
              .children(
                m(msg("Zoom")),
                h.span.class("tabular-nums").children(`${Math.round(zoom * 100)}%`),
              ),
            Menu.Item(h, menu, { value: "zoom-out" }).children(m(msg("Zoom out"))),
            Menu.Item(h, menu, { value: "zoom-reset" }).children(m(msg("Reset zoom"))),
            Menu.Item(h, menu, { value: "zoom-in" }).children(m(msg("Zoom in"))),
            Menu.Separator(h, menu),
            h.div
              .attr("role", "presentation")
              .class("px-2 py-1 text-xs text-muted-foreground")
              .children(m(msg("Appearance"))),
            menu
              .radioGroup(h.div)
              .children(
                Menu.RadioItem(h, menu, { value: "appearance:system" }).children(
                  m(msg("System", { $context: "color scheme" })),
                ),
                Menu.RadioItem(h, menu, { value: "appearance:light" }).children(
                  m(msg("Light", { $context: "color scheme" })),
                ),
                Menu.RadioItem(h, menu, { value: "appearance:dark" }).children(
                  m(msg("Dark", { $context: "color scheme" })),
                ),
              ),
            Menu.Separator(h, menu),
            Menu.Item(h, menu, { value: "clear-cache" }).children(m(msg("Clear cache"))),
            Menu.Item(h, menu, { value: "clear-cookies" }).children(m(msg("Clear cookies"))),
            native ? Menu.Separator(h, menu) : null,
            native
              ? Menu.Item(h, menu, { value: "devtools" }).children(m(msg("Open DevTools")))
              : null,
          ),
      ),
  });
}

export const PreviewSurface = PreviewSurfaceNoDeps.pipe(
  Component.provide(Layer.mergeAll(AdjustPreview.layer, OpenDevTools.layer)),
);
